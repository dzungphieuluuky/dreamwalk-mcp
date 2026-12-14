//! Pure, deterministic MCP envelope unwrapping, noise scrubbing, prefix hoisting,
//! log folding, and TOON/JSON adaptive encoding.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde_json::{Map, Value};

const DROP_EXACT_KEYS: &[&str] = &["node_id", "gravatar_id", "etag", "_links"];
const KEEP_URL_KEYS: &[&str] = &["url", "html_url", "avatar_url"];

/// Unwrap standard MCP `{"content":[{"type":"text","text":"..."}]}` envelopes.
///
/// If a single text item parses cleanly as JSON, returns the parsed [`Value`].
/// Non-envelope values are returned untouched.
pub fn unwrap_mcp_envelope(val: Value) -> Value {
    let Value::Object(ref map) = val else {
        return val;
    };
    let Some(Value::Array(content)) = map.get("content") else {
        return val;
    };
    if content.is_empty() {
        return val;
    }

    let mut texts: Vec<&str> = Vec::with_capacity(content.len());
    for item in content {
        let Some(obj) = item.as_object() else {
            return val;
        };
        if obj.get("type").and_then(Value::as_str) != Some("text") {
            return val;
        }
        let Some(t) = obj.get("text").and_then(Value::as_str) else {
            return val;
        };
        texts.push(t);
    }

    if texts.len() == 1 {
        let raw = texts[0];
        if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
            return parsed;
        }
        return Value::String(raw.to_owned());
    }

    Value::String(texts.join("\n"))
}

/// Scrub low-signal metadata keys and empty values while **always** preserving
/// every key explicitly listed in `keep` (e.g. `op.pick` fields).
pub fn scrub_noise(val: Value, keep: &BTreeSet<String>) -> Value {
    match val {
        Value::Array(items) => {
            Value::Array(items.into_iter().map(|v| scrub_noise(v, keep)).collect())
        }
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                let is_kept = keep.contains(&k);
                if !is_kept && is_noise_key(&k) {
                    continue;
                }
                let cleaned = scrub_noise(v, keep);
                if !is_kept && is_empty_value(&cleaned) {
                    continue;
                }
                out.insert(k, cleaned);
            }
            Value::Object(out)
        }
        other => other,
    }
}

fn is_noise_key(key: &str) -> bool {
    if DROP_EXACT_KEYS.contains(&key) || key.ends_with("_href") {
        return true;
    }
    key.ends_with("_url") && !KEEP_URL_KEYS.contains(&key)
}

fn is_empty_value(val: &Value) -> bool {
    match val {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(m) => m.is_empty(),
        Value::Bool(_) | Value::Number(_) => false,
    }
}

/// Hoist a common `/`-delimited prefix (`>= 16` chars) across `>= 3` strings.
pub fn hoist_common_prefix(items: &[String]) -> Option<(String, Vec<String>)> {
    if items.len() < 3 {
        return None;
    }
    let first = &items[0];
    let mut prefix_len = first.len();
    for item in &items[1..] {
        let common = first
            .char_indices()
            .zip(item.chars())
            .take_while(|((_, a), b)| a == b)
            .last()
            .map(|((idx, ch), _)| idx + ch.len_utf8())
            .unwrap_or(0);
        prefix_len = prefix_len.min(common);
        if prefix_len == 0 {
            return None;
        }
    }

    let candidate = &first[..prefix_len];
    let slash_pos = candidate.rfind('/')?;
    let prefix = &candidate[..=slash_pos];
    if prefix.len() < 16 {
        return None;
    }

    let relative = items
        .iter()
        .map(|s| s[prefix.len()..].to_owned())
        .collect();
    Some((prefix.to_owned(), relative))
}

/// Strip ANSI CSI escapes, fold consecutive identical trimmed lines (`[xN]`),
/// and if over `max_bytes`, retain head 15%, deduped diagnostic lines (40% cap),
/// and tail 35%.
pub fn compact_text_log(raw: &str, max_bytes: usize) -> (String, bool) {
    let stripped = strip_ansi_csi(raw);
    let mut folded: Vec<String> = Vec::new();
    let mut prev_trimmed: Option<String> = None;
    let mut repeat_count: usize = 0;

    let flush_repeat = |folded: &mut Vec<String>, prev: Option<String>, count: usize| {
        if let Some(line) = prev {
            if count > 1 {
                folded.push(format!("{line} [x{count}]"));
            } else {
                folded.push(line);
            }
        }
    };

    for line in stripped.lines() {
        let trimmed = line.trim_end().to_owned();
        if prev_trimmed.as_deref() == Some(trimmed.as_str()) {
            repeat_count += 1;
        } else {
            flush_repeat(&mut folded, prev_trimmed.take(), repeat_count);
            prev_trimmed = Some(trimmed);
            repeat_count = 1;
        }
    }
    flush_repeat(&mut folded, prev_trimmed, repeat_count);

    let joined = folded.join("\n");
    if joined.len() <= max_bytes {
        return (joined, false);
    }

    let n = folded.len();
    if n <= 4 {
        let mut cut = max_bytes.min(joined.len());
        while cut > 0 && !joined.is_char_boundary(cut) {
            cut -= 1;
        }
        return (joined[..cut].to_owned(), true);
    }

    let head_count = ((n as f64) * 0.15).ceil() as usize;
    let tail_count = ((n as f64) * 0.35).ceil() as usize;
    let head_end = head_count.max(1).min(n);
    let tail_start = n.saturating_sub(tail_count.max(1)).max(head_end);

    let diag_budget = (max_bytes * 40) / 100;
    let mut diag_bytes = 0usize;
    let mut seen_diag = HashSet::new();
    let mut diag_lines: Vec<String> = Vec::new();

    for line in &folded[head_end..tail_start] {
        if is_diagnostic_line(line) && seen_diag.insert(line.clone()) {
            let add = line.len() + 1;
            if diag_bytes + add <= diag_budget {
                diag_bytes += add;
                diag_lines.push(line.clone());
            }
        }
    }

    let omitted = tail_start
        .saturating_sub(head_end)
        .saturating_sub(diag_lines.len());

    let mut out = Vec::new();
    out.extend_from_slice(&folded[..head_end]);
    if omitted > 0 {
        out.push(format!("... [omitted {omitted} lines] ..."));
    }
    out.extend(diag_lines);
    if omitted > 0 && !folded[tail_start..].is_empty() && out.last().is_some_and(|l| !l.starts_with("... [omitted")) {
        // Keep a single omission marker before tail if diagnostics were emitted.
        if out.iter().any(|l| l.starts_with("... [omitted")) && tail_start > head_end {
            // Already has omission marker.
        }
    }
    out.extend_from_slice(&folded[tail_start..]);

    let mut result = out.join("\n");
    if result.len() > max_bytes {
        let mut cut = max_bytes;
        while cut > 0 && !result.is_char_boundary(cut) {
            cut -= 1;
        }
        result.truncate(cut);
    }
    (result, true)
}

/// Borrowed, zero-clone scrub + adaptive encoder (`TOON`, `@base=`, folded log, or minified JSON).
pub fn encode_scrubbed(val: &Value, keep: &BTreeSet<String>) -> String {
    match val {
        Value::String(s) => compact_text_log(s, usize::MAX).0,
        Value::Array(items) => {
            if items.len() >= 3 && items.iter().all(Value::is_string) {
                let strs: Vec<String> = items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                if let Some((prefix, rel)) = hoist_common_prefix(&strs) {
                    let mut out = format!("@base={prefix}\n[{}]:", rel.len());
                    for r in rel {
                        out.push_str("\n  ");
                        out.push_str(&r);
                    }
                    return out;
                }
            }
            if let Some(toon) = encode_toon_array_scrubbed(items, keep) {
                return toon;
            }
            let mut out = String::new();
            write_scrubbed_json(val, keep, &mut out);
            out
        }
        Value::Object(map) => {
            if let Some(toon) = encode_toon_keyed_map_scrubbed(map, keep) {
                return toon;
            }
            let mut out = String::new();
            write_scrubbed_json(val, keep, &mut out);
            out
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".to_owned()),
    }
}

fn should_keep_entry(key: &str, val: &Value, keep: &BTreeSet<String>) -> bool {
    if keep.contains(key) {
        return true;
    }
    if is_noise_key(key) {
        return false;
    }
    !is_scrubbed_empty(val, keep)
}

fn is_scrubbed_empty(val: &Value, keep: &BTreeSet<String>) -> bool {
    match val {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(m) => m.iter().all(|(k, v)| !should_keep_entry(k, v, keep)),
        Value::Bool(_) | Value::Number(_) => false,
    }
}

fn write_scrubbed_json(val: &Value, keep: &BTreeSet<String>, out: &mut String) {
    match val {
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_scrubbed_json(item, keep, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut first = true;
            for (k, v) in map {
                if !should_keep_entry(k, v, keep) {
                    continue;
                }
                if !first {
                    out.push(',');
                }
                first = false;
                out.push_str(&serde_json::to_string(k).unwrap_or_default());
                out.push(':');
                write_scrubbed_json(v, keep, out);
            }
            out.push('}');
        }
        other => {
            out.push_str(&serde_json::to_string(other).unwrap_or_else(|_| "null".to_owned()));
        }
    }
}

fn encode_toon_array_scrubbed(items: &[Value], keep: &BTreeSet<String>) -> Option<String> {
    if items.len() < 2 {
        return None;
    }
    let cols = collect_uniform_columns_scrubbed(items.iter().map(|v| v.as_object()), keep)?;
    let mut out = format!("[{}]{{{}}}:", items.len(), cols.join(","));
    for item in items {
        let obj = item.as_object()?;
        out.push_str("\n  ");
        let row: Vec<String> = cols
            .iter()
            .map(|c| {
                let val = obj
                    .get(c)
                    .filter(|v| should_keep_entry(c, v, keep));
                format_toon_cell(val)
            })
            .collect();
        out.push_str(&row.join(","));
    }
    Some(out)
}

fn encode_toon_keyed_map_scrubbed(
    map: &Map<String, Value>,
    keep: &BTreeSet<String>,
) -> Option<String> {
    if map.len() < 2 {
        return None;
    }
    let cols = collect_uniform_columns_scrubbed(map.values().map(|v| v.as_object()), keep)?;
    let mut out = format!("[{}:]{{{}}}:", map.len(), cols.join(","));
    for (k, v) in map {
        let obj = v.as_object()?;
        out.push_str("\n  ");
        out.push_str(k);
        out.push_str(": ");
        let row: Vec<String> = cols
            .iter()
            .map(|c| {
                let val = obj
                    .get(c)
                    .filter(|val| should_keep_entry(c, val, keep));
                format_toon_cell(val)
            })
            .collect();
        out.push_str(&row.join(","));
    }
    Some(out)
}

fn collect_uniform_columns_scrubbed<'a>(
    objs: impl Iterator<Item = Option<&'a Map<String, Value>>>,
    keep: &BTreeSet<String>,
) -> Option<Vec<String>> {
    let mut rows: Vec<&'a Map<String, Value>> = Vec::new();
    let mut key_counts: BTreeMap<String, usize> = BTreeMap::new();

    for maybe_obj in objs {
        let obj = maybe_obj?;
        for (k, v) in obj {
            if !should_keep_entry(k, v, keep) {
                continue;
            }
            if v.is_object() || v.is_array() {
                return None;
            }
            *key_counts.entry(k.clone()).or_insert(0) += 1;
        }
        rows.push(obj);
    }

    if rows.len() < 2 || key_counts.is_empty() {
        return None;
    }

    let total_cells = rows.len() * key_counts.len();
    let present_cells: usize = key_counts.values().sum();
    if present_cells * 100 < total_cells * 75 {
        return None;
    }

    Some(key_counts.into_keys().collect())
}

/// Adaptively encode `val` into TOON, `@base=` path list, folded text, or minified JSON.
pub fn encode_adaptive(val: &Value) -> String {
    match val {
        Value::String(s) => compact_text_log(s, usize::MAX).0,
        Value::Array(items) => {
            if items.len() >= 3 && items.iter().all(Value::is_string) {
                let strs: Vec<String> = items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect();
                if let Some((prefix, rel)) = hoist_common_prefix(&strs) {
                    let mut out = format!("@base={prefix}\n[{}]:", rel.len());
                    for r in rel {
                        out.push_str("\n  ");
                        out.push_str(&r);
                    }
                    return out;
                }
            }
            if let Some(toon) = encode_toon_array(items) {
                return toon;
            }
            serde_json::to_string(val).unwrap_or_else(|_| "[]".to_owned())
        }
        Value::Object(map) => {
            if let Some(toon) = encode_toon_keyed_map(map) {
                return toon;
            }
            serde_json::to_string(val).unwrap_or_else(|_| "{}".to_owned())
        }
        other => serde_json::to_string(other).unwrap_or_else(|_| "null".to_owned()),
    }
}

/// Encode a uniform array of flat objects (`len >= 2`, primitive values, `>= 75%` key overlap)
/// in TOON tabular format.
pub fn encode_toon_array(items: &[Value]) -> Option<String> {
    if items.len() < 2 {
        return None;
    }
    let cols = collect_uniform_columns(items.iter().map(|v| v.as_object()))?;
    let mut out = format!("[{}]{{{}}}:", items.len(), cols.join(","));
    for item in items {
        let obj = item.as_object()?;
        out.push_str("\n  ");
        let row: Vec<String> = cols
            .iter()
            .map(|c| format_toon_cell(obj.get(c)))
            .collect();
        out.push_str(&row.join(","));
    }
    Some(out)
}

fn encode_toon_keyed_map(map: &Map<String, Value>) -> Option<String> {
    if map.len() < 2 {
        return None;
    }
    let cols = collect_uniform_columns(map.values().map(|v| v.as_object()))?;
    let mut out = format!("[{}:]{{{}}}:", map.len(), cols.join(","));
    for (k, v) in map {
        let obj = v.as_object()?;
        out.push_str("\n  ");
        out.push_str(k);
        out.push_str(": ");
        let row: Vec<String> = cols
            .iter()
            .map(|c| format_toon_cell(obj.get(c)))
            .collect();
        out.push_str(&row.join(","));
    }
    Some(out)
}

fn collect_uniform_columns<'a>(
    objs: impl Iterator<Item = Option<&'a Map<String, Value>>>,
) -> Option<Vec<String>> {
    let mut rows: Vec<&'a Map<String, Value>> = Vec::new();
    let mut key_counts: BTreeMap<String, usize> = BTreeMap::new();

    for maybe_obj in objs {
        let obj = maybe_obj?;
        for (k, v) in obj {
            if v.is_object() || v.is_array() {
                return None;
            }
            *key_counts.entry(k.clone()).or_insert(0) += 1;
        }
        rows.push(obj);
    }

    if rows.len() < 2 || key_counts.is_empty() {
        return None;
    }

    let total_cells = rows.len() * key_counts.len();
    let present_cells: usize = key_counts.values().sum();
    if present_cells * 100 < total_cells * 75 {
        return None;
    }

    Some(key_counts.into_keys().collect())
}

fn format_toon_cell(val: Option<&Value>) -> String {
    let Some(v) = val else {
        return String::new();
    };
    match v {
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => quote_toon_if_needed(s),
        other => quote_toon_if_needed(&other.to_string()),
    }
}

fn quote_toon_if_needed(s: &str) -> String {
    let needs_quote = s.contains(',')
        || s.contains('\n')
        || s.contains('\r')
        || s.contains('"')
        || s.starts_with(' ')
        || s.ends_with(' ');
    if !needs_quote {
        return s.to_owned();
    }
    let escaped = s.replace('"', "\"\"");
    format!("\"{escaped}\"")
}

fn strip_ansi_csi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            let mut j = i + 2;
            while j < bytes.len() && !(0x40..=0x7e).contains(&bytes[j]) {
                j += 1;
            }
            if j < bytes.len() {
                i = j + 1;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_diagnostic_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("error")
        || lower.contains("panic")
        || lower.contains("fail")
        || lower.contains("exception")
        || lower.contains("warn")
        || lower.contains("traceback")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn unwraps_mcp_json_string_envelope() {
        let env = json!({
            "content": [{"type": "text", "text": "[{\"id\":1},{\"id\":2}]"}]
        });
        assert_eq!(unwrap_mcp_envelope(env), json!([{"id": 1}, {"id": 2}]));

        let plain = json!({
            "content": [{"type": "text", "text": "hello world"}]
        });
        assert_eq!(unwrap_mcp_envelope(plain), json!("hello world"));

        let non_env = json!({"ok": true});
        assert_eq!(unwrap_mcp_envelope(non_env.clone()), non_env);
    }

    #[test]
    fn scrub_preserves_pick_keys_and_drops_noise() {
        let keep: BTreeSet<String> = ["node_id", "events_url", "empty_pick"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        let val = json!({
            "id": 1,
            "node_id": "MDEyOk",
            "gravatar_id": "",
            "etag": "abc",
            "html_url": "https://gh/1",
            "followers_url": "https://gh/f",
            "events_url": "https://gh/e",
            "empty_pick": null,
            "dropped_null": null,
            "dropped_arr": []
        });
        let scrubbed = scrub_noise(val, &keep);
        assert_eq!(
            scrubbed,
            json!({
                "id": 1,
                "node_id": "MDEyOk",
                "html_url": "https://gh/1",
                "events_url": "https://gh/e",
                "empty_pick": null
            })
        );
    }

    #[test]
    fn hoists_common_path_prefix() {
        let paths = json!([
            "/Users/dev/dreamwalk/crates/dw-executor/src/dag.rs",
            "/Users/dev/dreamwalk/crates/dw-executor/src/ptc.rs",
            "/Users/dev/dreamwalk/crates/dw-handles/src/store.rs"
        ]);
        let out = encode_adaptive(&paths);
        assert_eq!(
            out,
            "@base=/Users/dev/dreamwalk/crates/\n[3]:\n  dw-executor/src/dag.rs\n  dw-executor/src/ptc.rs\n  dw-handles/src/store.rs"
        );
    }

    #[test]
    fn encodes_toon_array_keyed_map_and_escapes_csv_cells() {
        let arr = json!([
            {"num": 12, "state": "open", "title": "Fix, cache"},
            {"num": 15, "state": "open", "title": "Add QuickJS cap"}
        ]);
        let toon = encode_adaptive(&arr);
        assert_eq!(
            toon,
            "[2]{num,state,title}:\n  12,open,\"Fix, cache\"\n  15,open,Add QuickJS cap"
        );

        let map = json!({
            "prod": {"debug": false, "region": "eu-central-1", "replicas": 6},
            "staging": {"debug": true, "region": "eu-central-1", "replicas": 2}
        });
        let map_toon = encode_adaptive(&map);
        assert_eq!(
            map_toon,
            "[2:]{debug,region,replicas}:\n  prod: false,eu-central-1,6\n  staging: true,eu-central-1,2"
        );

        let nested = json!([{"a": {"nested": 1}}, {"a": {"nested": 2}}]);
        assert!(encode_adaptive(&nested).starts_with("[{\"a\":"));
    }

    #[test]
    fn compacts_ansi_logs_with_repeat_folding_and_error_retention() {
        let mut lines = Vec::new();
        for _ in 0..40 {
            lines.push("\x1b[33mwarning: unused var\x1b[0m".to_owned());
        }
        for i in 0..40 {
            lines.push(format!("info step {i}"));
        }
        lines.push("error[E0308]: mismatched types at line 81".to_owned());
        for i in 0..20 {
            lines.push(format!("tail line {i}"));
        }
        let raw = lines.join("\n");
        let (compacted, trimmed) = compact_text_log(&raw, 400);
        assert!(trimmed);
        assert!(!compacted.contains("\x1b["));
        assert!(compacted.contains("warning: unused var [x40]"));
        assert!(compacted.contains("error[E0308]: mismatched types at line 81"));
    }
}
