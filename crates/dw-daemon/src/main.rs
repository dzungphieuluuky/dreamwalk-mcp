//! `dreamwalk-daemon` CLI entrypoint.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use clap::Parser;
use dw_daemon::{
    AppState, UpstreamRegistry, load_mcp_config, native_msg, serve, spawn_config_watcher,
};
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(name = "dreamwalk-daemon", version, about = "Dreamwalk MCP v2 Gateway")]
struct Cli {
    /// Path to `mcp_config.json`.
    #[arg(long, default_value = "~/.config/dreamwalk/mcp_config.json")]
    config: PathBuf,

    /// Localhost port for HTTP/WebSocket server.
    #[arg(long, default_value_t = 3006)]
    port: u16,

    /// Run Chrome Native Messaging stdio framing instead of HTTP/WebSocket server.
    #[arg(long)]
    native_messaging: bool,

    /// Optional bearer token required on HTTP/WebSocket requests.
    #[arg(long)]
    auth_token: Option<String>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Route all tracing exclusively to stderr so stdout stays 100% pure in Native Messaging mode.
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();
    let config_path = expand_tilde(&cli.config);
    let registry = Arc::new(UpstreamRegistry::new());

    if config_path.exists() {
        let cfg = load_mcp_config(&config_path)?;
        registry.reload(&cfg).await;
    } else {
        tracing::warn!(path = %config_path.display(), "config file not found; starting with empty catalog");
    }

    let _watcher = if config_path.parent().is_some_and(|p| p.exists()) {
        let reg = Arc::clone(&registry);
        let rt = tokio::runtime::Handle::current();
        Some(spawn_config_watcher(config_path.clone(), move |cfg| {
            let reg = Arc::clone(&reg);
            rt.spawn(async move {
                reg.reload(&cfg).await;
            });
        })?)
    } else {
        None
    };

    let mut state = AppState::new(Arc::clone(&registry));
    state.auth_token = cli.auth_token;

    if cli.native_messaging {
        native_msg::run_stdio(state).await?;
    } else {
        tokio::select! {
            res = serve(cli.port, state) => res?,
            _ = tokio::signal::ctrl_c() => {
                tracing::info!("received SIGINT, shutting down upstream clients");
            }
        }
    }

    registry.shutdown().await;
    Ok(())
}

fn expand_tilde(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix("~/")
        && let Ok(home) = std::env::var("HOME")
    {
        return PathBuf::from(home).join(rest);
    }
    path.to_path_buf()
}
