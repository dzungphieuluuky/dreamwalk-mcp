//! Dreamwalk MCP Gateway daemon library (`rmcp 3.10` + `axum 0.8` + Native Messaging).

pub mod config;
pub mod native_msg;
pub mod server;
pub mod upstream;

pub use config::{McpConfig, ServerConfig, load_mcp_config, parse_mcp_config, spawn_config_watcher};
pub use server::{AppState, build_router, serve};
pub use upstream::{RegistrySnapshot, SnapshotInvoker, UpstreamRegistry, UpstreamStatus};
