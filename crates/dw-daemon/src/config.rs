//! Standard `mcp_config.json` parsing and parent-directory `notify` hot-reload watcher.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc as std_mpsc;
use std::time::Duration;

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};

/// Top-level `mcp_config.json` document.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpConfig {
    #[serde(default, rename = "mcpServers")]
    pub mcp_servers: BTreeMap<String, ServerConfig>,
}

/// Upstream MCP server transport configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ServerConfig {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, String>,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, String>,
    },
}

/// Parse an `mcp_config.json` string.
pub fn parse_mcp_config(raw: &str) -> anyhow::Result<McpConfig> {
    Ok(serde_json::from_str(raw)?)
}

/// Read and parse `mcp_config.json` from disk.
pub fn load_mcp_config(path: &Path) -> anyhow::Result<McpConfig> {
    let raw = std::fs::read_to_string(path)?;
    parse_mcp_config(&raw)
}

/// Watch the **parent directory** of `config_path` so atomic editor saves
/// (`tmp` + `rename`) continue firing events, debounced by 200 ms.
pub fn spawn_config_watcher<F>(
    config_path: PathBuf,
    on_reload: F,
) -> anyhow::Result<RecommendedWatcher>
where
    F: Fn(McpConfig) + Send + Sync + 'static,
{
    let parent = config_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let target_name = config_path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();

    let (tx, rx) = std_mpsc::channel::<()>();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(event) = res {
            let relevant = matches!(
                event.kind,
                EventKind::Create(_) | EventKind::Modify(_) | EventKind::Any
            ) && event
                .paths
                .iter()
                .any(|p| p.file_name() == Some(target_name.as_os_str()));
            if relevant {
                let _ = tx.send(());
            }
        }
    })?;

    watcher.watch(&parent, RecursiveMode::NonRecursive)?;

    std::thread::Builder::new()
        .name("dw-config-watch".to_owned())
        .spawn(move || {
            while rx.recv().is_ok() {
                // Debounce bursts (e.g., write + chmod + rename)
                std::thread::sleep(Duration::from_millis(200));
                while rx.try_recv().is_ok() {}
                match load_mcp_config(&config_path) {
                    Ok(cfg) => on_reload(cfg),
                    Err(err) => {
                        tracing::warn!(%err, "ignoring invalid mcp_config.json reload");
                    }
                }
            }
        })?;

    Ok(watcher)
}
