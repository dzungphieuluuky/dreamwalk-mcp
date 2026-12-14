use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use dw_daemon::config::{McpConfig, ServerConfig, spawn_config_watcher};
use dw_daemon::native_msg;
use dw_daemon::{AppState, UpstreamRegistry, UpstreamStatus, build_router};
use dw_core::protocol::{ClientMsg, ExecBlock, ExecMode, ExecOp, McpV2Block, PtcBlock, ServerMsg};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio_tungstenite::tungstenite::Message;

fn mock_server_config() -> ServerConfig {
    let manifest_dir = env!("CARGO_MANIFEST_DIR");
    let workspace_bin = std::path::Path::new(manifest_dir)
        .join("../..")
        .join("target/debug/examples/mock_mcp_server");
    if workspace_bin.exists() {
        return ServerConfig::Stdio {
            command: workspace_bin.to_string_lossy().into_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
        };
    }
    ServerConfig::Stdio {
        command: "cargo".to_owned(),
        args: vec![
            "run".to_owned(),
            "-q".to_owned(),
            "--manifest-path".to_owned(),
            format!("{manifest_dir}/Cargo.toml"),
            "--example".to_owned(),
            "mock_mcp_server".to_owned(),
        ],
        env: BTreeMap::new(),
    }
}

#[tokio::test]
async fn end_to_end_ws_catalog_dag_ptc_and_poisoned_server() {
    let mut servers = BTreeMap::new();
    servers.insert("github".to_owned(), mock_server_config());
    // Poisoned hanging server must degrade within timeout without blocking healthy server.
    servers.insert(
        "poison".to_owned(),
        ServerConfig::Stdio {
            command: "sleep".to_owned(),
            args: vec!["60".to_owned()],
            env: BTreeMap::new(),
        },
    );

    let registry = Arc::new(UpstreamRegistry::with_timeout(Duration::from_millis(8000)));
    // Wait: sleep 60 would take 8s if timeout is 8s; use 2 separate reloads or 1500ms?
    // cargo run -q takes <500ms when precompiled, so 2500ms is plenty for healthy and fast for poison.
    drop(registry);
    let registry = Arc::new(UpstreamRegistry::with_timeout(Duration::from_millis(2500)));
    registry.reload(&McpConfig { mcp_servers: servers }).await;

    let snap = registry.snapshot().await;
    assert_eq!(snap.status.get("github"), Some(&UpstreamStatus::Connected));
    assert!(matches!(
        snap.status.get("poison"),
        Some(UpstreamStatus::Degraded { .. })
    ));
    drop(snap);

    let state = AppState::new(Arc::clone(&registry));
    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    // 1. Connect WebSocket client to /ws
    let url = format!("ws://{addr}/ws");
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();

    // 2. Request get_catalog
    let get_cat = serde_json::to_string(&ClientMsg::GetCatalog { hot_limit: 12 }).unwrap();
    ws.send(Message::Text(get_cat.into())).await.unwrap();

    let cat_msg: ServerMsg = match ws.next().await.unwrap().unwrap() {
        Message::Text(txt) => serde_json::from_str(&txt).unwrap(),
        other => panic!("expected text, got {other:?}"),
    };
    match cat_msg {
        ServerMsg::Catalog { prompt, .. } => {
            assert!(prompt.contains("R=owner/repo"));
            assert!(prompt.contains("gh.ech?"));
            assert!(prompt.contains("gh.sum?"));
        }
        other => panic!("expected Catalog, got {other:?}"),
    }

    // 3. Run a 2-step DAG using compressed args ("R": "acme/core", "t": "Sync")
    let dag_req = ClientMsg::RunBlock {
        run_id: "run_dag_1".into(),
        block: McpV2Block::Exec(ExecBlock {
            mode: ExecMode::Dag,
            fail_fast: true,
            ctx: BTreeMap::new(),
            ops: vec![
                ExecOp {
                    id: Some("e".into()),
                    op: "gh.ech?".into(),
                    a: json!({"R": "acme/core", "t": "Sync"}),
                    pick: None,
                },
                ExecOp {
                    id: Some("s".into()),
                    op: "gh.sum?".into(),
                    a: json!({"a": 19, "b": 23}),
                    pick: None,
                },
            ],
        }),
    };
    ws.send(Message::Text(serde_json::to_string(&dag_req).unwrap().into()))
        .await
        .unwrap();

    let dag_complete = loop {
        match ws.next().await.unwrap().unwrap() {
            Message::Text(txt) => {
                let msg: ServerMsg = serde_json::from_str(&txt).unwrap();
                match msg {
                    ServerMsg::RunComplete {
                        run_id,
                        compact_result,
                        ..
                    } if run_id == "run_dag_1" => break compact_result,
                    ServerMsg::StepState { .. } => continue,
                    other => panic!("unexpected msg: {other:?}"),
                }
            }
            _ => continue,
        }
    };
    assert!(dag_complete.contains("# e:"));
    assert!(dag_complete.contains("\"owner\":\"acme\""));
    assert!(dag_complete.contains("\"repo\":\"core\""));
    assert!(dag_complete.contains("\"title\":\"Sync\""));
    assert!(dag_complete.contains("# s:\n{\"sum\":42.0}"));

    // 4. Run 1 PTC script calling the mock rmcp server
    let ptc_req = ClientMsg::RunBlock {
        run_id: "run_ptc_1".into(),
        block: McpV2Block::Ptc(PtcBlock {
            timeout_ms: 4000,
            code: "const r = await tools.github_get_sum({a: 7, b: 8}); emit(r.sum);".into(),
        }),
    };
    ws.send(Message::Text(serde_json::to_string(&ptc_req).unwrap().into()))
        .await
        .unwrap();

    let ptc_complete = loop {
        match ws.next().await.unwrap().unwrap() {
            Message::Text(txt) => {
                let msg: ServerMsg = serde_json::from_str(&txt).unwrap();
                match msg {
                    ServerMsg::RunComplete {
                        run_id,
                        compact_result,
                        ..
                    } if run_id == "run_ptc_1" => break compact_result,
                    ServerMsg::StepState { .. } => continue,
                    other => panic!("unexpected msg: {other:?}"),
                }
            }
            _ => continue,
        }
    };
    assert_eq!(ptc_complete, "15");

    drop(ws);
    server_task.abort();
    registry.shutdown().await;
}

#[tokio::test]
async fn atomic_editor_save_triggers_config_watcher() {
    let dir = tempfile::tempdir().unwrap();
    let cfg_path = dir.path().join("mcp_config.json");
    std::fs::write(&cfg_path, r#"{"mcpServers":{}}"#).unwrap();

    let reloads = Arc::new(AtomicUsize::new(0));
    let reloads_cb = Arc::clone(&reloads);
    let _watcher = spawn_config_watcher(cfg_path.clone(), move |_cfg| {
        reloads_cb.fetch_add(1, Ordering::SeqCst);
    })
    .unwrap();

    // Simulate Vim/VSCode atomic save: write tmp + rename over target twice.
    for i in 0..2 {
        let tmp = dir.path().join("mcp_config.json.tmp");
        std::fs::write(&tmp, format!(r#"{{"mcpServers":{{}},"_rev":{i}}}"#)).unwrap();
        std::fs::rename(&tmp, &cfg_path).unwrap();
        tokio::time::sleep(Duration::from_millis(350)).await;
    }

    assert!(
        reloads.load(Ordering::SeqCst) >= 2,
        "expected >= 2 atomic-save reloads, got {}",
        reloads.load(Ordering::SeqCst)
    );
}

#[tokio::test]
async fn native_messaging_outputs_strict_length_prefixed_json() {
    let registry = Arc::new(UpstreamRegistry::new());
    let state = AppState::new(registry);

    let msg = serde_json::to_vec(&ClientMsg::GetCatalog { hot_limit: 5 }).unwrap();
    let mut input = Vec::new();
    input.extend_from_slice(&u32::try_from(msg.len()).unwrap().to_ne_bytes());
    input.extend_from_slice(&msg);

    let mut output = Vec::new();
    native_msg::run_stream(&input[..], &mut output, state)
        .await
        .unwrap();

    let mut cursor = &output[..];
    let mut len_buf = [0u8; 4];
    cursor.read_exact(&mut len_buf).await.unwrap();
    let frame_len = u32::from_ne_bytes(len_buf) as usize;
    assert_eq!(cursor.len(), frame_len);

    let server_msg: ServerMsg = serde_json::from_slice(cursor).unwrap();
    assert!(matches!(server_msg, ServerMsg::Catalog { .. }));
}
