#![allow(dead_code)]

use std::collections::BTreeMap;

use dw_daemon::config::ServerConfig;

pub fn mock_server_config() -> ServerConfig {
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
