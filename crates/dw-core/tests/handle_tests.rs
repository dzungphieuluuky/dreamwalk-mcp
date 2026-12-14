use std::collections::BTreeSet;
use std::thread;
use std::time::Duration;

use dw_core::handles::{HandleError, HandleStore};
use dw_core::protocol::{HandleKind, HandleStub};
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

#[test]
fn compact_and_spill_no_false_positive_handle_and_400_row_stats_banner() {
    let store = HandleStore::new();
    let keep = BTreeSet::new();

    // Small JSON with a legitimate "handle" field must NOT report a spill handle.
    let social = json!({"user": "alice", "handle": "@alice"});
    let res = store.compact_and_spill(&social, &keep, 1500);
    assert_eq!(res.handle, None);
    assert!(res.text.contains("@alice"));

    // 400-row issue array spills to @h:<id> with explicit banner + stats + 3 TOON rows.
    let issues: Vec<_> = (1..=400)
        .map(|i| {
            json!({
                "id": i,
                "state": if i % 10 == 0 { "closed" } else { "open" },
                "score": (i as f64) / 400.0,
                "title": format!("Issue number {i}")
            })
        })
        .collect();
    let raw = serde_json::Value::Array(issues);
    let spilled = store.compact_and_spill(&raw, &keep, 500);
    let handle = spilled.handle.expect("expected spill handle");
    assert!(spilled.text.contains("[3 of 400 rows"));
    assert!(spilled.text.contains("stats:"));
    assert!(spilled.text.contains("state={closed:40,open:360}"));
    assert!(spilled.text.contains(&format!("FULL -> {handle}")));
    assert!(spilled.text.contains("[3]{"));

    let restored = store.get(&handle).unwrap();
    assert_eq!(restored, raw);
}

#[test]
fn identical_spilled_payloads_reuse_handle_and_do_not_double_total_bytes() {
    let store = HandleStore::new();
    let keep = BTreeSet::new();
    let payload = json!({"blob": "A".repeat(4_000)});

    let first = store.compact_and_spill(&payload, &keep, 500);
    let h1 = first.handle.expect("first spill handle");
    let bytes_after_first = store.total_bytes();

    let second = store.compact_and_spill(&payload, &keep, 500);
    let h2 = second.handle.expect("second spill handle");

    assert_eq!(h1, h2);
    assert_eq!(store.len(), 1);
    assert_eq!(store.total_bytes(), bytes_after_first);
}

#[test]
fn lz4_store_holds_50x_500kb_payloads_under_4mb_and_restores_exact() {
    let store = HandleStore::new();
    let mut last_handle = String::new();
    let mut last_val = serde_json::Value::Null;

    for i in 0..50 {
        let rows: Vec<_> = (0..3_500)
            .map(|r| {
                json!({
                    "batch": i,
                    "row": r,
                    "status": "open",
                    "msg": "repeated log message for compression efficiency verification"
                })
            })
            .collect();
        let val = serde_json::Value::Array(rows);
        let stub = store.put(val.clone());
        if i == 49 {
            last_handle = stub.handle;
            last_val = val;
        }
    }

    assert_eq!(store.len(), 50);
    assert!(
        store.total_bytes() < 4 * 1024 * 1024,
        "expected < 4MB compressed RAM, got {} bytes",
        store.total_bytes()
    );
    assert_eq!(store.get_checked(&last_handle).unwrap(), last_val);
}
