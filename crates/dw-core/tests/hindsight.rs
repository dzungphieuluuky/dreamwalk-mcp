//! Adversarial & hindsight tests for Phase 1 (`dw-protocol`).

use dw_core::protocol::{McpV2Block, ParsedBlock, extract_blocks, extract_dep_ids};
use serde_json::json;

#[test]
fn nested_triple_backticks_inside_four_backtick_fence() {
    let md = concat!(
        "````mcp-v2\n",
        "{\n",
        "  \"kind\": \"exec\",\n",
        "  \"ops\": [\n",
        "    {\"op\": \"gh.iss+\", \"a\": {\"b\": \"Example:\\n```ts\\nconst x = 1;\\n```\"}}\n",
        "  ]\n",
        "}\n",
        "````\n",
    );

    let blocks = extract_blocks(md);
    assert_eq!(blocks.len(), 1);
    assert!(matches!(blocks[0], ParsedBlock::Complete(Ok(McpV2Block::Exec(_)))));
}

#[test]
fn smart_quotes_and_nbsp_surface_parse_err_never_silent_drop() {
    // Curly quotes and non-breaking space (\u{00A0})
    let md = "```mcp-v2\n{\u{00A0}“kind”: \"ptc\", \"code\": \"emit(1)\"}\n```\n";
    let blocks = extract_blocks(md);
    assert_eq!(blocks.len(), 1);
    match &blocks[0] {
        ParsedBlock::Complete(Err(err)) => {
            assert_eq!(err.line, 1);
            assert!(!err.message.is_empty());
        }
        other => panic!("expected Complete(Err), got {other:?}"),
    }
}

#[test]
fn char_by_char_streaming_transitions_cleanly_once() {
    let payload = "x".repeat(4096);
    let full = format!(
        "Here is the plan:\n```mcp-v2\n{{\"kind\":\"ptc\",\"timeout_ms\":8000,\"code\":\"emit('{payload}');\"}}\n```\nDone."
    );

    let mut saw_streaming = false;
    let mut complete_count = 0;

    // Step through character boundaries across the entire ~4.2 KB message.
    for (idx, _) in full.char_indices() {
        let prefix = &full[..idx];
        let blocks = extract_blocks(prefix);
        for b in &blocks {
            match b {
                ParsedBlock::Streaming { .. } => saw_streaming = true,
                ParsedBlock::Complete(res) => {
                    assert!(res.is_ok(), "unexpected parse error at byte {idx}: {res:?}");
                    complete_count += 1;
                }
            }
        }
    }

    let final_blocks = extract_blocks(&full);
    assert_eq!(final_blocks.len(), 1);
    assert!(matches!(final_blocks[0], ParsedBlock::Complete(Ok(McpV2Block::Ptc(_)))));
    assert!(saw_streaming);
    assert!(complete_count > 0);
}

#[test]
fn crlf_and_unicode_in_strings_parse_cleanly() {
    let md = "```mcp-v2\r\n{\"kind\":\"exec\",\"ops\":[{\"id\":\"u\",\"op\":\"notes.add\",\"a\":{\"text\":\"Hello 🚀 — café $prev.id\"}}]}\r\n```\r\n";
    let blocks = extract_blocks(md);
    assert_eq!(blocks.len(), 1);
    match &blocks[0] {
        ParsedBlock::Complete(Ok(McpV2Block::Exec(exec))) => {
            assert_eq!(exec.ops.len(), 1);
            let deps = extract_dep_ids(&exec.ops[0].a);
            assert_eq!(deps.into_iter().collect::<Vec<_>>(), vec!["prev"]);
        }
        other => panic!("expected Exec block, got {other:?}"),
    }
}

#[test]
fn second_order_pointer_strings_are_not_mutated_by_protocol_parser() {
    let md = "```mcp-v2\n{\"kind\":\"exec\",\"ops\":[{\"id\":\"s1\",\"op\":\"web.fetch\",\"a\":{\"url\":\"https://example.com\"}},{\"id\":\"s2\",\"op\":\"log\",\"a\":{\"msg\":\"$s1.body\"}}]}\n```\n";
    let blocks = extract_blocks(md);
    assert_eq!(blocks.len(), 1);
    match &blocks[0] {
        ParsedBlock::Complete(Ok(McpV2Block::Exec(exec))) => {
            assert_eq!(exec.ops[1].a, json!({"msg": "$s1.body"}));
        }
        other => panic!("expected Exec block, got {other:?}"),
    }
}
