//! `dreamwalk-daemon` CLI entrypoint.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use dw_daemon::{
    AppState, UpstreamRegistry, load_mcp_config, native_msg, serve, spawn_config_watcher,
};
use tracing::Level;

const DEFAULT_CONFIG: &str = "~/.config/dreamwalk/mcp_config.json";
const DEFAULT_PORT: u16 = 3006;

#[derive(Debug, PartialEq, Eq)]
struct Cli {
    config: PathBuf,
    port: u16,
    native_messaging: bool,
    auth_token: Option<String>,
}

enum ParseOutcome {
    Run(Cli),
    Exit(ExitCode),
}

fn parse_args<I>(args: I) -> Result<ParseOutcome, String>
where
    I: IntoIterator<Item = String>,
{
    let mut cli = Cli {
        config: PathBuf::from(DEFAULT_CONFIG),
        port: DEFAULT_PORT,
        native_messaging: false,
        auth_token: None,
    };
    let mut it = args.into_iter();
    let _bin = it.next();

    while let Some(arg) = it.next() {
        if let Some(val) = arg.strip_prefix("--config=") {
            cli.config = PathBuf::from(val);
            continue;
        }
        if let Some(val) = arg.strip_prefix("--port=") {
            cli.port = val
                .parse::<u16>()
                .map_err(|e| format!("invalid --port '{val}': {e}"))?;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--auth-token=") {
            cli.auth_token = Some(val.to_owned());
            continue;
        }
        if let Some(val) = arg
            .strip_prefix("--outputTransport=")
            .or_else(|| arg.strip_prefix("--output-transport="))
        {
            handle_output_transport(val);
            continue;
        }

        match arg.as_str() {
            "-h" | "--help" => {
                println!(
                    "dreamwalk-daemon {}\nDreamwalk MCP v2 Gateway\n\nUSAGE:\n  dreamwalk-daemon [OPTIONS]\n\nOPTIONS:\n  -c, --config <PATH>       Path to mcp_config.json [default: {DEFAULT_CONFIG}]\n  -p, --port <PORT>         Localhost port for HTTP/WebSocket server [default: {DEFAULT_PORT}]\n      --native-messaging    Run Chrome Native Messaging stdio framing\n      --auth-token <TOKEN>  Optional bearer token required on HTTP/WS requests\n  -h, --help                Print help\n  -V, --version             Print version",
                    env!("CARGO_PKG_VERSION")
                );
                return Ok(ParseOutcome::Exit(ExitCode::SUCCESS));
            }
            "-V" | "--version" => {
                println!("dreamwalk-daemon {}", env!("CARGO_PKG_VERSION"));
                return Ok(ParseOutcome::Exit(ExitCode::SUCCESS));
            }
            "--native-messaging" => cli.native_messaging = true,
            "-c" | "--config" => {
                let val = it.next().ok_or("--config requires a path")?;
                cli.config = PathBuf::from(val);
            }
            "-p" | "--port" => {
                let val = it.next().ok_or("--port requires a port number")?;
                cli.port = val
                    .parse::<u16>()
                    .map_err(|e| format!("invalid --port '{val}': {e}"))?;
            }
            "--auth-token" => {
                let val = it.next().ok_or("--auth-token requires a value")?;
                cli.auth_token = Some(val);
            }
            "--outputTransport" | "--output-transport" => {
                let val = it.next().ok_or("--outputTransport requires a value")?;
                handle_output_transport(&val);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok(ParseOutcome::Run(cli))
}

fn handle_output_transport(val: &str) {
    if !val.eq_ignore_ascii_case("ws") && !val.eq_ignore_ascii_case("websocket") {
        eprintln!(
            "warning: --outputTransport '{val}' ignored; Dreamwalk v2 serves WebSocket on 127.0.0.1:<port>/ws (or use --native-messaging for stdio)"
        );
    }
}

fn parse_log_level() -> Level {
    let raw = std::env::var("RUST_LOG").unwrap_or_default();
    let lower = raw.to_ascii_lowercase();
    if lower.contains("trace") {
        Level::TRACE
    } else if lower.contains("debug") {
        Level::DEBUG
    } else if lower.contains("warn") {
        Level::WARN
    } else if lower.contains("error") {
        Level::ERROR
    } else {
        Level::INFO
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<ExitCode> {
    // Route all tracing exclusively to stderr so stdout stays 100% pure in Native Messaging mode.
    tracing_subscriber::fmt()
        .with_max_level(parse_log_level())
        .with_writer(std::io::stderr)
        .init();

    let cli = match parse_args(std::env::args()) {
        Ok(ParseOutcome::Run(cli)) => cli,
        Ok(ParseOutcome::Exit(code)) => return Ok(code),
        Err(err) => {
            eprintln!("error: {err}\nRun with --help for usage.");
            return Ok(ExitCode::from(2));
        }
    };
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
    Ok(ExitCode::SUCCESS)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_parses_defaults_flags_and_rejects_invalid() {
        let ParseOutcome::Run(def) = parse_args(["dreamwalk-daemon".into()]).unwrap() else {
            panic!("expected Run");
        };
        assert_eq!(def.port, 3006);
        assert!(!def.native_messaging);
        assert_eq!(def.auth_token, None);

        let ParseOutcome::Run(custom) = parse_args([
            "dreamwalk-daemon".into(),
            "--config".into(),
            "/tmp/c.json".into(),
            "--port".into(),
            "4010".into(),
            "--native-messaging".into(),
            "--auth-token".into(),
            "secret".into(),
        ])
        .unwrap() else {
            panic!("expected Run");
        };
        assert_eq!(custom.config, PathBuf::from("/tmp/c.json"));
        assert_eq!(custom.port, 4010);
        assert!(custom.native_messaging);
        assert_eq!(custom.auth_token.as_deref(), Some("secret"));

        assert!(parse_args(["dreamwalk-daemon".into(), "--bogus".into()]).is_err());
        assert!(parse_args(["dreamwalk-daemon".into(), "--port".into(), "nope".into()]).is_err());

        // Short flags, `=`-delimited forms, legacy --outputTransport, and -V
        let ParseOutcome::Run(short) = parse_args([
            "dreamwalk-daemon".into(),
            "-c".into(),
            "./config.json".into(),
            "-p".into(),
            "4011".into(),
            "--outputTransport".into(),
            "ws".into(),
        ])
        .unwrap() else {
            panic!("expected Run");
        };
        assert_eq!(short.config, PathBuf::from("./config.json"));
        assert_eq!(short.port, 4011);

        let ParseOutcome::Run(eq) = parse_args([
            "dreamwalk-daemon".into(),
            "--config=./config.json".into(),
            "--port=4000".into(),
            "--auth-token=tok".into(),
            "--output-transport=websocket".into(),
        ])
        .unwrap() else {
            panic!("expected Run");
        };
        assert_eq!(eq.config, PathBuf::from("./config.json"));
        assert_eq!(eq.port, 4000);
        assert_eq!(eq.auth_token.as_deref(), Some("tok"));

        assert!(matches!(
            parse_args(["dreamwalk-daemon".into(), "-V".into()]).unwrap(),
            ParseOutcome::Exit(code) if code == ExitCode::SUCCESS
        ));
    }
}
