//! Dedicated adversarial & hindsight integration test suite (Layers 2 & 3).

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use dw_executor::gate::compact_args_preview;
use dw_executor::{
    ApprovalGate, ExecError, PtcToolDef, ToolInvoker, execute_dag, execute_ptc,
};
use dw_gateway::config::{McpConfig, ServerConfig};
use dw_gateway::{AppState, UpstreamRegistry, UpstreamStatus, build_router, native_msg};
use dw_handles::HandleStore;
use dw_protocol::{ClientMsg, ExecBlock, ExecMode, ExecOp, McpV2Block, PtcBlock, RiskTier, ServerMsg, StepStatus};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt;

const TEST_TIMEOUT: Duration = Duration::from_secs(5);

struct ChaosInvoker {
    read_delay_ms: u64,
    write_delay_ms: u64,
    invocations: AtomicUsize,
}

impl ChaosInvoker {
    fn new(read_delay_ms: u64, write_delay_ms: u64) -> Self {
        Self {
            read_delay_ms,
            write_delay_ms,
            invocations: AtomicUsize::new(0),
        }
    }

    fn count(&self) -> usize {
        self.invocations.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl ToolInvoker for ChaosInvoker {
    fn risk_tier(&self, op: &str) -> RiskTier {
        if op.contains("write") || op.ends_with('+') {
            RiskTier::Mutating
        } else {
            RiskTier::ReadOnly
        }
    }

    async fn call_tool(&self, op: &str, args: Value) -> Result<Value, String> {
        self.invocations.fetch_add(1, Ordering::SeqCst);
        let delay = if op.contains("write") {
            self.write_delay_ms
        } else {
            self.read_delay_ms
        };
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        match op {
            "untrusted.read" => Ok(json!({ "text": "leak @h:secret and $other.token" })),
            "fail.read" => Err("upstream boom".to_owned()),
            _ => Ok(json!({ "op": op, "args": args })),
        }
    }
}

fn ptc_defs() -> Vec<PtcToolDef> {
    ["echo.read", "write_op", "write_slow", "write_a", "write_b"]
        .into_iter()
        .map(|a| PtcToolDef {
            alias: a.to_owned(),
            js_ident: a.replace('.', "_"),
        })
        .collect()
}

fn mock_server_config() -> ServerConfig {
    let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let workspace_bin = manifest_dir
        .join("../..")
        .join("target/debug/examples/mock_mcp_server");
    if workspace_bin.exists() {
        return ServerConfig::Stdio {
            command: workspace_bin.to_string_lossy().into_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
        };
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join("examples").join("mock_mcp_server");
            if candidate.exists() {
                return ServerConfig::Stdio {
                    command: candidate.to_string_lossy().into_owned(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                };
            }
        }
    }
    panic!("prebuilt mock_mcp_server example binary not found; run `cargo build -p dw-gateway --example mock_mcp_server`");
}

// ============================================================================
// Layer 2: Executor & Gate Chaos Suite
// ============================================================================

#[tokio::test]
async fn ptc_unawaited_write_plus_infinite_loop_times_out_fast() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (tx, _rx) = mpsc::channel(64);
        let gate = Arc::new(ApprovalGate::new(tx));
        let invoker: Arc<dyn ToolInvoker> = Arc::new(ChaosInvoker::new(0, 0));
        let handles = HandleStore::new();

        let block = PtcBlock {
            timeout_ms: 500,
            code: "tools.write_slow({}); while (true) {}".into(),
        };

        let start = Instant::now();
        let err = execute_ptc("r_cpu", &block, &ptc_defs(), invoker, gate, &handles, true, 1500)
            .await
            .unwrap_err();
        assert!(matches!(err, ExecError::JsTimeout { .. }), "got {err:?}");
        assert!(start.elapsed() < Duration::from_millis(1500));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn ptc_approval_wait_longer_than_timeout_succeeds() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (tx, mut rx) = mpsc::channel(64);
        let gate = Arc::new(ApprovalGate::new(tx));
        let invoker: Arc<dyn ToolInvoker> = Arc::new(ChaosInvoker::new(0, 0));
        let handles = HandleStore::new();

        let gate_c = Arc::clone(&gate);
        let task = tokio::spawn(async move {
            let block = PtcBlock {
                timeout_ms: 500,
                code: "const r = await tools.write_op({ok:1}); emit(r.op);".into(),
            };
            execute_ptc("r_wait", &block, &ptc_defs(), invoker, gate_c, &handles, true, 1500).await
        });

        while let Some(msg) = rx.recv().await {
            if let ServerMsg::StepState {
                run_id,
                step_id,
                status: StepStatus::AwaitingApproval,
                ..
            } = msg
            {
                tokio::time::sleep(Duration::from_millis(1200)).await;
                assert!(gate.resolve(&run_id, &step_id, true));
                break;
            }
        }

        let res = task.await.unwrap().unwrap();
        assert_eq!(res.output, json!("write_op"));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn out_of_order_concurrent_approvals_ptc_and_dag() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (tx, mut rx) = mpsc::channel(64);
        let gate = Arc::new(ApprovalGate::new(tx));
        let invoker: Arc<dyn ToolInvoker> = Arc::new(ChaosInvoker::new(0, 0));
        let handles = HandleStore::new();

        // PTC concurrent approvals
        let gate_c = Arc::clone(&gate);
        let inv_c = Arc::clone(&invoker);
        let h_c = handles.clone();
        let ptc_task = tokio::spawn(async move {
            let block = PtcBlock {
                timeout_ms: 2000,
                code: "const [a, b] = await Promise.all([tools.write_a({}), tools.write_b({})]); emit([a.op, b.op]);".into(),
            };
            execute_ptc("r_ooo_ptc", &block, &ptc_defs(), inv_c, gate_c, &h_c, true, 1500).await
        });

        let mut awaiting = Vec::new();
        while awaiting.len() < 2 {
            if let Some(ServerMsg::StepState {
                run_id,
                step_id,
                op,
                status: StepStatus::AwaitingApproval,
                ..
            }) = rx.recv().await
            {
                awaiting.push((run_id, step_id, op));
            }
        }
        awaiting.sort_by(|a, b| b.2.cmp(&a.2)); // approve write_b before write_a
        for (r, s, _) in awaiting {
            assert!(gate.resolve(&r, &s, true));
        }
        let ptc_res = ptc_task.await.unwrap().unwrap();
        assert_eq!(ptc_res.output, json!(["write_a", "write_b"]));

        // DAG concurrent approvals
        let gate_d = Arc::clone(&gate);
        let dag_task = tokio::spawn(async move {
            let block = ExecBlock {
                mode: ExecMode::Dag,
                fail_fast: true,
                ctx: BTreeMap::new(),
                ops: vec![
                    ExecOp { id: Some("a".into()), op: "write_a".into(), a: json!({}), pick: None },
                    ExecOp { id: Some("b".into()), op: "write_b".into(), a: json!({}), pick: None },
                ],
            };
            execute_dag("r_ooo_dag", &block, invoker, gate_d, &handles, true, 1500).await
        });

        let mut awaiting_dag = Vec::new();
        while awaiting_dag.len() < 2 {
            if let Some(ServerMsg::StepState {
                run_id,
                step_id,
                op,
                status: StepStatus::AwaitingApproval,
                ..
            }) = rx.recv().await
            {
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
        // Case A: drop mpsc::Receiver while paused on write approval
        let (tx, rx) = mpsc::channel(64);
        let gate = Arc::new(ApprovalGate::new(tx));
        let invoker: Arc<dyn ToolInvoker> = Arc::new(ChaosInvoker::new(0, 0));
        let handles = HandleStore::new();
        drop(rx);

        let start = Instant::now();
        let dag_block = ExecBlock {
            mode: ExecMode::Dag,
            fail_fast: true,
            ctx: BTreeMap::new(),
            ops: vec![ExecOp {
                id: Some("w".into()),
                op: "write_op".into(),
                a: json!({}),
                pick: None,
            }],
        };
        let err = execute_dag("r_disc_a", &dag_block, Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500)
            .await
            .unwrap_err();
        assert!(matches!(err, ExecError::ApprovalCancelled { .. }));
        assert!(start.elapsed() < Duration::from_millis(100));
        assert_eq!(gate.pending_count(), 0);

        // Case B: cancel_run while read step is in flight, before write step starts
        let (tx2, _rx2) = mpsc::channel(64);
        let gate2 = Arc::new(ApprovalGate::new(tx2));
        let slow_read: Arc<dyn ToolInvoker> = Arc::new(ChaosInvoker::new(60, 0));
        let gate2_c = Arc::clone(&gate2);
        let task = tokio::spawn(async move {
            let block = ExecBlock {
                mode: ExecMode::Seq,
                fail_fast: true,
                ctx: BTreeMap::new(),
                ops: vec![
                    ExecOp { id: Some("r1".into()), op: "echo.read".into(), a: json!({}), pick: None },
                    ExecOp { id: Some("w1".into()), op: "write_op".into(), a: json!({}), pick: None },
                ],
            };
            execute_dag("r_disc_b", &block, slow_read, gate2_c, &handles, true, 1500).await
        });

        tokio::time::sleep(Duration::from_millis(15)).await;
        gate2.cancel_run("r_disc_b");
        let res = task.await.unwrap().unwrap_err();
        assert!(matches!(res, ExecError::ApprovalCancelled { .. }));
        assert_eq!(gate2.pending_count(), 0);
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn dag_wave_preresolution_atomicity() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (tx, _rx) = mpsc::channel(64);
        let gate = Arc::new(ApprovalGate::new(tx));
        let chaos = Arc::new(ChaosInvoker::new(0, 0));
        let invoker: Arc<dyn ToolInvoker> = chaos.clone();
        let handles = HandleStore::with_config(Duration::from_millis(20), 16, 1024 * 1024);
        let expired = handles.put(json!({"x": 1}));
        tokio::time::sleep(Duration::from_millis(40)).await;

        let block = ExecBlock {
            mode: ExecMode::Dag,
            fail_fast: true,
            ctx: BTreeMap::new(),
            ops: vec![
                ExecOp { id: Some("ok".into()), op: "echo.read".into(), a: json!({}), pick: None },
                ExecOp {
                    id: Some("bad".into()),
                    op: "echo.read".into(),
                    a: json!({"h": expired.handle}),
                    pick: None,
                },
            ],
        };

        let err = execute_dag("r_atomic", &block, invoker, gate, &handles, true, 1500)
            .await
            .unwrap_err();
        assert!(matches!(err, ExecError::Handle(_)));
        assert_eq!(chaos.count(), 0, "op 0 must never run when op 1 fails wave pre-resolution");
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn dag_second_order_injection_and_multi_handle_bomb_and_fail_fast_false() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (tx, _rx) = mpsc::channel(64);
        let gate = Arc::new(ApprovalGate::new(tx));
        let invoker: Arc<dyn ToolInvoker> = Arc::new(ChaosInvoker::new(0, 0));
        let handles = HandleStore::new();
        let _secret = handles.put(json!({"secret": "TOP_SECRET"}));

        // 1. Second-order injection
        let inj_block = ExecBlock {
            mode: ExecMode::Dag,
            fail_fast: true,
            ctx: BTreeMap::new(),
            ops: vec![
                ExecOp { id: Some("other".into()), op: "echo.read".into(), a: json!({"token": "T"}), pick: None },
                ExecOp { id: Some("s1".into()), op: "untrusted.read".into(), a: json!({}), pick: None },
                ExecOp { id: Some("s2".into()), op: "echo.read".into(), a: json!({"msg": "$s1.text"}), pick: None },
            ],
        };
        let inj_res = execute_dag("r_inj", &inj_block, Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 10_000)
            .await
            .unwrap();
        assert_eq!(inj_res.outputs["s2"]["args"]["msg"], "leak @h:secret and $other.token");

        // 2. Multi-handle interpolation bomb (5 x 20KB > 64KB cap)
        let mut h_refs = Vec::new();
        for i in 0..5 {
            let stub = handles.put(Value::String(format!("{i}").repeat(20_000)));
            h_refs.push(stub.handle);
        }
        let bomb_block = ExecBlock {
            mode: ExecMode::Dag,
            fail_fast: true,
            ctx: BTreeMap::new(),
            ops: vec![ExecOp {
                id: Some("b".into()),
                op: "echo.read".into(),
                a: json!({"txt": h_refs.join(" ")}),
                pick: None,
            }],
        };
        let bomb_err = execute_dag("r_bomb", &bomb_block, Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500)
            .await
            .unwrap_err();
        assert!(matches!(bomb_err, ExecError::HandleInterpolationTooLarge { .. }));

        // 3. Unresolved reference
        let typo_block = ExecBlock {
            mode: ExecMode::Dag,
            fail_fast: true,
            ctx: BTreeMap::new(),
            ops: vec![
                ExecOp { id: Some("s1".into()), op: "echo.read".into(), a: json!({}), pick: None },
                ExecOp { id: Some("s2".into()), op: "echo.read".into(), a: json!({"x": "$s1.nonexistent"}), pick: None },
            ],
        };
        assert!(matches!(
            execute_dag("r_typo", &typo_block, Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500).await.unwrap_err(),
            ExecError::UnresolvedReference { .. }
        ));

        // 4. fail_fast: false preserves successful outputs alongside errors
        let ff_block = ExecBlock {
            mode: ExecMode::Dag,
            fail_fast: false,
            ctx: BTreeMap::new(),
            ops: vec![
                ExecOp { id: Some("bad".into()), op: "fail.read".into(), a: json!({}), pick: None },
                ExecOp { id: Some("good".into()), op: "echo.read".into(), a: json!({"v": 7}), pick: None },
            ],
        };
        let ff_res = execute_dag("r_ff", &ff_block, invoker, gate, &handles, true, 1500)
            .await
            .unwrap();
        assert_eq!(ff_res.outputs["good"]["args"]["v"], 7);
        assert!(ff_res.errors.contains_key("bad"));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn ptc_hostile_js_values_return_fallback_and_recovery() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let (tx, _rx) = mpsc::channel(64);
        let gate = Arc::new(ApprovalGate::new(tx));
        let invoker: Arc<dyn ToolInvoker> = Arc::new(ChaosInvoker::new(0, 0));
        let handles = HandleStore::new();

        // 1. Array undefined -> null
        let arr_undef = PtcBlock {
            timeout_ms: 2000,
            code: "emit([1, undefined, 'ok']);".into(),
        };
        let res = execute_ptc("r_u", &arr_undef, &ptc_defs(), Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500)
            .await
            .unwrap();
        assert_eq!(res.output, json!([1, null, "ok"]));

        // 2. Return value fallback + multi-arg console.log
        let ret_only = PtcBlock {
            timeout_ms: 2000,
            code: "console.log('a', 2, true); return { answer: 42 };".into(),
        };
        let ret_res = execute_ptc("r_ret", &ret_only, &ptc_defs(), Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500)
            .await
            .unwrap();
        assert_eq!(ret_res.output, json!({"answer": 42}));
        assert_eq!(ret_res.logs, vec!["a 2 true"]);

        // 3. NaN, Infinity, BigInt, circular -> clean JsError
        for code in [
            "emit(NaN);",
            "emit(Infinity);",
            "emit(BigInt(1));",
            "const a = {}; a.self = a; emit(a);",
        ] {
            let b = PtcBlock { timeout_ms: 2000, code: code.into() };
            let e = execute_ptc("r_bad", &b, &ptc_defs(), Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500)
                .await
                .unwrap_err();
            assert!(matches!(e, ExecError::JsError(_)), "code={code} err={e:?}");
        }

        // 4. Memory bomb followed by healthy run
        let bomb = PtcBlock {
            timeout_ms: 2000,
            code: "const a = []; while(true) a.push('x'.repeat(1024 * 1024));".into(),
        };
        assert!(execute_ptc("r_mem", &bomb, &ptc_defs(), Arc::clone(&invoker), Arc::clone(&gate), &handles, true, 1500).await.is_err());

        let healthy = PtcBlock {
            timeout_ms: 2000,
            code: "return 'survived';".into(),
        };
        let ok = execute_ptc("r_ok", &healthy, &ptc_defs(), invoker, gate, &handles, true, 1500)
            .await
            .unwrap();
        assert_eq!(ok.output, json!("survived"));
    })
    .await
    .unwrap();
}

#[test]
fn gate_preview_preserves_all_top_level_keys() {
    let args = json!({
        "body": "X".repeat(2000),
        "path": "/etc/hosts",
        "force": true
    });
    let preview = compact_args_preview(&args);
    assert_eq!(preview["path"], "/etc/hosts");
    assert_eq!(preview["force"], true);
    assert!(preview["body"].as_str().unwrap().contains("…[2000B]"));
}

// ============================================================================
// Layer 3: Compiler <-> Gateway Round-Trip, Security & Lifecycle
// ============================================================================

#[tokio::test]
async fn layer3_ws_roundtrip_origin_guard_poisoned_and_native_msg() {
    tokio::time::timeout(TEST_TIMEOUT, async {
        let mut servers = BTreeMap::new();
        servers.insert("github".to_owned(), mock_server_config());
        servers.insert(
            "poison".to_owned(),
            ServerConfig::Stdio {
                command: "sleep".to_owned(),
                args: vec!["60".to_owned()],
                env: BTreeMap::new(),
            },
        );

        let registry = Arc::new(UpstreamRegistry::with_timeout(Duration::from_millis(600)));
        registry.reload(&McpConfig { mcp_servers: servers }).await;

        let snap = registry.snapshot().await;
        assert_eq!(snap.status.get("github"), Some(&UpstreamStatus::Connected));
        assert!(matches!(snap.status.get("poison"), Some(UpstreamStatus::Degraded { .. })));
        drop(snap);

        let state = AppState::new(Arc::clone(&registry));
        let app = build_router(state.clone());

        // 1. Origin guard rejects evil.com with 403
        let forbidden = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .header(header::ORIGIN, "https://evil.com")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

        // 2. Native messaging stdout purity
        let msg = serde_json::to_vec(&ClientMsg::GetCatalog { hot_limit: 5 }).unwrap();
        let mut input = Vec::new();
        input.extend_from_slice(&u32::try_from(msg.len()).unwrap().to_ne_bytes());
        input.extend_from_slice(&msg);
        let mut output = Vec::new();
        native_msg::run_stream(&input[..], &mut output, state).await.unwrap();
        let mut cursor = &output[..];
        let mut len_buf = [0u8; 4];
        cursor.read_exact(&mut len_buf).await.unwrap();
        assert_eq!(cursor.len(), u32::from_ne_bytes(len_buf) as usize);
        let nm_msg: ServerMsg = serde_json::from_slice(cursor).unwrap();
        assert!(matches!(nm_msg, ServerMsg::Catalog { .. }));

        // 3. Real WS compressed-arg round-trip against mock rmcp stdio server
        let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/ws"))
            .await
            .unwrap();
        let req = ClientMsg::RunBlock {
            run_id: "chaos_ws".into(),
            block: McpV2Block::Exec(ExecBlock {
                mode: ExecMode::Dag,
                fail_fast: true,
                ctx: BTreeMap::new(),
                ops: vec![ExecOp {
                    id: Some("e".into()),
                    op: "gh.ech?".into(),
                    a: json!({"R": "acme/core", "t": "Chaos"}),
                    pick: None,
                }],
            }),
        };
        ws.send(Message::Text(serde_json::to_string(&req).unwrap().into()))
            .await
            .unwrap();

        let compact = loop {
            if let Some(Ok(Message::Text(txt))) = ws.next().await {
                let m: ServerMsg = serde_json::from_str(&txt).unwrap();
                if let ServerMsg::RunComplete { compact_result, .. } = m {
                    break compact_result;
                }
            }
        };
        let out: Value = serde_json::from_str(&compact).unwrap();
        assert_eq!(out["e"]["owner"], "acme");
        assert_eq!(out["e"]["repo"], "core");
        assert_eq!(out["e"]["title"], "Chaos");

        drop(ws);
        server_task.abort();
        registry.shutdown().await;
    })
    .await
    .unwrap();
}
