//! WebAssembly (`wasm-bindgen`) bridge exposing `dw-protocol` to the browser extension.

use dw_core::protocol::{McpV2Block, ParseErr, extract_blocks};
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

/// Parse a raw `mcp-v2` JSON block directly without wrapping in synthetic markdown fences.
/// Returns `{ Ok: McpV2Block } | { Err: ParseErr }`.
#[wasm_bindgen]
pub fn parse_raw_block(raw_json: &str) -> Result<JsValue, JsValue> {
    let parsed: Result<McpV2Block, ParseErr> =
        serde_json::from_str::<McpV2Block>(raw_json.trim()).map_err(|err| ParseErr {
            line: 1,
            message: err.to_string(),
            raw: raw_json.to_owned(),
        });
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    parsed
        .serialize(&serializer)
        .map_err(|e| JsValue::from_str(&e.to_string()))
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
    fn estimates_tokens_consistently() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("abcde"), 2);
    }

    #[test]
    fn parses_raw_block_directly() {
        let valid = r#"{"kind":"ptc","code":"return 1;"}"#;
        let parsed: Result<McpV2Block, ParseErr> =
            serde_json::from_str(valid).map_err(|e| ParseErr {
                line: 1,
                message: e.to_string(),
                raw: valid.to_owned(),
            });
        assert!(parsed.is_ok());
    }
}
