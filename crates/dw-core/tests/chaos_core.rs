//! Adversarial & hindsight integration test suite for `dw-core`.

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{MockInvoker, dag_block, ptc_defs, test_gate};
use dw_core::executor::gate::compact_args_preview;
use dw_core::executor::{ApprovalGate, ExecError, ToolInvoker, execute_dag, execute_ptc};
use dw_core::handles::HandleStore;
use dw_core::protocol::{ExecMode, PtcBlock, ServerMsg, StepStatus};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const TEST_TIMEOUT: Duration = Duration::from_secs(5);

#[tokio::test]
async fn ptc_unawaited_write_plus_infinite_loop_times_out_fast() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (gate, _rx) = test_gate();
        let invoker: Arc<dyn ToolInvoker> = Arc::new(MockInvoker::new(0));
        let handles = HandleStore::new();
        let block = PtcBlock { timeout_ms: 500, code: "tools.write_slow({}); while (true) {}".into() };

        let start = Instant::now();
        let err = execute_ptc("r_cpu", &block, &ptc_defs(), invoker, gate, &handles, true, 1500)
            .await
            .unwrap_err();
        assert!(matches!(err, ExecError::JsTimeout { .. }));
        assert!(start.elapsed() < Duration::from_millis(1500));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn ptc_approval_wait_longer_than_timeout_succeeds() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (gate, mut rx) = test_gate();
        let invoker: Arc<dyn ToolInvoker> = Arc::new(MockInvoker::new(0));
        let handles = HandleStore::new();
        let gate_c = Arc::clone(&gate);

        let task = tokio::spawn(async move {
            let block = PtcBlock { timeout_ms: 500, code: "const r = await tools.write_op({ok:1}); emit(r.op);".into() };
            execute_ptc("r_wait", &block, &ptc_defs(), invoker, gate_c, &handles, true, 1500).await
        });

        while let Some(msg) = rx.recv().await {
            if let ServerMsg::StepState { run_id, step_id, status: StepStatus::AwaitingApproval, .. } = msg {
                tokio::time::sleep(Duration::from_millis(1200)).await;
                assert!(gate.resolve(&run_id, &step_id, true));
                break;
            }
        }
        assert_eq!(task.await.unwrap().unwrap().output, json!("write_op"));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn out_of_order_concurrent_approvals_ptc_and_dag() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (gate, mut rx) = test_gate();
        let invoker: Arc<dyn ToolInvoker> = Arc::new(MockInvoker::new(0));
        let handles = HandleStore::new();

        let (g1, i1, h1) = (Arc::clone(&gate), Arc::clone(&invoker), handles.clone());
        let ptc_task = tokio::spawn(async move {
            let block = PtcBlock {
                timeout_ms: 2000,
                code: "const [a, b] = await Promise.all([tools.write_a({}), tools.write_b({})]); emit([a.op, b.op]);".into(),
            };
            execute_ptc("r_ooo_ptc", &block, &ptc_defs(), i1, g1, &h1, true, 1500).await
        });
        let mut awaiting = Vec::new();
        while awaiting.len() < 2 {
            if let Some(ServerMsg::StepState { run_id, step_id, op, status: StepStatus::AwaitingApproval, .. }) = rx.recv().await {
                awaiting.push((run_id, step_id, op));
            }
        }
        awaiting.sort_by(|a, b| b.2.cmp(&a.2));
        for (r, s, _) in awaiting {
            assert!(gate.resolve(&r, &s, true));
        }
        assert_eq!(ptc_task.await.unwrap().unwrap().output, json!(["write_a", "write_b"]));

        let g2 = Arc::clone(&gate);
        let dag_task = tokio::spawn(async move {
            let block = dag_block(ExecMode::Dag, true, vec![("a", "write_a", json!({}), None), ("b", "write_b", json!({}), None)]);
            execute_dag("r_ooo_dag", &block, invoker, g2, &handles, true, 1500).await
        });
        let mut awaiting_dag = Vec::new();
        while awaiting_dag.len() < 2 {
            if let Some(ServerMsg::StepState { run_id, step_id, op, status: StepStatus::AwaitingApproval, .. }) = rx.recv().await {
                awaiting_dag.push((run_id, step_id, op));
            }
        }
        awaiting_dag.sort_by(|a, b| b.2.cmp(&a.2));
        for (r, s, _) in awaiting_dag {
            assert!(gate.resolve(&r, &s, true));
        }
        assert!(dag_task.await.unwrap().is_ok());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn abrupt_disconnect_mid_approval_and_mid_read() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (tx, rx) = mpsc::channel(64);
        let gate = Arc::new(ApprovalGate::new(tx));
        let invoker: Arc<dyn ToolInvoker> = Arc::new(MockInvoker::new(0));
        let handles = HandleStore::new();
        drop(rx);

        let start = Instant::now();
        let dag_b = dag_block(ExecMode::Dag, true, vec![("w", "write_op", json!({}), None)]);
        let err = execute_dag("r_disc_a", &dag_b, Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500)
            .await
            .unwrap_err();
        assert!(matches!(err, ExecError::ApprovalCancelled { .. }));
        assert!(start.elapsed() < Duration::from_millis(100));
        assert_eq!(gate.pending_count(), 0);

        let (gate2, _rx2) = test_gate();
        let slow_read: Arc<dyn ToolInvoker> = Arc::new(MockInvoker::with_delays(60, 0));
        let gate2_c = Arc::clone(&gate2);
        let task = tokio::spawn(async move {
            let block = dag_block(ExecMode::Seq, true, vec![("r1", "echo.read", json!({}), None), ("w1", "write_op", json!({}), None)]);
            execute_dag("r_disc_b", &block, slow_read, gate2_c, &handles, true, 1500).await
        });
        tokio::time::sleep(Duration::from_millis(15)).await;
        gate2.cancel_run("r_disc_b");
        assert!(matches!(task.await.unwrap().unwrap_err(), ExecError::ApprovalCancelled { .. }));
        assert_eq!(gate2.pending_count(), 0);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn dag_wave_preresolution_atomicity() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (gate, _rx) = test_gate();
        let chaos = Arc::new(MockInvoker::new(0));
        let invoker: Arc<dyn ToolInvoker> = chaos.clone();
        let handles = HandleStore::with_config(Duration::from_millis(20), 16, 1024 * 1024);
        let expired = handles.put(json!({"x": 1}));
        tokio::time::sleep(Duration::from_millis(40)).await;

        let block = dag_block(
            ExecMode::Dag,
            true,
            vec![("ok", "echo.read", json!({}), None), ("bad", "echo.read", json!({"h": expired.handle}), None)],
        );
        let err = execute_dag("r_atomic", &block, invoker, gate, &handles, true, 1500)
            .await
            .unwrap_err();
        assert!(matches!(err, ExecError::Handle(_)));
        assert_eq!(chaos.count(), 0);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn dag_second_order_injection_and_multi_handle_bomb_and_fail_fast_false() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (gate, _rx) = test_gate();
        let invoker: Arc<dyn ToolInvoker> = Arc::new(MockInvoker::new(0));
        let handles = HandleStore::new();
        let _secret = handles.put(json!({"secret": "TOP_SECRET"}));

        let inj = dag_block(
            ExecMode::Dag,
            true,
            vec![
                ("other", "echo.read", json!({"token": "T"}), None),
                ("s1", "untrusted.read", json!({}), None),
                ("s2", "echo.read", json!({"msg": "$s1.text"}), None),
            ],
        );
        let inj_res = execute_dag("r_inj", &inj, Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 10_000)
            .await
            .unwrap();
        assert_eq!(inj_res.outputs["s2"]["args"]["msg"], "leak @h:secret and $other.token");

        let h_refs: Vec<String> = (0..5)
            .map(|i| handles.put(Value::String(format!("{i}").repeat(20_000))).handle)
            .collect();
        let bomb = dag_block(ExecMode::Dag, true, vec![("b", "echo.read", json!({"txt": h_refs.join(" ")}), None)]);
        assert!(matches!(
            execute_dag("r_bomb", &bomb, Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500).await.unwrap_err(),
            ExecError::HandleInterpolationTooLarge { .. }
        ));

        let typo = dag_block(
            ExecMode::Dag,
            true,
            vec![("s1", "echo.read", json!({}), None), ("s2", "echo.read", json!({"x": "$s1.nonexistent"}), None)],
        );
        assert!(matches!(
            execute_dag("r_typo", &typo, Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500).await.unwrap_err(),
            ExecError::UnresolvedReference { .. }
        ));

        let ff = dag_block(
            ExecMode::Dag,
            false,
            vec![("bad", "fail.read", json!({}), None), ("good", "echo.read", json!({"v": 7}), None)],
        );
        let ff_res = execute_dag("r_ff", &ff, invoker, gate, &handles, true, 1500).await.unwrap();
        assert_eq!(ff_res.outputs["good"]["args"]["v"], 7);
        assert!(ff_res.errors.contains_key("bad"));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn ptc_hostile_js_values_return_fallback_and_recovery() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (gate, _rx) = test_gate();
        let invoker: Arc<dyn ToolInvoker> = Arc::new(MockInvoker::new(0));
        let handles = HandleStore::new();

        let res = execute_ptc(
            "r_u",
            &PtcBlock { timeout_ms: 2000, code: "emit([1, undefined, 'ok']);".into() },
            &ptc_defs(),
            Arc::clone(&invoker),
            Arc::clone(&gate),
            &handles,
            true,
            1500,
        )
        .await
        .unwrap();
        assert_eq!(res.output, json!([1, null, "ok"]));

        let ret_res = execute_ptc(
            "r_ret",
            &PtcBlock { timeout_ms: 2000, code: "console.log('a', 2, true); return { answer: 42 };".into() },
            &ptc_defs(),
            Arc::clone(&invoker),
            Arc::clone(&gate),
            &handles,
            true,
            1500,
        )
        .await
        .unwrap();
        assert_eq!(ret_res.output, json!({"answer": 42}));
        assert_eq!(ret_res.logs, vec!["a 2 true"]);

        for code in ["emit(NaN);", "emit(Infinity);", "emit(BigInt(1));", "const a = {}; a.self = a; emit(a);"] {
            let e = execute_ptc(
                "r_bad",
                &PtcBlock { timeout_ms: 2000, code: code.into() },
                &ptc_defs(),
                Arc::clone(&invoker),
                Arc::clone(&gate),
                &handles,
                true,
                1500,
            )
            .await
            .unwrap_err();
            assert!(matches!(e, ExecError::JsError(_)));
        }

        assert!(
            execute_ptc(
                "r_mem",
                &PtcBlock { timeout_ms: 2000, code: "const a = []; while(true) a.push('x'.repeat(1024 * 1024));".into() },
                &ptc_defs(),
                Arc::clone(&invoker),
                Arc::clone(&gate),
                &handles,
                true,
                1500,
            )
            .await
            .is_err()
        );

        let ok = execute_ptc(
            "r_ok",
            &PtcBlock { timeout_ms: 2000, code: "return 'survived';".into() },
            &ptc_defs(),
            invoker,
            gate,
            &handles,
            true,
            1500,
        )
        .await
        .unwrap();
        assert_eq!(ok.output, json!("survived"));
    })
    .await
    .unwrap();
}

#[test]
fn gate_preview_preserves_all_top_level_keys() {
    let preview = compact_args_preview(&json!({"body": "X".repeat(2000), "path": "/etc/hosts", "force": true}));
    assert_eq!(preview["path"], "/etc/hosts");
    assert_eq!(preview["force"], true);
    assert!(preview["body"].as_str().unwrap().contains("…[2000B]"));
}
