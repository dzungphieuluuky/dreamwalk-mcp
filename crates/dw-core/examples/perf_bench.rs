//! Release-mode proof harness verifying memory compression, PTC pool latency,
//! compaction throughput, and artifact sizes.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use dw_core::executor::{ApprovalGate, ToolInvoker, execute_ptc};
use dw_core::handles::{DeltaCache, HandleStore};
use dw_core::protocol::{PtcBlock, RiskTier};
use serde_json::{Value, json};
use tokio::sync::mpsc;

struct NoopInvoker;

#[async_trait]
impl ToolInvoker for NoopInvoker {
    fn risk_tier(&self, _op: &str) -> RiskTier {
        RiskTier::ReadOnly
    }
    async fn call_tool(&self, _op: &str, args: Value) -> Result<Value, String> {
        Ok(args)
    }
}

fn read_vm_rss_kb() -> usize {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("VmRSS:"))
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|n| n.parse::<usize>().ok())
        })
        .unwrap_or(0)
}

#[tokio::main]
async fn main() {
    // 1. Memory (RSS): 100x ~512 KB JSON payloads into HandleStore + DeltaCache
    let rss_before_kb = read_vm_rss_kb();
    let store = HandleStore::with_config(
        std::time::Duration::from_secs(1800),
        256,
        128 * 1024 * 1024,
    );
    let delta = DeltaCache::new();
    let mut raw_total_bytes = 0usize;

    for i in 0..100 {
        let rows: Vec<Value> = (0..3_500)
            .map(|r| {
                json!({
                    "batch": i,
                    "row": r,
                    "status": if r % 5 == 0 { "closed" } else { "open" },
                    "msg": "repeated diagnostic payload line for LZ4 memory benchmark"
                })
            })
            .collect();
        let val = Value::Array(rows);
        raw_total_bytes += serde_json::to_string(&val).unwrap().len();
        let stub = store.put(val.clone());
        delta.check_and_update(
            "bench",
            "gh.list",
            &json!({"page": i}),
            &val,
            true,
            Some(&stub.handle),
            &store,
        );
    }
    let rss_after_kb = read_vm_rss_kb();
    let rss_delta_mb = (rss_after_kb.saturating_sub(rss_before_kb)) as f64 / 1024.0;
    let raw_mb = raw_total_bytes as f64 / (1024.0 * 1024.0);
    let comp_mb = store.total_bytes() as f64 / (1024.0 * 1024.0);
    let mem_ratio = raw_mb / comp_mb.max(0.001);

    // 2. PTC Latency: 500x `return 1 + 1;` through pre-warmed PtcPool
    let (tx, _rx) = mpsc::channel(16);
    let gate = Arc::new(ApprovalGate::new(tx));
    let invoker: Arc<dyn ToolInvoker> = Arc::new(NoopInvoker);
    let ptc_handles = HandleStore::new();
    let block = PtcBlock {
        timeout_ms: 2000,
        code: "return 1 + 1;".to_owned(),
    };

    // Warm up pool
    let _ = execute_ptc(
        "warmup",
        &block,
        &[],
        Arc::clone(&invoker),
        Arc::clone(&gate),
        &ptc_handles,
        true,
        1500,
    )
    .await
    .unwrap();

    let mut latencies_us = Vec::with_capacity(500);
    for i in 0..500 {
        let t0 = Instant::now();
        let res = execute_ptc(
            &format!("p_{i}"),
            &block,
            &[],
            Arc::clone(&invoker),
            Arc::clone(&gate),
            &ptc_handles,
            true,
            1500,
        )
        .await
        .unwrap();
        assert_eq!(res.output, json!(2));
        latencies_us.push(t0.elapsed().as_micros());
    }
    latencies_us.sort_unstable();
    let p50_us = latencies_us[latencies_us.len() / 2];
    let p99_us = latencies_us[(latencies_us.len() * 99) / 100];

    // 3. Compaction Throughput: 1,000x GitHub 25-issue fixture
    let gh_issues: Value = Value::Array(
        (1..=25)
            .map(|i| {
                json!({
                    "number": 100 + i,
                    "state": if i % 5 == 0 { "closed" } else { "open" },
                    "title": format!("Fix memory leak #{i}"),
                    "node_id": format!("MDU6{i:06}"),
                    "gravatar_id": "",
                    "html_url": format!("https://github.com/acme/core/issues/{}", 100 + i),
                    "events_url": "https://api.github.com/events",
                    "milestone": null
                })
            })
            .collect(),
    );
    let keep = BTreeSet::new();
    let c_store = HandleStore::new();
    let t_cmp = Instant::now();
    for _ in 0..1_000 {
        let _ = c_store.compact_and_spill(&gh_issues, &keep, 8_000);
    }
    let cmp_us_per_op = t_cmp.elapsed().as_micros() as f64 / 1_000.0;

    // 4. Artifact sizes
    let daemon_mb = std::fs::metadata("target/release/dreamwalk-daemon")
        .map(|m| format!("{:.2} MB", m.len() as f64 / (1024.0 * 1024.0)))
        .unwrap_or_else(|_| "n/a".to_owned());
    let wasm_kb = std::fs::metadata("extension/dist/wasm/dw_wasm_bg.wasm")
        .map(|m| format!("{:.1} KB", m.len() as f64 / 1024.0))
        .unwrap_or_else(|_| "n/a".to_owned());

    println!("\n| Metric | Result |");
    println!("| --- | --- |");
    println!("| Raw 100x512KB Input | {raw_mb:.2} MB |");
    println!("| Compressed HandleStore | {comp_mb:.2} MB ({mem_ratio:.1}x smaller) |");
    println!("| Process VmRSS Delta | {rss_delta_mb:.2} MB |");
    println!("| PTC Pool Latency (500 runs) | p50 = {p50_us} µs, p99 = {p99_us} µs |");
    println!("| Compaction Throughput (1000x) | {cmp_us_per_op:.1} µs/op |");
    println!("| dreamwalk-daemon (release) | {daemon_mb} |");
    println!("| dw_wasm_bg.wasm (release) | {wasm_kb} |");
}
