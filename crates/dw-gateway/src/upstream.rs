//! Upstream MCP client registry powered by `rmcp 3.10` with atomic hot-reload,
//! per-server connect timeouts, and reverse telegraphic arg expansion.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use dw_compiler::{CompiledCatalog, ToolAnnotations, UpstreamTool, compile_catalog, find_tools};
use dw_executor::{PtcToolDef, ToolInvoker};
use dw_protocol::RiskTier;
use rmcp::ServiceExt;
use rmcp::model::{CallToolRequestParams, Tool as RmcpTool};
use rmcp::service::{RoleClient, RunningService};
use rmcp::transport::TokioChildProcess;
use rmcp::transport::streamable_http_client::{
    StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
};
use serde_json::{Map, Value};
use tokio::process::Command;
use tokio::sync::RwLock;

use crate::config::{McpConfig, ServerConfig};

const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_HOT_LIMIT: usize = 12;

/// Connection health of an upstream MCP server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpstreamStatus {
    Connected,
    Degraded { error: String },
}

/// Immutable point-in-time snapshot of connected upstream clients and compiled catalog.
/// In-flight runs hold an `Arc<RegistrySnapshot>` so hot-reloads never disrupt them.
pub struct RegistrySnapshot {
    pub clients: BTreeMap<String, RunningService<RoleClient, ()>>,
    pub status: BTreeMap<String, UpstreamStatus>,
    pub raw_tools: Vec<UpstreamTool>,
    pub catalog: CompiledCatalog,
}

impl Default for RegistrySnapshot {
    fn default() -> Self {
        Self {
            clients: BTreeMap::new(),
            status: BTreeMap::new(),
            raw_tools: Vec::new(),
            catalog: compile_catalog(&[], DEFAULT_HOT_LIMIT),
        }
    }
}

/// Thread-safe, hot-reloadable registry of upstream `rmcp` clients.
pub struct UpstreamRegistry {
    snapshot: RwLock<Arc<RegistrySnapshot>>,
    connect_timeout: Duration,
}

impl Default for UpstreamRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl UpstreamRegistry {
    pub fn new() -> Self {
        Self::with_timeout(DEFAULT_CONNECT_TIMEOUT)
    }

    pub fn with_timeout(connect_timeout: Duration) -> Self {
        Self {
            snapshot: RwLock::new(Arc::new(RegistrySnapshot::default())),
            connect_timeout,
        }
    }

    /// Connect to all servers in `cfg` concurrently (bounded by `connect_timeout` per server),
    /// atomically swap the active snapshot, and shut down replaced clients cleanly.
    pub async fn reload(&self, cfg: &McpConfig) {
        let mut join_set = tokio::task::JoinSet::new();
        for (name, server_cfg) in &cfg.mcp_servers {
            let name = name.clone();
            let server_cfg = server_cfg.clone();
            let timeout = self.connect_timeout;
            join_set.spawn(async move {
                let res = tokio::time::timeout(timeout, connect_one(&name, &server_cfg)).await;
                (name, res)
            });
        }

        let mut clients = BTreeMap::new();
        let mut status = BTreeMap::new();
        let mut raw_tools = Vec::new();

        while let Some(joined) = join_set.join_next().await {
            let Ok((name, outcome)) = joined else {
                continue;
            };
            match outcome {
                Ok(Ok((client, tools))) => {
                    status.insert(name.clone(), UpstreamStatus::Connected);
                    raw_tools.extend(tools.into_iter().map(|t| convert_tool(&name, t)));
                    clients.insert(name, client);
                }
                Ok(Err(err)) => {
                    tracing::warn!(server = %name, %err, "upstream server marked degraded");
                    status.insert(
                        name,
                        UpstreamStatus::Degraded {
                            error: err.to_string(),
                        },
                    );
                }
                Err(_) => {
                    tracing::warn!(server = %name, "upstream server connect timed out");
                    status.insert(
                        name,
                        UpstreamStatus::Degraded {
                            error: format!("connect timed out after {:?}", self.connect_timeout),
                        },
                    );
                }
            }
        }

        let catalog = compile_catalog(&raw_tools, DEFAULT_HOT_LIMIT);
        let next = Arc::new(RegistrySnapshot {
            clients,
            status,
            raw_tools,
            catalog,
        });

        let prev = {
            let mut guard = self.snapshot.write().await;
            std::mem::replace(&mut *guard, next)
        };

        // Gracefully close old clients only if no in-flight run still holds the Arc.
        if let Ok(old) = Arc::try_unwrap(prev) {
            shutdown_clients(old.clients).await;
        }
    }

    /// Acquire a point-in-time snapshot of the registry.
    pub async fn snapshot(&self) -> Arc<RegistrySnapshot> {
        Arc::clone(&*self.snapshot.read().await)
    }

    /// Compile a catalog view for the requested `hot_limit`.
    pub async fn compiled_catalog(&self, hot_limit: usize) -> CompiledCatalog {
        let snap = self.snapshot().await;
        compile_catalog(&snap.raw_tools, hot_limit)
    }

    /// Return `(connected_count, degraded_count, tool_count)` for `/health`.
    pub async fn health_counts(&self) -> (usize, usize, usize) {
        let snap = self.snapshot().await;
        let connected = snap
            .status
            .values()
            .filter(|s| matches!(s, UpstreamStatus::Connected))
            .count();
        let degraded = snap.status.len().saturating_sub(connected);
        (connected, degraded, snap.raw_tools.len())
    }

    /// Build PTC tool definitions from the current snapshot.
    pub async fn ptc_tool_defs(&self) -> Vec<PtcToolDef> {
        let snap = self.snapshot().await;
        snap.catalog
            .tools
            .iter()
            .map(|t| PtcToolDef {
                alias: t.alias.clone(),
                js_ident: t.js_ident.clone(),
            })
            .collect()
    }

    /// Explicitly cancel all active upstream clients and terminate child processes.
    pub async fn shutdown(&self) {
        let empty = Arc::new(RegistrySnapshot::default());
        let prev = {
            let mut guard = self.snapshot.write().await;
            std::mem::replace(&mut *guard, empty)
        };
        if let Ok(old) = Arc::try_unwrap(prev) {
            shutdown_clients(old.clients).await;
        }
    }
}

/// Per-run invoker pinned to a single [`RegistrySnapshot`] so hot-reloads
/// mid-execution never race with or break in-flight tool calls.
pub struct SnapshotInvoker {
    snap: Arc<RegistrySnapshot>,
}

impl SnapshotInvoker {
    pub fn new(snap: Arc<RegistrySnapshot>) -> Self {
        Self { snap }
    }
}

#[async_trait]
impl ToolInvoker for SnapshotInvoker {
    fn risk_tier(&self, op: &str) -> RiskTier {
        if op == "mcp.find" {
            return RiskTier::ReadOnly;
        }
        self.snap
            .catalog
            .get_tool(op)
            .map(|t| t.risk)
            .unwrap_or(RiskTier::Mutating)
    }

    async fn call_tool(&self, op: &str, args: Value) -> Result<Value, String> {
        if op == "mcp.find" {
            let query = args
                .get("q")
                .or_else(|| args.get("query"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let limit = args
                .get("lim")
                .or_else(|| args.get("limit"))
                .and_then(Value::as_u64)
                .unwrap_or(5) as usize;
            let hits = find_tools(&self.snap.catalog, query, limit);
            let sigs: Vec<Value> = hits
                .into_iter()
                .map(|h| {
                    serde_json::json!({
                        "alias": h.tool.alias,
                        "js": h.tool.js_ident,
                        "sig": h.tool.signature,
                        "score": h.score,
                    })
                })
                .collect();
            return Ok(Value::Array(sigs));
        }

        let target = self
            .snap
            .catalog
            .aliases
            .resolve_alias(op)
            .ok_or_else(|| format!("unknown tool alias '{op}'"))?;

        let client = self
            .snap
            .clients
            .get(&target.server)
            .ok_or_else(|| format!("upstream server '{}' is not connected", target.server))?;

        // Reverse telegraphic compression / PTRS hoisting before calling upstream rmcp server.
        let expanded = self.snap.catalog.expand_args(op, &args);
        let arg_map: Option<Map<String, Value>> = match expanded {
            Value::Object(m) => Some(m),
            Value::Null => None,
            other => {
                return Err(self.snap.catalog.format_arg_error(
                    op,
                    &format!("expected JSON object arguments, got {other}"),
                ));
            }
        };

        let mut params = CallToolRequestParams::new(target.tool.clone());
        if let Some(m) = arg_map {
            params = params.with_arguments(m);
        }

        let result = client.call_tool(params).await.map_err(|e| {
            self.snap
                .catalog
                .format_arg_error(op, &format!("upstream call error: {e}"))
        })?;

        if result.is_error == Some(true) {
            let text = extract_result_text(&result);
            return Err(self.snap.catalog.format_arg_error(op, &text));
        }

        if let Some(structured) = result.structured_content {
            return Ok(structured);
        }

        let text = extract_result_text(&result);
        if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
            Ok(parsed)
        } else {
            Ok(Value::String(text))
        }
    }
}

async fn connect_one(
    _name: &str,
    cfg: &ServerConfig,
) -> anyhow::Result<(RunningService<RoleClient, ()>, Vec<RmcpTool>)> {
    let client = match cfg {
        ServerConfig::Stdio { command, args, env } => {
            let mut cmd = Command::new(command);
            cmd.args(args);
            cmd.envs(env);
            cmd.kill_on_drop(true);
            let transport = TokioChildProcess::new(cmd)?;
            ().serve(transport).await?
        }
        ServerConfig::Http { url, headers } => {
            let mut http_cfg = StreamableHttpClientTransportConfig::with_uri(url.as_str());
            if !headers.is_empty() {
                let mut header_map = std::collections::HashMap::new();
                for (k, v) in headers {
                    header_map.insert(k.parse()?, v.parse()?);
                }
                http_cfg = http_cfg.custom_headers(header_map);
            }
            let transport = StreamableHttpClientTransport::from_config(http_cfg);
            ().serve(transport).await?
        }
    };

    let tools = client.list_all_tools().await?;
    Ok((client, tools))
}

async fn shutdown_clients(clients: BTreeMap<String, RunningService<RoleClient, ()>>) {
    for (name, client) in clients {
        if let Err(err) = client.cancel().await {
            tracing::debug!(server = %name, %err, "error cancelling upstream client");
        }
    }
}

fn convert_tool(server: &str, t: RmcpTool) -> UpstreamTool {
    let annotations = t.annotations.as_ref().map(|ann| ToolAnnotations {
        read_only_hint: ann.read_only_hint,
        destructive_hint: ann.destructive_hint,
        idempotent_hint: ann.idempotent_hint,
        open_world_hint: ann.open_world_hint,
    });

    UpstreamTool {
        server: server.to_owned(),
        name: t.name.to_string(),
        description: t.description.map(|d| d.to_string()).unwrap_or_default(),
        input_schema: Value::Object((*t.input_schema).clone()),
        annotations,
    }
}

fn extract_result_text(result: &rmcp::model::CallToolResult) -> String {
    result
        .content
        .iter()
        .filter_map(|c| c.as_text().map(|t| t.text.as_str()))
        .collect::<Vec<_>>()
        .join("\n")
}
