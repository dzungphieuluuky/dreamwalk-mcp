use std::thread;
use std::time::Duration;

use dw_handles::{HandleError, HandleStore};
use dw_protocol::{HandleKind, HandleStub};
use serde_json::json;

#[test]
fn small_payload_returns_inline_unchanged() {
    let store = HandleStore::new();
    let small = json!({"ok": true, "count": 3});
    let (res, handle) = store.maybe_spill(small.clone(), 1500);
    assert_eq!(res, small);
    assert!(handle.is_none());
    assert!(store.is_empty());
}

#[test]
fn large_50kb_array_spills_under_600_bytes_and_restores_exact() {
    let store = HandleStore::new();
    let big_arr: Vec<_> = (0..650)
        .map(|i| {
            json!({
                "id": i,
                "err": "connection timeout while contacting upstream service",
                "ts": 1_765_000 + i
            })
        })
        .collect();
    let val = serde_json::Value::Array(big_arr);
    let raw_bytes = serde_json::to_string(&val).unwrap().len();
    assert!(raw_bytes > 50_000, "expected >50KB payload, got {raw_bytes}");

    let (spilled, handle_id) = store.maybe_spill(val.clone(), 1500);
    assert!(handle_id.is_some());
    let stub_json = serde_json::to_string(&spilled).unwrap();
    assert!(
        stub_json.len() < 600,
        "stub must be < 600 bytes, got {}: {stub_json}",
        stub_json.len()
    );

    let stub: HandleStub = serde_json::from_value(spilled).unwrap();
    assert!(stub.handle.starts_with("@h:"));
    assert_eq!(stub.kind, HandleKind::JsonArray);
    assert_eq!(stub.rows, Some(650));
    assert_eq!(stub.bytes, raw_bytes);

    let restored = store.get(&stub.handle).expect("handle should exist");
    assert_eq!(restored, val);

    let (slice, total) = store.get_slice_with_total(&stub.handle, 0, 50).unwrap();
    assert_eq!(total, raw_bytes);
    assert_eq!(slice.len(), 50);
}

#[test]
fn ttl_expiry_removes_handle_and_reports_which_handle_expired() {
    let store = HandleStore::with_config(Duration::from_millis(80), 16, 1024 * 1024);
    let stub = store.put(json!({"secret": "val"}));

    assert!(store.get(&stub.handle).is_some());
    thread::sleep(Duration::from_millis(120));

    let err = store.get_checked(&stub.handle).unwrap_err();
    match err {
        HandleError::Expired { handle } => assert_eq!(handle, stub.handle),
        other => panic!("expected Expired, got {other:?}"),
    }
    assert!(store.get(&stub.handle).is_none());
    assert_eq!(store.evict_expired(), 0);
    assert!(store.is_empty());
}

#[test]
fn capacity_cap_evicts_oldest_handle() {
    let store = HandleStore::with_config(Duration::from_secs(60), 2, 1024 * 1024);
    let s1 = store.put(json!({"n": 1}));
    let s2 = store.put(json!({"n": 2}));
    // Touch s1 so s2 becomes least recently used.
    assert!(store.get(&s1.handle).is_some());
    let s3 = store.put(json!({"n": 3}));

    assert_eq!(store.len(), 2);
    assert!(store.get(&s1.handle).is_some());
    assert!(store.get(&s2.handle).is_none());
    assert!(store.get(&s3.handle).is_some());
}
