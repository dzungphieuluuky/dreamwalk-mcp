//! `axum 0.8` local HTTP/WebSocket server bound strictly to `127.0.0.1`
//! with extension/localhost origin enforcement.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::get;
use axum::Router;
use dw_executor::{ApprovalGate, PtcToolDef, ToolInvoker, execute_dag, execute_ptc};
use dw_handles::HandleStore;
use dw_protocol::{ClientMsg, McpV2Block, ServerMsg};
use serde::Serialize;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::upstream::{SnapshotInvoker, UpstreamRegistry};

const DEFAULT_MAX_INLINE_BYTES: usize = 1_500;

/// Shared gateway state passed to HTTP/WebSocket handlers and Native Messaging.
#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<UpstreamRegistry>,
    pub handles: HandleStore,
    pub max_inline_bytes: usize,
    pub auto_read: bool,
}

impl AppState {
    pub fn new(registry: Arc<UpstreamRegistry>) -> Self {
        Self {
            registry,
            handles: HandleStore::new(),
            max_inline_bytes: DEFAULT_MAX_INLINE_BYTES,
            auto_read: true,
        }
    }
}

#[derive(Serialize)]
struct HealthResponse {
    version: &'static str,
    connected_servers: usize,
    degraded_servers: usize,
    cached_tools: usize,
    handles: usize,
}

/// Build the `axum 0.8` router with `/health`, `/ws`, and strict origin middleware.
pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/ws", get(ws_handler))
        .layer(middleware::from_fn(origin_guard))
        .with_state(state)
}

/// Bind strictly to `127.0.0.1:<port>` and serve until shutdown.
pub async fn serve(port: u16, state: AppState) -> anyhow::Result<()> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!(%addr, "dw-gateway listening");
    axum::serve(listener, build_router(state)).await?;
    Ok(())
}

async fn origin_guard(req: Request, next: Next) -> Response {
    if let Some(origin) = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let allowed = origin.starts_with("chrome-extension://")
            || origin.starts_with("moz-extension://")
            || origin.starts_with("http://localhost")
            || origin.starts_with("http://127.0.0.1");
        if !allowed {
            return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
        }
    }
    next.run(req).await
}

async fn health_handler(State(state): State<AppState>) -> Json<HealthResponse> {
    let (connected_servers, degraded_servers, cached_tools) =
        state.registry.health_counts().await;
    Json(HealthResponse {
        version: env!("CARGO_PKG_VERSION"),
        connected_servers,
        degraded_servers,
        cached_tools,
        handles: state.handles.len(),
    })
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_session(socket, state))
}

async fn handle_ws_session(mut socket: WebSocket, state: AppState) {
    let (out_tx, mut out_rx) = mpsc::channel::<ServerMsg>(128);
    let gate = Arc::new(ApprovalGate::new(out_tx.clone()));
    let mut active_runs: HashSet<String> = HashSet::new();
    let mut run_tasks: Vec<JoinHandle<()>> = Vec::new();

    loop {
        tokio::select! {
            Some(msg) = out_rx.recv() => {
                if let Ok(json) = serde_json::to_string(&msg)
                    && socket.send(Message::Text(json.into())).await.is_err()
                {
                    break;
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<ClientMsg>(&text) {
                            Ok(client_msg) => {
                                if let Some(handle) = dispatch_client_msg(
                                    client_msg,
                                    &state,
                                    &gate,
                                    &out_tx,
                                    &mut active_runs,
                                ).await {
                                    run_tasks.push(handle);
                                }
                            }
                            Err(err) => {
                                let _ = out_tx.send(ServerMsg::Error {
                                    run_id: None,
                                    message: format!("invalid client message: {err}"),
                                }).await;
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
        }
    }

    // Disconnect cleanup: cancel all pending approvals and abort active run tasks.
    for run_id in active_runs {
        gate.cancel_run(&run_id);
    }
    for task in run_tasks {
        task.abort();
    }
}

/// Dispatch a single [`ClientMsg`], returning an optional background task handle for `RunBlock`.
pub async fn dispatch_client_msg(
    msg: ClientMsg,
    state: &AppState,
    gate: &Arc<ApprovalGate>,
    out_tx: &mpsc::Sender<ServerMsg>,
    active_runs: &mut HashSet<String>,
) -> Option<JoinHandle<()>> {
    match msg {
        ClientMsg::GetCatalog { hot_limit } => {
            let compiled = state.registry.compiled_catalog(hot_limit).await;
            let _ = out_tx
                .send(ServerMsg::Catalog {
                    prompt: compiled.prompt,
                    raw_tokens_est: compiled.raw_tokens_est,
                    compiled_tokens_est: compiled.compiled_tokens_est,
                })
                .await;
            None
        }
        ClientMsg::ApproveStep {
            run_id,
            step_id,
            approved,
        } => {
            if !gate.resolve(&run_id, &step_id, approved) {
                let _ = out_tx
                    .send(ServerMsg::Error {
                        run_id: Some(run_id),
                        message: format!("no pending approval for step '{step_id}'"),
                    })
                    .await;
            }
            None
        }
        ClientMsg::InspectHandle {
            handle,
            offset,
            limit,
        } => {
            match state.handles.get_slice_with_total(&handle, offset, limit) {
                Some((content, total_bytes)) => {
                    let _ = out_tx
                        .send(ServerMsg::HandleContent {
                            handle,
                            content,
                            total_bytes,
                            offset,
                        })
                        .await;
                }
                None => {
                    let _ = out_tx
                        .send(ServerMsg::Error {
                            run_id: None,
                            message: format!("handle '{handle}' not found or expired"),
                        })
                        .await;
                }
            }
            None
        }
        ClientMsg::RunBlock { run_id, block } => {
            active_runs.insert(run_id.clone());
            let state = state.clone();
            let gate = Arc::clone(gate);
            let out_tx = out_tx.clone();

            Some(tokio::spawn(async move {
                let started = Instant::now();
                let snap = state.registry.snapshot().await;
                let ptc_defs: Vec<PtcToolDef> = snap
                    .catalog
                    .tools
                    .iter()
                    .map(|t| PtcToolDef {
                        alias: t.alias.clone(),
                        js_ident: t.js_ident.clone(),
                    })
                    .collect();
                let invoker: Arc<dyn ToolInvoker> = Arc::new(SnapshotInvoker::new(snap));

                let result = match block {
                    McpV2Block::Exec(exec_block) => execute_dag(
                        &run_id,
                        &exec_block,
                        invoker,
                        gate,
                        &state.handles,
                        state.auto_read,
                        state.max_inline_bytes,
                    )
                    .await
                    .map(|r| {
                        let compact_result = serde_json::to_string(&r.outputs).unwrap_or_default();
                        (compact_result, r.handles)
                    }),
                    McpV2Block::Ptc(ptc_block) => execute_ptc(
                        &run_id,
                        &ptc_block,
                        &ptc_defs,
                        invoker,
                        gate,
                        &state.handles,
                        state.auto_read,
                        state.max_inline_bytes,
                    )
                    .await
                    .map(|r| {
                        let compact_result = serde_json::to_string(&r.output).unwrap_or_default();
                        (compact_result, r.handles)
                    }),
                };

                let elapsed_ms = started.elapsed().as_millis() as u64;
                match result {
                    Ok((compact_result, handles)) => {
                        let _ = out_tx
                            .send(ServerMsg::RunComplete {
                                run_id,
                                compact_result,
                                handles,
                                elapsed_ms,
                            })
                            .await;
                    }
                    Err(err) => {
                        let _ = out_tx
                            .send(ServerMsg::Error {
                                run_id: Some(run_id),
                                message: err.to_string(),
                            })
                            .await;
                    }
                }
            }))
        }
    }
}
