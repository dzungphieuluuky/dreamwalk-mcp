//! Thread-safe `@h:<id>` handle store backed by `DashMap`.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dashmap::DashMap;
use dw_protocol::{HandleKind, HandleStub};
use serde_json::{Map, Value};
use thiserror::Error;

const DEFAULT_TTL_SECS: u64 = 30 * 60;
const DEFAULT_MAX_HANDLES: usize = 256;
const DEFAULT_MAX_TOTAL_BYTES: usize = 128 * 1024 * 1024;
const MAX_PREVIEW_CHARS: usize = 300;

/// Errors returned by checked handle lookups.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum HandleError {
    #[error("handle '{handle}' has expired (TTL elapsed); re-run the tool to obtain a fresh handle")]
    Expired { handle: String },
    #[error("handle '{handle}' was not found")]
    NotFound { handle: String },
}

#[derive(Debug, Clone)]
struct StoredPayload {
    value: Value,
    serialized: String,
    bytes: usize,
    created_at: Instant,
    last_accessed: Instant,
}

/// Concurrent `@h:<id>` payload store with TTL expiry and bounded memory.
#[derive(Debug, Clone)]
pub struct HandleStore {
    inner: Arc<HandleStoreInner>,
}

#[derive(Debug)]
struct HandleStoreInner {
    entries: DashMap<String, StoredPayload>,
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
    /// Create a store with default settings (30 min TTL, 256 handles, 128 MB cap).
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
    pub fn put(&self, value: Value) -> HandleStub {
        self.evict_expired();

        let serialized = serde_json::to_string(&value).unwrap_or_else(|_| "null".to_owned());
        let bytes = serialized.len();
        let stub_handle = self.next_handle_id(&serialized);
        let stub = build_stub(&stub_handle, &value, bytes);

        let now = Instant::now();
        let payload = StoredPayload {
            value,
            serialized,
            bytes,
            created_at: now,
            last_accessed: now,
        };

        self.inner.entries.insert(stub_handle, payload);
        self.inner
            .total_bytes
            .fetch_add(bytes as u64, Ordering::Relaxed);
        self.enforce_capacity();

        stub
    }

    /// Return `(value, None)` inline if its serialized size is `<= max_inline_bytes`,
    /// otherwise store it and return `(stub_value, Some(handle_id))`.
    pub fn maybe_spill(&self, value: Value, max_inline_bytes: usize) -> (Value, Option<String>) {
        let size = serde_json::to_string(&value).map(|s| s.len()).unwrap_or(0);
        if size <= max_inline_bytes {
            return (value, None);
        }
        let stub = self.put(value);
        let handle = stub.handle.clone();
        (serde_json::to_value(stub).unwrap_or(Value::Null), Some(handle))
    }

    /// Retrieve the full stored [`Value`] for `handle`, returning `None` if missing or expired.
    pub fn get(&self, handle: &str) -> Option<Value> {
        self.get_checked(handle).ok()
    }

    /// Retrieve the full stored [`Value`] for `handle`, distinguishing expired handles
    /// from unknown handles so callers can surface actionable diagnostics.
    pub fn get_checked(&self, handle: &str) -> Result<Value, HandleError> {
        let now = Instant::now();
        if let Some(mut entry) = self.inner.entries.get_mut(handle) {
            if now.duration_since(entry.created_at) >= self.inner.ttl {
                let bytes = entry.bytes;
                drop(entry);
                if self.inner.entries.remove(handle).is_some() {
                    self.sub_bytes(bytes);
                    self.record_expired(handle);
                }
                return Err(HandleError::Expired {
                    handle: handle.to_owned(),
                });
            }
            entry.last_accessed = now;
            return Ok(entry.value.clone());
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

    /// Return a UTF-8 safe character/byte slice of the serialized payload for sidebar inspection.
    pub fn get_slice(&self, handle: &str, offset: usize, limit: usize) -> Option<String> {
        self.get_slice_with_total(handle, offset, limit)
            .map(|(slice, _)| slice)
    }

    /// Return `(slice, total_bytes)` for `handle` starting at byte `offset` up to `limit` bytes.
    pub fn get_slice_with_total(
        &self,
        handle: &str,
        offset: usize,
        limit: usize,
    ) -> Option<(String, usize)> {
        let now = Instant::now();
        let mut entry = self.inner.entries.get_mut(handle)?;
        if now.duration_since(entry.created_at) >= self.inner.ttl {
            let bytes = entry.bytes;
            drop(entry);
            if self.inner.entries.remove(handle).is_some() {
                self.sub_bytes(bytes);
                self.record_expired(handle);
            }
            return None;
        }
        entry.last_accessed = now;
        let total = entry.serialized.len();
        if offset >= total || limit == 0 {
            return Some((String::new(), total));
        }

        let start = floor_char_boundary(&entry.serialized, offset);
        let end = floor_char_boundary(&entry.serialized, offset.saturating_add(limit).min(total));
        Some((entry.serialized[start..end].to_owned(), total))
    }

    /// Remove all expired entries and return the number of evicted handles.
    pub fn evict_expired(&self) -> usize {
        let now = Instant::now();
        let expired_keys: Vec<String> = self
            .inner
            .entries
            .iter()
            .filter(|e| now.duration_since(e.created_at) >= self.inner.ttl)
            .map(|e| e.key().clone())
            .collect();

        let mut evicted = 0usize;
        for key in expired_keys {
            if let Some((_, removed)) = self.inner.entries.remove(&key) {
                self.sub_bytes(removed.bytes);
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

    /// Total serialized bytes currently held in the store.
    pub fn total_bytes(&self) -> usize {
        self.inner.total_bytes.load(Ordering::Relaxed) as usize
    }

    fn enforce_capacity(&self) {
        while self.inner.entries.len() > self.inner.max_handles
            || self.total_bytes() > self.inner.max_total_bytes
        {
            let oldest = self
                .inner
                .entries
                .iter()
                .min_by_key(|e| e.last_accessed)
                .map(|e| e.key().clone());
            let Some(key) = oldest else {
                break;
            };
            if let Some((_, removed)) = self.inner.entries.remove(&key) {
                self.sub_bytes(removed.bytes);
            } else {
                break;
            }
        }
    }

    fn next_handle_id(&self, serialized: &str) -> String {
        let seq = self.inner.seq.fetch_add(1, Ordering::Relaxed);
        // FNV-1a mix with monotonic counter for compact 6-hex IDs.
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
            let keys = arr.first().and_then(Value::as_object).map(|obj| {
                obj.keys().take(12).cloned().collect::<Vec<_>>()
            });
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
