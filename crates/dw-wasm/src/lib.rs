//! WebAssembly (`wasm-bindgen`) bridge exposing `dw-protocol` to the browser extension.

use dw_protocol::{ServerMsg, extract_blocks};
use serde::Serialize;
use wasm_bindgen::prelude::*;

/// Parse `mcp-v2` fenced code blocks from assistant message markdown/text.
/// Returns a JSON-compatible JS array of `ParsedBlock` values.
#[wasm_bindgen]
pub fn parse_markdown_blocks(md: &str) -> Result<JsValue, JsValue> {
    let blocks = extract_blocks(md);
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    blocks
        .serialize(&serializer)
        .map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Format a `ServerMsg::RunComplete` JSON payload into a compact `mcp-v2-result`
/// fenced snippet suitable for pasting back into the chat input.
#[wasm_bindgen]
pub fn build_result_paste(run_complete_json: &str) -> String {
    let parsed: Result<ServerMsg, _> = serde_json::from_str(run_complete_json);
    match parsed {
        Ok(ServerMsg::RunComplete {
            run_id,
            compact_result,
            handles,
            elapsed_ms,
        }) => {
            let payload = serde_json::json!({
                "run_id": run_id,
                "elapsed_ms": elapsed_ms,
                "handles": handles,
                "result": serde_json::from_str::<serde_json::Value>(&compact_result)
                    .unwrap_or(serde_json::Value::String(compact_result)),
            });
            format!("```mcp-v2-result\n{payload}\n```")
        }
        _ => format!("```mcp-v2-result\n{run_complete_json}\n```"),
    }
}

/// Fast heuristic token counter (~4 bytes/token) for the sidebar savings badge.
#[wasm_bindgen]
pub fn estimate_tokens(text: &str) -> u32 {
    u32::try_from(text.len().div_ceil(4)).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_run_complete_result_paste() {
        let input = r#"{"type":"run_complete","run_id":"r1","compact_result":"{\"sum\":42}","handles":["@h:9f3a1c"],"elapsed_ms":12}"#;
        let out = build_result_paste(input);
        assert!(out.starts_with("```mcp-v2-result\n"));
        assert!(out.ends_with("\n```"));
        assert!(out.contains("\"sum\":42"));
        assert!(out.contains("@h:9f3a1c"));
    }

    #[test]
    fn estimates_tokens_consistently() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("abcde"), 2);
    }
}
