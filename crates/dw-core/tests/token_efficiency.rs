//! Token-efficiency benchmark & regression suite using `tiktoken_rs::o200k_base()`.

use std::collections::BTreeSet;

use dw_core::handles::compact::unwrap_mcp_envelope;
use dw_core::handles::{DeltaCache, DeltaResult, HandleStore};
use serde_json::{Value, json};
use tiktoken_rs::o200k_base;

fn count_tokens(text: &str) -> usize {
    let bpe = o200k_base().unwrap();
    bpe.encode_with_special_tokens(text).len()
}

#[test]
fn token_efficiency_benchmark_and_regressions() {
    let handles = HandleStore::new();
    let keep = BTreeSet::new();
    let mut rows: Vec<(&str, usize, usize, f64)> = Vec::new();

    // 1. GitHub 25-issue raw MCP response (wrapped in content[], node_id, 10 *_url fields, nulls)
    let issues: Vec<Value> = (1..=25)
        .map(|i| {
            json!({
                "number": 100 + i,
                "state": if i % 5 == 0 { "closed" } else { "open" },
                "title": format!("Fix memory leak in worker #{i}"),
                "node_id": format!("MDU6SXNzdWU{i:06}"),
                "gravatar_id": "",
                "etag": format!("W/\"abc{i}\""),
                "html_url": format!("https://github.com/acme/core/issues/{}", 100 + i),
                "comments_url": format!("https://api.github.com/repos/acme/core/issues/{}/comments", 100 + i),
                "events_url": format!("https://api.github.com/repos/acme/core/issues/{}/events", 100 + i),
                "labels_url": format!("https://api.github.com/repos/acme/core/issues/{}/labels", 100 + i),
                "repository_url": "https://api.github.com/repos/acme/core",
                "timeline_url": format!("https://api.github.com/repos/acme/core/issues/{}/timeline", 100 + i),
                "user_url": "https://api.github.com/users/alice",
                "followers_url": "https://api.github.com/users/alice/followers",
                "following_url": "https://api.github.com/users/alice/following",
                "gists_url": "https://api.github.com/users/alice/gists",
                "subscriptions_url": "https://api.github.com/users/alice/subscriptions",
                "organizations_url": "https://api.github.com/users/alice/orgs",
                "milestone": null,
                "closed_by": null,
                "assignees": []
            })
        })
        .collect();
    let raw_gh = json!({
        "content": [{"type": "text", "text": serde_json::to_string(&issues).unwrap()}]
    });
    let raw_gh_str = serde_json::to_string(&raw_gh).unwrap();
    let unwrapped_gh = unwrap_mcp_envelope(raw_gh);
    let compact_gh = handles.compact_and_spill(&unwrapped_gh, &keep, 8_000);
    let raw_gh_tok = count_tokens(&raw_gh_str);
    let cmp_gh_tok = count_tokens(&compact_gh.text);
    let gh_savings = (1.0 - (cmp_gh_tok as f64 / raw_gh_tok as f64)) * 100.0;
    assert!(gh_savings >= 60.0, "expected >=60% GitHub savings, got {gh_savings:.1}%");
    rows.push(("GitHub 25 issues", raw_gh_tok, cmp_gh_tok, gh_savings));

    // 2. 40-file workspace path list sharing a deep directory prefix
    let paths: Vec<Value> = (1..=40)
        .map(|i| {
            Value::String(format!(
                "/home/developer/workspace/projects/dreamwalk-mcp/crates/dw-executor/src/module_{i:02}.rs"
            ))
        })
        .collect();
    let raw_paths = Value::Array(paths);
    let raw_paths_str = serde_json::to_string(&raw_paths).unwrap();
    let compact_paths = handles.compact_and_spill(&raw_paths, &keep, 8_000);
    assert!(compact_paths.text.starts_with("@base="));
    let raw_p_tok = count_tokens(&raw_paths_str);
    let cmp_p_tok = count_tokens(&compact_paths.text);
    let p_savings = (1.0 - (cmp_p_tok as f64 / raw_p_tok as f64)) * 100.0;
    assert!(p_savings >= 50.0, "expected >=50% path savings, got {p_savings:.1}%");
    rows.push(("40 workspace paths", raw_p_tok, cmp_p_tok, p_savings));

    // 3. 500-line Rust compiler/test log with repeated warnings & failure at line 490
    let mut log_lines = Vec::new();
    for i in 1..=500 {
        if i == 490 {
            log_lines.push("error[E0308]: mismatched types in src/dag.rs:490".to_owned());
        } else if i <= 400 {
            log_lines.push("\x1b[33mwarning: unused variable `tmp` in src/lib.rs\x1b[0m".to_owned());
        } else {
            log_lines.push(format!("   Compiling crate_{i} v0.1.0"));
        }
    }
    let raw_log = Value::String(log_lines.join("\n"));
    let raw_log_str = raw_log.as_str().unwrap();
    let compact_log = handles.compact_and_spill(&raw_log, &keep, 1_500);
    let log_handle = compact_log.handle.expect("expected log handle");
    assert!(compact_log.text.contains("error[E0308]: mismatched types in src/dag.rs:490"));
    assert_eq!(handles.get(&log_handle).unwrap(), raw_log);
    let raw_l_tok = count_tokens(raw_log_str);
    let cmp_l_tok = count_tokens(&compact_log.text);
    let l_savings = (1.0 - (cmp_l_tok as f64 / raw_l_tok as f64)) * 100.0;
    assert!(l_savings >= 70.0, "expected >=70% log savings, got {l_savings:.1}%");
    rows.push(("500-line build log", raw_l_tok, cmp_l_tok, l_savings));

    // 4. 2-turn re-read of a 250-line source file with a 3-line edit on turn 2
    let cache = DeltaCache::new();
    let mut file_v1: Vec<String> = (1..=250)
        .map(|i| format!("pub fn step_{i}(val: usize) -> usize {{ val + {i} }}"))
        .collect();
    let v1 = Value::String(file_v1.join("\n"));
    assert_eq!(
        cache.check_and_update("bench", "fs.read", &json!({"p": "src/lib.rs"}), &v1, true, None, &handles),
        DeltaResult::Full
    );
    file_v1[119] = "pub fn step_120(val: usize) -> usize { val.saturating_mul(2) }".to_owned();
    file_v1[120] = "pub fn step_121(val: usize) -> usize { val.saturating_add(121) }".to_owned();
    file_v1[121] = "pub fn step_122(val: usize) -> usize { val ^ 0x55 }".to_owned();
    let v2 = Value::String(file_v1.join("\n"));
    let diff_res = cache.check_and_update(
        "bench",
        "fs.read",
        &json!({"p": "src/lib.rs"}),
        &v2,
        true,
        None,
        &handles,
    );
    let diff_text = match diff_res {
        DeltaResult::UnifiedDiff {
            from_handle,
            to_handle,
            patch,
        } => format!("diff({from_handle} -> {to_handle}):\n{patch}"),
        other => panic!("expected UnifiedDiff, got {other:?}"),
    };
    let raw_f_tok = count_tokens(v2.as_str().unwrap());
    let cmp_f_tok = count_tokens(&diff_text);
    let f_savings = (1.0 - (cmp_f_tok as f64 / raw_f_tok as f64)) * 100.0;
    assert!(f_savings >= 85.0, "expected >=85% diff savings, got {f_savings:.1}%");
    rows.push(("250-line file diff", raw_f_tok, cmp_f_tok, f_savings));

    println!("\n| Fixture | raw_tokens | compact_tokens | savings_% |");
    println!("| --- | ---: | ---: | ---: |");
    for (name, r, c, pct) in rows {
        println!("| {name} | {r} | {c} | {pct:.1}% |");
    }
}
