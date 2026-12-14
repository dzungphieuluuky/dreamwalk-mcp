//! `axum 0.8` local HTTP/WebSocket server bound strictly to `127.0.0.1`
//! with extension/localhost origin enforcement.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::get;
use axum::Router;
use dashmap::DashSet;
use dw_core::executor::{ApprovalGate, ToolInvoker, execute_dag_with_delta, execute_ptc};
use dw_core::handles::{DeltaCache, HandleStore};
use dw_core::protocol::{ClientMsg, McpV2Block, ServerMsg};
use serde::Serialize;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::upstream::{SnapshotInvoker, UpstreamRegistry};

const DEFAULT_MAX_INLINE_BYTES: usize = 1_500;

static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

/// Shared gateway state passed to HTTP/WebSocket handlers and Native Messaging.
#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<UpstreamRegistry>,
    pub handles: HandleStore,
    pub delta: DeltaCache,
    pub max_inline_bytes: usize,
    pub auto_read: bool,
    pub auth_token: Option<String>,
}

impl AppState {
    pub fn new(registry: Arc<UpstreamRegistry>) -> Self {
        Self {
            registry,
            handles: HandleStore::new(),
            delta: DeltaCache::new(),
            max_inline_bytes: DEFAULT_MAX_INLINE_BYTES,
            auto_read: true,
            auth_token: None,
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

/// Build the `axum 0.8` router with `/health`, `/ws`, and strict localhost/origin/auth middleware.
pub fn build_router(state: AppState) -> Router {
    let auth_state = state.clone();
    Router::new()
        .route("/health", get(health_handler))
        .route("/ws", get(ws_handler))
        .layer(middleware::from_fn_with_state(auth_state, security_guard))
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

async fn security_guard(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    // 1. DNS-rebinding guard: Host header (when present) must be 127.0.0.1, localhost, or [::1].
    if let Some(host) = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()) {
        let host_only = host.split(':').next().unwrap_or(host);
        let valid_host = matches!(host_only, "127.0.0.1" | "localhost" | "[::1]");
        if !valid_host {
            return (StatusCode::FORBIDDEN, "host not allowed").into_response();
        }
    }

    // 2. Origin guard: allow only extension/localhost origins when Origin is present.
    if let Some(origin) = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let allowed = origin.starts_with("chrome-extension://")
            || origin.starts_with("moz-extension://")
            || origin.starts_with("http://localhost")
            || origin.starts_with("http://127.0.0.1");
        if !allowed {
            return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
        }
    }

    // 3. Optional per-launch bearer token check (header or ?token= query param).
    if let Some(expected) = state.auth_token.as_deref() {
        let bearer_ok = req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .is_some_and(|t| t == expected);
        let query_ok = req
            .uri()
            .query()
            .into_iter()
            .flat_map(|q| q.split('&'))
            .any(|pair| pair.strip_prefix("token=") == Some(expected));
        if !bearer_ok && !query_ok {
            return (StatusCode::UNAUTHORIZED, "missing or invalid auth token").into_response();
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
    let session_id = format!("ws_{}", SESSION_SEQ.fetch_add(1, Ordering::Relaxed));
    let (out_tx, mut out_rx) = mpsc::channel::<ServerMsg>(128);
    let gate = Arc::new(ApprovalGate::new(out_tx.clone()));
    let active_runs = Arc::new(DashSet::<String>::new());
    let mut run_tasks: Vec<JoinHandle<()>> = Vec::new();
    let mut out_buf: Vec<u8> = Vec::with_capacity(512);

    loop {
        run_tasks.retain(|h| !h.is_finished());
        tokio::select! {
            Some(msg) = out_rx.recv() => {
                out_buf.clear();
                if serde_json::to_writer(&mut out_buf, &msg).is_ok()
                    && let Ok(txt) = std::str::from_utf8(&out_buf)
                    && socket.send(Message::Text(txt.into())).await.is_err()
                {
                    break;
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<ClientMsg>(&text) {
                            Ok(client_msg) => {
                                if let Some(handle) = dispatch_client_msg_with_session(
                                    &session_id,
                                    client_msg,
                                    &state,
                                    &gate,
                                    &out_tx,
                                    &active_runs,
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

    // Disconnect cleanup: cancel all pending approvals, abort active run tasks, and clear session delta cache.
    for entry in active_runs.iter() {
        gate.cancel_run(entry.key());
    }
    for task in run_tasks {
        task.abort();
    }
    state.delta.clear_session(&session_id);
}

/// Dispatch a single [`ClientMsg`], returning an optional background task handle for `RunBlock`.
pub async fn dispatch_client_msg(
    msg: ClientMsg,
    state: &AppState,
    gate: &Arc<ApprovalGate>,
    out_tx: &mpsc::Sender<ServerMsg>,
    active_runs: &Arc<DashSet<String>>,
) -> Option<JoinHandle<()>> {
    dispatch_client_msg_with_session("default", msg, state, gate, out_tx, active_runs).await
}

async fn dispatch_client_msg_with_session(
    session_id: &str,
    msg: ClientMsg,
    state: &AppState,
    gate: &Arc<ApprovalGate>,
    out_tx: &mpsc::Sender<ServerMsg>,
    active_runs: &Arc<DashSet<String>>,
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
            let active_runs_guard = Arc::clone(active_runs);
            let state = state.clone();
            let gate = Arc::clone(gate);
            let out_tx = out_tx.clone();
            let session_id = session_id.to_owned();

            Some(tokio::spawn(async move {
                struct RunIdGuard {
                    set: Arc<DashSet<String>>,
                    run_id: String,
                }
                impl Drop for RunIdGuard {
                    fn drop(&mut self) {
                        self.set.remove(&self.run_id);
                    }
                }
                let _run_guard = RunIdGuard {
                    set: active_runs_guard,
                    run_id: run_id.clone(),
                };
                let started = Instant::now();
                let snap = state.registry.snapshot().await;
                let ptc_defs = match &block {
                    McpV2Block::Ptc(_) => Some(Arc::clone(&snap.ptc_defs)),
                    McpV2Block::Exec(_) => None,
                };
                let invoker: Arc<dyn ToolInvoker> =
                    Arc::new(SnapshotInvoker::new(snap, state.handles.clone()));

                let result = match block {
                    McpV2Block::Exec(exec_block) => execute_dag_with_delta(
                        &run_id,
                        &exec_block,
                        invoker,
                        gate,
                        &state.handles,
                        Some((&state.delta, &session_id)),
                        state.auto_read,
                        state.max_inline_bytes,
                    )
                    .await
                    .map(|r| (r.to_dw_out(), r.handles, r.raw_bytes, r.compact_bytes)),
                    McpV2Block::Ptc(ptc_block) => execute_ptc(
                        &run_id,
                        &ptc_block,
                        ptc_defs.as_deref().unwrap_or(&[]),
                        invoker,
                        gate,
                        &state.handles,
                        state.auto_read,
                        state.max_inline_bytes,
                    )
                    .await
                    .map(|r| (r.to_dw_out(), r.handles, r.raw_bytes, r.compact_bytes)),
                };

                let elapsed_ms = started.elapsed().as_millis() as u64;
                match result {
                    Ok((compact_result, handles, raw_bytes, compact_bytes)) => {
                        let _ = out_tx
                            .send(ServerMsg::RunComplete {
                                run_id,
                                compact_result,
                                handles,
                                elapsed_ms,
                                raw_bytes: Some(raw_bytes),
                                compact_bytes: Some(compact_bytes),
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
