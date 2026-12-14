//! Pointer-only session-scoped cross-turn deduplication and unified diffing.

use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use serde_json::Value;
use similar::{ChangeTag, TextDiff};

use crate::hash::Fnv1aHasher;
use super::store::HandleStore;

const DEFAULT_DELTA_TTL_SECS: u64 = 30 * 60;
const MAX_ENTRIES_PER_SESSION: usize = 128;
const MIN_DELTA_BYTES: usize = 256;
const MIN_DIFF_STRING_BYTES: usize = 600;

/// Outcome of comparing a read-only tool result against the session's prior call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeltaResult {
    /// No prior match or change is too large; emit full/spilled output.
    Full,
    /// Payload is byte-for-byte identical to the previous turn's result.
    Unchanged { handle: String },
    /// Small line-level edit (< 35% lines changed, < 60% byte size).
    UnifiedDiff {
        from_handle: String,
        to_handle: String,
        patch: String,
    },
}

#[derive(Debug, Clone)]
struct CachedCall {
    content_hash: u64,
    handle: String,
    uncompressed_bytes: usize,
    is_string: bool,
    updated_at: Instant,
}

/// Concurrent pointer-only session-scoped cache for cross-turn `unchanged:` / `diff()` deltas.
#[derive(Debug, Clone)]
pub struct DeltaCache {
    entries: Arc<DashMap<(String, u64), CachedCall>>,
    ttl: Duration,
}

impl Default for DeltaCache {
    fn default() -> Self {
        Self::new()
    }
}

impl DeltaCache {
    pub fn new() -> Self {
        Self::with_ttl(Duration::from_secs(DEFAULT_DELTA_TTL_SECS))
    }

    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            entries: Arc::new(DashMap::new()),
            ttl,
        }
    }

    /// Compare `new_raw` against the cached output for `(session_id, op, args)`.
    #[allow(clippy::too_many_arguments)]
    pub fn check_and_update(
        &self,
        session_id: &str,
        op: &str,
        args: &Value,
        new_raw: &Value,
        read_only: bool,
        new_handle: Option<&str>,
        handles: &HandleStore,
    ) -> DeltaResult {
        if !read_only {
            return DeltaResult::Full;
        }
        let call_hash = canonical_call_hash(op, args);
        self.check_and_update_hashed(
            session_id,
            call_hash,
            new_raw,
            read_only,
            new_handle,
            handles,
        )
    }

    /// Compare `new_raw` against the cached output using a precomputed `call_hash`.
    pub fn check_and_update_hashed(
        &self,
        session_id: &str,
        call_hash: u64,
        new_raw: &Value,
        read_only: bool,
        new_handle: Option<&str>,
        handles: &HandleStore,
    ) -> DeltaResult {
        let est_bytes = estimate_json_bytes(new_raw);
        if !read_only || est_bytes < MIN_DELTA_BYTES {
            return DeltaResult::Full;
        }

        let new_hash = canonical_value_hash(new_raw);
        let key = (session_id.to_owned(), call_hash);
        let now = Instant::now();

        enum MatchKind {
            Exact(String),
            Diff { prev_handle: String },
            Miss,
        }

        let match_kind = {
            if let Some(prev) = self.entries.get(&key) {
                if now.duration_since(prev.updated_at) < self.ttl {
                    if prev.content_hash == new_hash
                        && prev.uncompressed_bytes == est_bytes
                        && handles.contains_unexpired(&prev.handle)
                    {
                        MatchKind::Exact(prev.handle.clone())
                    } else if prev.is_string
                        && new_raw
                            .as_str()
                            .is_some_and(|s| s.len() >= MIN_DIFF_STRING_BYTES)
                        && handles.contains_unexpired(&prev.handle)
                    {
                        MatchKind::Diff {
                            prev_handle: prev.handle.clone(),
                        }
                    } else {
                        MatchKind::Miss
                    }
                } else {
                    MatchKind::Miss
                }
            } else {
                MatchKind::Miss
            }
        };

        match match_kind {
            MatchKind::Exact(handle) => {
                if let Some(mut entry) = self.entries.get_mut(&key) {
                    entry.updated_at = now;
                }
                DeltaResult::Unchanged { handle }
            }
            MatchKind::Diff { prev_handle } => {
                if let Some(new_s) = new_raw.as_str()
                    && let Ok(old_bytes) = handles.get_raw_bytes(&prev_handle)
                    && let Ok(old_s) = serde_json::from_slice::<String>(&old_bytes)
                    && let Some(patch) = compute_compact_diff(&old_s, new_s)
                {
                    drop(old_bytes);
                    drop(old_s);
                    let to_handle = ensure_handle(new_handle, new_raw, handles);
                    self.entries.insert(
                        key,
                        CachedCall {
                            content_hash: new_hash,
                            handle: to_handle.clone(),
                            uncompressed_bytes: est_bytes,
                            is_string: true,
                            updated_at: now,
                        },
                    );
                    return DeltaResult::UnifiedDiff {
                        from_handle: prev_handle,
                        to_handle,
                        patch,
                    };
                }

                let handle = ensure_handle(new_handle, new_raw, handles);
                self.entries.insert(
                    key,
                    CachedCall {
                        content_hash: new_hash,
                        handle,
                        uncompressed_bytes: est_bytes,
                        is_string: new_raw.is_string(),
                        updated_at: now,
                    },
                );
                DeltaResult::Full
            }
            MatchKind::Miss => {
                let handle = ensure_handle(new_handle, new_raw, handles);
                self.entries.insert(
                    key,
                    CachedCall {
                        content_hash: new_hash,
                        handle,
                        uncompressed_bytes: est_bytes,
                        is_string: new_raw.is_string(),
                        updated_at: now,
                    },
                );
                self.enforce_session_cap(session_id, now);
                DeltaResult::Full
            }
        }
    }

    /// Remove all cached entries for `session_id`.
    pub fn clear_session(&self, session_id: &str) {
        let keys: Vec<(String, u64)> = self
            .entries
            .iter()
            .filter(|e| e.key().0 == session_id)
            .map(|e| e.key().clone())
            .collect();
        for k in keys {
            self.entries.remove(&k);
        }
    }

    fn enforce_session_cap(&self, session_id: &str, now: Instant) {
        let mut active: Vec<((String, u64), Instant)> = Vec::new();
        let mut expired: Vec<(String, u64)> = Vec::new();

        for entry in self.entries.iter() {
            if entry.key().0 != session_id {
                continue;
            }
            let ts = entry.value().updated_at;
            if now.duration_since(ts) >= self.ttl {
                expired.push(entry.key().clone());
            } else {
                active.push((entry.key().clone(), ts));
            }
        }

        for k in expired {
            self.entries.remove(&k);
        }

        if active.len() <= MAX_ENTRIES_PER_SESSION {
            return;
        }
        active.sort_by_key(|(_, ts)| *ts);
        let to_drop = active.len().saturating_sub(MAX_ENTRIES_PER_SESSION);
        for (k, _) in active.into_iter().take(to_drop) {
            self.entries.remove(&k);
        }
    }
}

/// Deterministic hash of `(op, args)` invariant to JSON object key ordering.
pub fn canonical_call_hash(op: &str, args: &Value) -> u64 {
    let mut hasher = Fnv1aHasher::default();
    op.hash(&mut hasher);
    hash_canonical_value(args, &mut hasher);
    hasher.finish()
}

/// Deterministic 64-bit hash of a [`Value`] without allocating a serialized string.
pub fn canonical_value_hash(val: &Value) -> u64 {
    let mut hasher = Fnv1aHasher::default();
    hash_canonical_value(val, &mut hasher);
    hasher.finish()
}

fn estimate_json_bytes(val: &Value) -> usize {
    match val {
        Value::Null => 4,
        Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(_) => 8,
        Value::String(s) => s.len() + 2,
        Value::Array(items) => {
            2 + items
                .iter()
                .map(|v| estimate_json_bytes(v) + 1)
                .sum::<usize>()
        }
        Value::Object(map) => {
            2 + map
                .iter()
                .map(|(k, v)| k.len() + 4 + estimate_json_bytes(v))
                .sum::<usize>()
        }
    }
}

fn hash_canonical_value<H: Hasher>(val: &Value, state: &mut H) {
    match val {
        Value::Null => 0u8.hash(state),
        Value::Bool(b) => {
            1u8.hash(state);
            b.hash(state);
        }
        Value::Number(n) => {
            2u8.hash(state);
            n.to_string().hash(state);
        }
        Value::String(s) => {
            3u8.hash(state);
            s.hash(state);
        }
        Value::Array(items) => {
            4u8.hash(state);
            items.len().hash(state);
            for item in items {
                hash_canonical_value(item, state);
            }
        }
        Value::Object(map) => {
            5u8.hash(state);
            let sorted: BTreeMap<&str, &Value> =
                map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            sorted.len().hash(state);
            for (k, v) in sorted {
                k.hash(state);
                hash_canonical_value(v, state);
            }
        }
    }
}

fn ensure_handle(existing: Option<&str>, val: &Value, handles: &HandleStore) -> String {
    if let Some(h) = existing
        && handles.contains_unexpired(h)
    {
        return h.to_owned();
    }
    handles.put(val.clone()).handle
}

fn compute_compact_diff(old_s: &str, new_s: &str) -> Option<String> {
    let diff = TextDiff::from_lines(old_s, new_s);
    let mut total_lines = 0usize;
    let mut changed_lines = 0usize;
    for change in diff.iter_all_changes() {
        total_lines += 1;
        if matches!(change.tag(), ChangeTag::Insert | ChangeTag::Delete) {
            changed_lines += 1;
        }
    }
    if total_lines == 0 || changed_lines * 100 >= total_lines * 35 {
        return None;
    }

    let patch = diff.unified_diff().context_radius(2).to_string();
    if patch.is_empty() || patch.len() * 100 >= new_s.len() * 60 {
        return None;
    }
    Some(patch)
}


#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn canonical_hash_is_key_order_invariant() {
        let a = json!({"a": 1, "b": {"x": 10, "y": 20}});
        let b = json!({"b": {"y": 20, "x": 10}, "a": 1});
        assert_eq!(canonical_call_hash("fs.read", &a), canonical_call_hash("fs.read", &b));
    }

    #[test]
    fn repeated_read_returns_unchanged_and_mutating_bypasses() {
        let cache = DeltaCache::new();
        let handles = HandleStore::new();
        let payload = json!({"data": "X".repeat(400)});

        assert_eq!(
            cache.check_and_update("s1", "fs.read", &json!({"p": "a"}), &payload, true, None, &handles),
            DeltaResult::Full
        );

        let second = cache.check_and_update(
            "s1",
            "fs.read",
            &json!({"p": "a"}),
            &payload,
            true,
            None,
            &handles,
        );
        assert!(matches!(second, DeltaResult::Unchanged { .. }));

        // Mutating ops always bypass delta cache.
        assert_eq!(
            cache.check_and_update("s1", "fs.write", &json!({"p": "a"}), &payload, false, None, &handles),
            DeltaResult::Full
        );
    }

    #[test]
    fn small_edit_in_200_line_file_emits_compact_diff_and_large_rewrite_returns_full() {
        let cache = DeltaCache::new();
        let handles = HandleStore::new();

        let lines_v1: Vec<String> = (1..=200).map(|i| format!("let line_{i} = {i};")).collect();
        let mut lines_v2 = lines_v1.clone();
        lines_v2[41] = "let line_42 = 9999;".to_owned();
        lines_v2[42] = "let burst = 50;".to_owned();

        let v1 = Value::String(lines_v1.join("\n"));
        let v2 = Value::String(lines_v2.join("\n"));

        assert_eq!(
            cache.check_and_update("s1", "fs.read", &json!({"p": "lib.rs"}), &v1, true, None, &handles),
            DeltaResult::Full
        );

        let res = cache.check_and_update(
            "s1",
            "fs.read",
            &json!({"p": "lib.rs"}),
            &v2,
            true,
            None,
            &handles,
        );
        match res {
            DeltaResult::UnifiedDiff { patch, .. } => {
                assert!(patch.len() * 5 < v2.as_str().unwrap().len());
                assert!(patch.contains("+let line_42 = 9999;"));
            }
            other => panic!("expected UnifiedDiff, got {other:?}"),
        }

        // 80% rewrite falls back to Full.
        let lines_v3: Vec<String> = (1..=200)
            .map(|i| {
                if i <= 160 {
                    format!("let rewritten_{i} = true;")
                } else {
                    lines_v2[i - 1].clone()
                }
            })
            .collect();
        let v3 = Value::String(lines_v3.join("\n"));
        assert_eq!(
            cache.check_and_update("s1", "fs.read", &json!({"p": "lib.rs"}), &v3, true, None, &handles),
            DeltaResult::Full
        );
    }
}
