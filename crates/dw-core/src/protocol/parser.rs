//! Fault-tolerant streaming parser for ```` ```mcp-v2 ```` markdown blocks
//! and `$<id>.<path>` dependency pointer extraction.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use super::block::McpV2Block;

/// Error returned when a complete `mcp-v2` block contains invalid JSON or schema.
#[derive(Debug, Clone, PartialEq, Eq, Error, Serialize, Deserialize)]
#[error("line {line}: {message}")]
pub struct ParseErr {
    /// 1-based line number where the `mcp-v2` fence opened.
    pub line: usize,
    /// Human-readable parse failure description.
    pub message: String,
    /// Raw block contents inside the fence.
    pub raw: String,
}

/// Result of scanning markdown for an `mcp-v2` fenced code block.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum ParsedBlock {
    /// Fence is currently open and waiting for its closing backticks.
    Streaming {
        /// Partial content accumulated so far.
        raw: String,
    },
    /// Fence has been closed; contains either a valid [`McpV2Block`] or a [`ParseErr`].
    Complete(Result<McpV2Block, ParseErr>),
}

/// Scan `markdown` line-by-line for ```` ```mcp-v2 ```` fenced blocks.
///
/// Inline backtick spans (e.g. `` ```mcp-v2 {...}``` `` on a single line) and
/// `mcp-v2` examples nested inside other fenced code blocks are ignored.
pub fn extract_blocks(markdown: &str) -> Vec<ParsedBlock> {
    let mut blocks = Vec::new();
    let mut active_mcp: Option<(usize, usize, String)> = None; // (fence_len, start_line, body)
    let mut other_fence: Option<usize> = None;

    for (idx, raw_line) in markdown.lines().enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();

        if let Some((fence_len, start_line, ref mut body)) = active_mcp {
            if is_closing_fence(trimmed, fence_len) {
                let raw = std::mem::take(body);
                active_mcp = None;
                let parsed = serde_json::from_str::<McpV2Block>(raw.trim()).map_err(|err| ParseErr {
                    line: start_line,
                    message: err.to_string(),
                    raw: raw.clone(),
                });
                blocks.push(ParsedBlock::Complete(parsed));
            } else {
                if !body.is_empty() {
                    body.push('\n');
                }
                body.push_str(line);
            }
            continue;
        }

        if let Some(fence_len) = other_fence {
            if is_closing_fence(trimmed, fence_len) {
                other_fence = None;
            }
            continue;
        }

        if let Some((fence_len, info)) = parse_opening_fence(trimmed) {
            if info == "mcp-v2" {
                active_mcp = Some((fence_len, line_no, String::new()));
            } else if !info.contains('`') {
                other_fence = Some(fence_len);
            }
        }
    }

    if let Some((_, _, raw)) = active_mcp {
        blocks.push(ParsedBlock::Streaming { raw });
    }

    blocks
}

/// Recursively scan `args` for `$<id>.<path>` dependency tokens and return
/// the unique set of referenced operation IDs.
pub fn extract_dep_ids(args: &Value) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    collect_dep_ids(args, &mut ids);
    ids
}

fn collect_dep_ids(val: &Value, ids: &mut BTreeSet<String>) {
    match val {
        Value::String(s) => scan_string_deps(s, ids),
        Value::Array(items) => {
            for item in items {
                collect_dep_ids(item, ids);
            }
        }
        Value::Object(map) => {
            for v in map.values() {
                collect_dep_ids(v, ids);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

fn scan_string_deps(s: &str, ids: &mut BTreeSet<String>) {
    let bytes = s.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] != b'$' {
            i += 1;
            continue;
        }

        let id_start = i + 1;
        if id_start >= bytes.len() || !is_id_start(bytes[id_start]) {
            i += 1;
            continue;
        }

        let mut j = id_start + 1;
        while j < bytes.len() && is_id_continue(bytes[j]) {
            j += 1;
        }

        // Must be followed by '.' and at least one path character.
        if j + 1 < bytes.len() && bytes[j] == b'.' && is_path_char(bytes[j + 1]) {
            ids.insert(s[id_start..j].to_owned());
            i = j + 2;
        } else {
            i = j;
        }
    }
}

pub fn is_id_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

pub fn is_id_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

pub fn is_path_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

pub fn is_valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty() && is_id_start(bytes[0]) && bytes[1..].iter().all(|&b| is_id_continue(b))
}

pub fn is_simple_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('.')
        && !path.ends_with('.')
        && path.bytes().all(|b| is_path_char(b) || b == b'.')
}

pub fn scan_path_end(bytes: &[u8], start: usize) -> usize {
    let mut end = start;
    while end < bytes.len() && (is_path_char(bytes[end]) || bytes[end] == b'.') {
        if bytes[end] == b'.' && (end + 1 >= bytes.len() || !is_path_char(bytes[end + 1])) {
            break;
        }
        end += 1;
    }
    end
}

fn parse_opening_fence(trimmed: &str) -> Option<(usize, &str)> {
    let fence_len = trimmed.bytes().take_while(|&b| b == b'`').count();
    if fence_len < 3 {
        return None;
    }
    let info = trimmed[fence_len..].trim();
    Some((fence_len, info))
}

fn is_closing_fence(trimmed: &str, min_len: usize) -> bool {
    let fence_len = trimmed.bytes().take_while(|&b| b == b'`').count();
    fence_len >= min_len && trimmed[fence_len..].trim().is_empty()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use super::super::block::ExecMode;

    #[test]
    fn parses_streaming_incomplete_block() {
        let md = "Working on it:\n```mcp-v2\n{\"kind\":\"exec\",\"ops\":[{\"op\":\"gd.get\"";
        let blocks = extract_blocks(md);
        assert_eq!(blocks.len(), 1);
        match &blocks[0] {
            ParsedBlock::Streaming { raw } => {
                assert!(raw.contains("\"gd.get\""));
            }
            other => panic!("expected Streaming, got {other:?}"),
        }
    }

    #[test]
    fn parses_multiple_blocks_and_trailing_stream() {
        let md = concat!(
            "First:\n",
            "```mcp-v2\n",
            r#"{"kind":"exec","mode":"dag","fail_fast":true,"ctx":{"r":"acme/core"},"ops":[{"id":"d","op":"gd.get","a":{"id":"doc_991"},"pick":["title"]},{"id":"i","op":"gh.iss+","a":{"R":"@c.r","t":"Sync: $d.title","b":"$d.body"},"pick":["num","url"]}]}"#,
            "\n```\n",
            "Second:\n",
            "```mcp-v2\n",
            r#"{"kind":"ptc","timeout_ms":8000,"code":"emit(1);"}"#,
            "\n```\n",
            "Third (still streaming):\n",
            "```mcp-v2\n",
            "{\"kind\":\"ptc\"",
        );

        let blocks = extract_blocks(md);
        assert_eq!(blocks.len(), 3);

        match &blocks[0] {
            ParsedBlock::Complete(Ok(McpV2Block::Exec(exec))) => {
                assert_eq!(exec.mode, ExecMode::Dag);
                assert!(exec.fail_fast);
                assert_eq!(exec.ctx.get("r"), Some(&json!("acme/core")));
                assert_eq!(exec.ops.len(), 2);
                assert_eq!(exec.ops[0].id.as_deref(), Some("d"));
            }
            other => panic!("expected Exec block, got {other:?}"),
        }

        match &blocks[1] {
            ParsedBlock::Complete(Ok(McpV2Block::Ptc(ptc))) => {
                assert_eq!(ptc.timeout_ms, 8000);
                assert_eq!(ptc.code, "emit(1);");
            }
            other => panic!("expected Ptc block, got {other:?}"),
        }

        assert!(matches!(blocks[2], ParsedBlock::Streaming { .. }));
    }

    #[test]
    fn reports_malformed_json_with_line_number() {
        let md = "Intro\n```mcp-v2\n{not valid json}\n```\n";
        let blocks = extract_blocks(md);
        assert_eq!(blocks.len(), 1);
        match &blocks[0] {
            ParsedBlock::Complete(Err(err)) => {
                assert_eq!(err.line, 2);
                assert_eq!(err.raw, "{not valid json}");
                assert!(!err.message.is_empty());
            }
            other => panic!("expected ParseErr, got {other:?}"),
        }
    }

    #[test]
    fn ignores_inline_backticks_other_fences_and_result_blocks() {
        let md = concat!(
            "Inline example: ```mcp-v2 {\"kind\":\"ptc\",\"code\":\"x\"}``` should be ignored.\n",
            "```markdown\n",
            "```mcp-v2\n",
            "{\"kind\":\"ptc\",\"code\":\"nested\"}\n",
            "```\n",
            "```\n",
            "```mcp-v2-result\n",
            "{\"ok\":true}\n",
            "```\n",
            "```mcp-v2\n",
            "{\"kind\":\"ptc\",\"code\":\"real\"}\n",
            "```\n",
        );

        let blocks = extract_blocks(md);
        assert_eq!(blocks.len(), 1);
        match &blocks[0] {
            ParsedBlock::Complete(Ok(McpV2Block::Ptc(ptc))) => {
                assert_eq!(ptc.code, "real");
            }
            other => panic!("expected single real Ptc block, got {other:?}"),
        }
    }

    #[test]
    fn extracts_dep_ids_from_nested_values() {
        let args = json!({
            "title": "Sync: $d.title",
            "nested": {
                "items": [
                    "$step_1.items[0]",
                    {"url": "https://example.com/$s-2.id/edit"},
                    "Price is $10.50 and bare $foo is not a pointer",
                    42,
                    true,
                    null
                ]
            },
            "dup": "$d.body and $d.author"
        });

        let deps = extract_dep_ids(&args);
        let expected: BTreeSet<String> = ["d", "s-2", "step_1"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(deps, expected);
    }
}
