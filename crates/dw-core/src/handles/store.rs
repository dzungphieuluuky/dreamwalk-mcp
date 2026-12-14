//! Thread-safe, LZ4-compressed `@h:<id>` handle store backed by `DashMap`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dashmap::DashMap;
use crate::protocol::{HandleKind, HandleStub};
use lz4_flex::block::{compress_prepend_size, decompress_size_prepended};
use serde_json::{Map, Value};
use thiserror::Error;

use crate::hash::fnv1a_64;
use super::compact::{compact_text_log, encode_scrubbed, encode_toon_array, scrub_noise};

const DEFAULT_TTL_SECS: u64 = 30 * 60;
const DEFAULT_MAX_HANDLES: usize = 256;
const DEFAULT_MAX_TOTAL_BYTES: usize = 128 * 1024 * 1024;
const MAX_PREVIEW_CHARS: usize = 300;
const MAX_STATS_CHARS: usize = 160;

/// Errors returned by checked handle lookups.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum HandleError {
    #[error("handle '{handle}' has expired (TTL elapsed); re-run the tool to obtain a fresh handle")]
    Expired { handle: String },
    #[error("handle '{handle}' was not found")]
    NotFound { handle: String },
}

/// Result of adaptive compaction and optional handle spilling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactResult {
    /// Ready-to-display TOON / compact JSON / banner+preview text.
    pub text: String,
    /// `Some("@h:xxxxxx")` only when an actual spill (or delta reference) occurred.
    pub handle: Option<String>,
    /// Uncompressed byte length of the raw projected JSON before compaction.
    pub raw_bytes: usize,
    /// Byte length of `text`.
    pub compact_bytes: usize,
}

#[derive(Debug, Clone)]
struct StoredPayload {
    compressed: Arc<[u8]>,
    uncompressed_bytes: usize,
    content_hash: u64,
    created_at: Instant,
    last_accessed: Instant,
}

/// Concurrent `@h:<id>` payload store storing LZ4-compressed JSON bytes with
/// O(1)-amortized TTL eviction, content-addressed deduplication, and bounded RAM.
#[derive(Debug, Clone)]
pub struct HandleStore {
    inner: Arc<HandleStoreInner>,
}

#[derive(Debug)]
struct HandleStoreInner {
    entries: DashMap<String, StoredPayload>,
    content_index: DashMap<u64, String>,
    expiry_queue: Mutex<VecDeque<(Instant, String)>>,
    expired_recent: Mutex<VecDeque<String>>,
    total_bytes: AtomicU64,
    seq: AtomicU64,
    ttl: Duration,
    max_handles: usize,
    max_total_bytes: usize,
}

impl Default for HandleStore {
    fn default() -> Self {
        Self::new()
    }
}

impl HandleStore {
    /// Create a store with default settings (30 min TTL, 256 handles, 128 MB compressed cap).
    pub fn new() -> Self {
        Self::with_config(
            Duration::from_secs(DEFAULT_TTL_SECS),
            DEFAULT_MAX_HANDLES,
            DEFAULT_MAX_TOTAL_BYTES,
        )
    }

    /// Create a store with custom TTL and capacity limits.
    pub fn with_config(ttl: Duration, max_handles: usize, max_total_bytes: usize) -> Self {
        Self {
            inner: Arc::new(HandleStoreInner {
                entries: DashMap::new(),
                content_index: DashMap::new(),
                expiry_queue: Mutex::new(VecDeque::with_capacity(64)),
                expired_recent: Mutex::new(VecDeque::with_capacity(64)),
                total_bytes: AtomicU64::new(0),
                seq: AtomicU64::new(1),
                ttl,
                max_handles: max_handles.max(1),
                max_total_bytes: max_total_bytes.max(1024),
            }),
        }
    }

    /// Store `value` under a fresh `@h:<hex>` handle and return a compact [`HandleStub`].
    /// Reuses an existing unexpired handle if an identical payload is already stored.
    pub fn put(&self, value: Value) -> HandleStub {
        let serialized = serde_json::to_string(&value).unwrap_or_else(|_| "null".to_owned());
        self.put_with_serialized(&value, &serialized)
    }

    fn put_with_serialized(&self, value: &Value, serialized: &str) -> HandleStub {
        self.evict_expired();

        let uncompressed_bytes = serialized.len();
        let content_hash = fnv1a_64(serialized.as_bytes());
        let now = Instant::now();

        if let Some(existing_handle) = self
            .inner
            .content_index
            .get(&content_hash)
            .map(|r| r.value().clone())
            && let Some(mut entry) = self.inner.entries.get_mut(&existing_handle)
            && now.duration_since(entry.created_at) < self.inner.ttl
            && entry.uncompressed_bytes == uncompressed_bytes
            && decompress_size_prepended(&entry.compressed)
                .is_ok_and(|raw| raw == serialized.as_bytes())
        {
            entry.last_accessed = now;
            return build_stub(&existing_handle, value, uncompressed_bytes);
        }

        let compressed: Arc<[u8]> = compress_prepend_size(serialized.as_bytes()).into();
        let compressed_len = compressed.len();
        let stub_handle = self.next_handle_id(serialized);
        let stub = build_stub(&stub_handle, value, uncompressed_bytes);

        let payload = StoredPayload {
            compressed,
            uncompressed_bytes,
            content_hash,
            created_at: now,
            last_accessed: now,
        };

        self.inner.entries.insert(stub_handle.clone(), payload);
        self.inner
            .content_index
            .insert(content_hash, stub_handle.clone());
        if let Ok(mut q) = self.inner.expiry_queue.lock() {
            q.push_back((now, stub_handle));
        }
        self.inner
            .total_bytes
            .fetch_add(compressed_len as u64, Ordering::Relaxed);
        self.enforce_capacity();

        stub
    }

    /// Return `(value, None)` inline if its serialized size is `<= max_inline_bytes`,
    /// otherwise store it and return `(stub_value, Some(handle_id))`.
    pub fn maybe_spill(&self, value: Value, max_inline_bytes: usize) -> (Value, Option<String>) {
        let serialized = serde_json::to_string(&value).unwrap_or_else(|_| "null".to_owned());
        if serialized.len() <= max_inline_bytes {
            return (value, None);
        }
        let stub = self.put_with_serialized(&value, &serialized);
        let handle = stub.handle.clone();
        (serde_json::to_value(stub).unwrap_or(Value::Null), Some(handle))
    }

    /// Zero-clone scrub + adaptive encode (`TOON` / `@base=` / folded log), spilling
    /// `raw_projected` into `@h:<id>` when the encoded output exceeds `max_inline_bytes`.
    ///
    /// Always stores the **raw un-scrubbed** `raw_projected` bytes in `HandleStore` so
    /// downstream `ptc` `mem.get("@h:...")` and DAG `"@h:..."` piping see exact data.
    pub fn compact_and_spill(
        &self,
        raw_projected: &Value,
        keep_keys: &BTreeSet<String>,
        max_inline_bytes: usize,
    ) -> CompactResult {
        let serialized = serde_json::to_string(raw_projected).unwrap_or_else(|_| "null".to_owned());
        let raw_bytes = serialized.len();
        let encoded = encode_scrubbed(raw_projected, keep_keys);

        if encoded.len() <= max_inline_bytes {
            let compact_bytes = encoded.len();
            return CompactResult {
                text: encoded,
                handle: None,
                raw_bytes,
                compact_bytes,
            };
        }

        let stub = self.put_with_serialized(raw_projected, &serialized);
        let handle = stub.handle.clone();
        let text = match raw_projected {
            Value::Array(arr) => {
                let scrubbed_preview: Vec<Value> = arr
                    .iter()
                    .take(3)
                    .map(|v| scrub_noise(v.clone(), keep_keys))
                    .collect();
                let k = scrubbed_preview.len();
                let stats = summarize_array_stats(arr);
                let stats_seg = if stats.is_empty() {
                    String::new()
                } else {
                    format!(" | stats: {stats}")
                };
                let preview_body = encode_toon_array(&scrubbed_preview).unwrap_or_else(|| {
                    serde_json::to_string(&scrubbed_preview).unwrap_or_default()
                });
                format!(
                    "[{k} of {} rows{stats_seg} | FULL -> {handle} (ptc: await mem.get(\"{handle}\"))]\n{preview_body}",
                    arr.len()
                )
            }
            Value::String(s) => {
                let line_count = if s.is_empty() { 0 } else { s.lines().count() };
                let (trimmed, _) = compact_text_log(s, max_inline_bytes.saturating_sub(96).max(200));
                format!("[trimmed of {raw_bytes} bytes / {line_count} lines | FULL -> {handle}]\n{trimmed}")
            }
            Value::Object(map) => {
                let keys_list: Vec<&str> = map.keys().take(8).map(String::as_str).collect();
                let preview = truncate_str(&encoded, max_inline_bytes.saturating_sub(96).max(200));
                format!(
                    "[truncated object ({raw_bytes} bytes, keys: {}) | FULL -> {handle}]\n{preview}",
                    keys_list.join(",")
                )
            }
            _ => {
                let preview = truncate_str(&encoded, max_inline_bytes.saturating_sub(64).max(120));
                format!("[truncated ({raw_bytes} bytes) | FULL -> {handle}]\n{preview}")
            }
        };

        let compact_bytes = text.len();
        CompactResult {
            text,
            handle: Some(handle),
            raw_bytes,
            compact_bytes,
        }
    }

    /// Returns `true` if `handle` exists and has not exceeded its TTL (without decompressing).
    pub fn contains_unexpired(&self, handle: &str) -> bool {
        let now = Instant::now();
        if let Some(entry) = self.inner.entries.get(handle)
            && now.duration_since(entry.created_at) < self.inner.ttl
        {
            return true;
        }
        false
    }

    /// Decompress and return the raw serialized JSON bytes for `handle`.
    pub fn get_raw_bytes(&self, handle: &str) -> Result<Vec<u8>, HandleError> {
        let now = Instant::now();
        if let Some(mut entry) = self.inner.entries.get_mut(handle) {
            if now.duration_since(entry.created_at) >= self.inner.ttl {
                let compressed_len = entry.compressed.len();
                let hash = entry.content_hash;
                drop(entry);
                if self.inner.entries.remove(handle).is_some() {
                    self.inner.content_index.remove(&hash);
                    self.sub_bytes(compressed_len);
                    self.record_expired(handle);
                }
                return Err(HandleError::Expired {
                    handle: handle.to_owned(),
                });
            }
            entry.last_accessed = now;
            let compressed = Arc::clone(&entry.compressed);
            drop(entry);
            return decompress_size_prepended(&compressed).map_err(|_| HandleError::NotFound {
                handle: handle.to_owned(),
            });
        }

        if self.was_recently_expired(handle) {
            Err(HandleError::Expired {
                handle: handle.to_owned(),
            })
        } else {
            Err(HandleError::NotFound {
                handle: handle.to_owned(),
            })
        }
    }

    /// Retrieve the full stored [`Value`] for `handle`, returning `None` if missing or expired.
    pub fn get(&self, handle: &str) -> Option<Value> {
        self.get_checked(handle).ok()
    }

    /// Retrieve the full stored [`Value`] for `handle`, distinguishing expired handles
    /// from unknown handles so callers can surface actionable diagnostics.
    pub fn get_checked(&self, handle: &str) -> Result<Value, HandleError> {
        let bytes = self.get_raw_bytes(handle)?;
        serde_json::from_slice(&bytes).map_err(|_| HandleError::NotFound {
            handle: handle.to_owned(),
        })
    }

    /// Return `(slice, total_bytes)` for `handle` starting at byte `offset` up to `limit` bytes,
    /// decompressing directly to UTF-8 without parsing a `serde_json::Value` tree.
    pub fn get_slice_with_total(
        &self,
        handle: &str,
        offset: usize,
        limit: usize,
    ) -> Option<(String, usize)> {
        let bytes = self.get_raw_bytes(handle).ok()?;
        let s = String::from_utf8(bytes).ok()?;
        let total = s.len();
        if offset >= total || limit == 0 {
            return Some((String::new(), total));
        }
        let start = floor_char_boundary(&s, offset);
        let end = floor_char_boundary(&s, offset.saturating_add(limit).min(total));
        Some((s[start..end].to_owned(), total))
    }

    /// Return a UTF-8 safe character/byte slice of the serialized payload for sidebar inspection.
    pub fn get_slice(&self, handle: &str, offset: usize, limit: usize) -> Option<String> {
        self.get_slice_with_total(handle, offset, limit)
            .map(|(slice, _)| slice)
    }

    /// Pop expired entries from the front of the time-ordered queue in O(1) amortized time.
    pub fn evict_expired(&self) -> usize {
        let now = Instant::now();
        let mut evicted = 0usize;
        loop {
            let next_expired = {
                let Ok(mut q) = self.inner.expiry_queue.lock() else {
                    break;
                };
                match q.front() {
                    Some((created_at, _)) if now.duration_since(*created_at) >= self.inner.ttl => {
                        q.pop_front().map(|(_, k)| k)
                    }
                    _ => None,
                }
            };
            let Some(key) = next_expired else {
                break;
            };
            if let Some((_, removed)) = self.inner.entries.remove(&key) {
                self.inner.content_index.remove(&removed.content_hash);
                self.sub_bytes(removed.compressed.len());
                self.record_expired(&key);
                evicted += 1;
            }
        }
        evicted
    }

    /// Number of active handles currently stored.
    pub fn len(&self) -> usize {
        self.inner.entries.len()
    }

    /// Returns `true` if no handles are currently stored.
    pub fn is_empty(&self) -> bool {
        self.inner.entries.is_empty()
    }

    /// Total compressed bytes currently held in RAM by the store.
    pub fn total_bytes(&self) -> usize {
        self.inner.total_bytes.load(Ordering::Relaxed) as usize
    }

    fn enforce_capacity(&self) {
        while self.inner.entries.len() > self.inner.max_handles
            || self.total_bytes() > self.inner.max_total_bytes
        {
            let key = self
                .inner
                .entries
                .iter()
                .min_by_key(|e| e.last_accessed)
                .map(|e| e.key().clone());
            let Some(key) = key else {
                break;
            };
            if let Some((_, removed)) = self.inner.entries.remove(&key) {
                self.inner.content_index.remove(&removed.content_hash);
                self.sub_bytes(removed.compressed.len());
            } else {
                break;
            }
        }
    }

    fn next_handle_id(&self, serialized: &str) -> String {
        let seq = self.inner.seq.fetch_add(1, Ordering::Relaxed);
        let mut hash: u64 = 0xcbf29ce484222325 ^ seq;
        for &b in serialized.as_bytes().iter().take(256) {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        let id = (hash & 0x00ff_ffff) as u32;
        let candidate = format!("@h:{id:06x}");
        if !self.inner.entries.contains_key(&candidate) {
            return candidate;
        }
        format!("@h:{:06x}", (id.wrapping_add(seq as u32)) & 0x00ff_ffff)
    }

    fn sub_bytes(&self, bytes: usize) {
        self.inner
            .total_bytes
            .fetch_sub(bytes as u64, Ordering::Relaxed);
    }

    fn record_expired(&self, handle: &str) {
        if let Ok(mut guard) = self.inner.expired_recent.lock() {
            if guard.len() >= 128 {
                guard.pop_front();
            }
            guard.push_back(handle.to_owned());
        }
    }

    fn was_recently_expired(&self, handle: &str) -> bool {
        self.inner
            .expired_recent
            .lock()
            .map(|guard| guard.iter().any(|h| h == handle))
            .unwrap_or(false)
    }
}

fn build_stub(handle: &str, value: &Value, bytes: usize) -> HandleStub {
    match value {
        Value::Array(arr) => {
            let keys = arr
                .first()
                .and_then(Value::as_object)
                .map(|obj| obj.keys().take(12).cloned().collect::<Vec<_>>());
            let preview_items: Vec<Value> = arr
                .iter()
                .take(2)
                .map(|item| truncate_value(item, 80))
                .collect();
            let mut preview = Value::Array(preview_items);
            if serde_json::to_string(&preview)
                .map(|s| s.len() > MAX_PREVIEW_CHARS)
                .unwrap_or(true)
            {
                let first_only = arr
                    .first()
                    .map(|item| vec![truncate_value(item, 48)])
                    .unwrap_or_default();
                let candidate = Value::Array(first_only);
                preview = if serde_json::to_string(&candidate)
                    .map(|s| s.len() <= MAX_PREVIEW_CHARS)
                    .unwrap_or(false)
                {
                    candidate
                } else {
                    Value::String(format!("[{} items]", arr.len()))
                };
            }

            HandleStub {
                handle: handle.to_owned(),
                kind: HandleKind::JsonArray,
                bytes,
                rows: Some(arr.len()),
                lines: None,
                keys,
                preview,
            }
        }
        Value::Object(obj) => {
            let keys = Some(obj.keys().take(12).cloned().collect::<Vec<_>>());
            let mut compact = Map::new();
            for (k, v) in obj.iter().take(4) {
                compact.insert(k.clone(), truncate_value(v, 64));
            }
            let mut preview = Value::Object(compact);
            if serde_json::to_string(&preview)
                .map(|s| s.len() > MAX_PREVIEW_CHARS)
                .unwrap_or(true)
            {
                preview = Value::String(format!("{{{} keys}}", obj.len()));
            }

            HandleStub {
                handle: handle.to_owned(),
                kind: HandleKind::JsonObject,
                bytes,
                rows: None,
                lines: None,
                keys,
                preview,
            }
        }
        Value::String(s) => {
            let lines = Some(if s.is_empty() { 0 } else { s.lines().count() });
            let preview = Value::String(truncate_str(s, MAX_PREVIEW_CHARS));
            HandleStub {
                handle: handle.to_owned(),
                kind: HandleKind::Text,
                bytes,
                rows: None,
                lines,
                keys: None,
                preview,
            }
        }
        other => {
            let rendered = other.to_string();
            HandleStub {
                handle: handle.to_owned(),
                kind: HandleKind::Text,
                bytes,
                rows: None,
                lines: Some(1),
                keys: None,
                preview: Value::String(truncate_str(&rendered, MAX_PREVIEW_CHARS)),
            }
        }
    }
}

fn truncate_value(val: &Value, max_str_chars: usize) -> Value {
    match val {
        Value::String(s) => Value::String(truncate_str(s, max_str_chars)),
        Value::Array(arr) => {
            let items: Vec<Value> = arr
                .iter()
                .take(2)
                .map(|v| truncate_value(v, max_str_chars / 2))
                .collect();
            Value::Array(items)
        }
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map.iter().take(4) {
                out.insert(k.clone(), truncate_value(v, max_str_chars / 2));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
}

fn floor_char_boundary(s: &str, index: usize) -> usize {
    let mut idx = index.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}


fn summarize_array_stats(arr: &[Value]) -> String {
    if arr.is_empty() {
        return String::new();
    }

    let mut cols: BTreeMap<String, ColStats> = BTreeMap::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            return String::new();
        };
        for (k, v) in obj {
            let entry = cols.entry(k.clone()).or_default();
            match v {
                Value::String(s) if s.len() <= 32 => entry.add_cat(s.clone()),
                Value::Bool(b) => entry.add_cat(b.to_string()),
                Value::Number(n) => {
                    if let Some(f) = n.as_f64() {
                        entry.add_num(f);
                    }
                }
                _ => entry.non_scalar = true,
            }
        }
    }

    let mut parts: Vec<String> = Vec::new();
    for (col, st) in cols {
        if let Some(rendered) = st.render(&col) {
            parts.push(rendered);
            if parts.len() >= 3 {
                break;
            }
        }
    }

    let joined = parts.join(" ");
    if joined.len() <= MAX_STATS_CHARS {
        joined
    } else {
        truncate_str(&joined, MAX_STATS_CHARS)
    }
}

#[derive(Default)]
struct ColStats {
    cats: BTreeMap<String, usize>,
    too_many_cats: bool,
    min_num: Option<f64>,
    max_num: Option<f64>,
    non_scalar: bool,
}

impl ColStats {
    fn add_cat(&mut self, val: String) {
        if self.too_many_cats {
            return;
        }
        *self.cats.entry(val).or_insert(0) += 1;
        if self.cats.len() > 6 {
            self.too_many_cats = true;
            self.cats.clear();
        }
    }

    fn add_num(&mut self, val: f64) {
        self.min_num = Some(self.min_num.map_or(val, |m| m.min(val)));
        self.max_num = Some(self.max_num.map_or(val, |m| m.max(val)));
    }

    fn render(&self, col: &str) -> Option<String> {
        if self.non_scalar {
            return None;
        }
        if !self.too_many_cats && self.cats.len() >= 2 && self.cats.len() <= 6 {
            let pairs: Vec<String> = self
                .cats
                .iter()
                .map(|(k, v)| format!("{k}:{v}"))
                .collect();
            return Some(format!("{col}={{{}}}", pairs.join(",")));
        }
        if let (Some(lo), Some(hi)) = (self.min_num, self.max_num)
            && (hi - lo).abs() > f64::EPSILON
        {
            return Some(format!("{col}={lo}..{hi}"));
        }
        None
    }
}
