//! Declarative DAG wave execution engine with single-pass pointer resolution.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;

use crate::handles::compact::unwrap_mcp_envelope;
use crate::handles::{DeltaCache, DeltaResult, HandleStore, canonical_call_hash};
use crate::protocol::{ExecBlock, ExecMode, ExecOp, RiskTier, StepStatus, extract_dep_ids};
use serde_json::{Map, Value};
use tokio::task::JoinSet;

use super::error::ExecError;
use super::gate::ApprovalGate;
use super::invoker::ToolInvoker;

const MAX_INLINE_HANDLE_INTERP_BYTES: usize = 64 * 1024;

/// Summary returned after executing an [`ExecBlock`].
#[derive(Debug, Clone)]
pub struct DagRunResult {
    /// Per-op projected outputs (spilled into `@h:<id>` stubs when > `max_inline_bytes`).
    pub outputs: BTreeMap<String, Value>,
    /// Per-op LLM-facing compact text (`TOON`, `@base=`, `unchanged:`, `diff()`, or banner+preview).
    pub compact_outputs: BTreeMap<String, String>,
    /// Per-op error messages recorded when `fail_fast == false`.
    pub errors: BTreeMap<String, String>,
    /// Any `@h:<id>` handles created during projection spilling or delta referencing.
    pub handles: Vec<String>,
    /// Aggregate raw projected bytes across all ops.
    pub raw_bytes: usize,
    /// Aggregate compact bytes across all ops.
    pub compact_bytes: usize,
    /// Ordered step IDs as declared in the block.
    pub step_order: Vec<String>,
}

impl DagRunResult {
    /// Render all step outputs into the canonical `dw-out` multi-step format.
    pub fn to_dw_out(&self) -> String {
        let mut sections = Vec::new();
        for sid in &self.step_order {
            if let Some(txt) = self.compact_outputs.get(sid) {
                sections.push(format!("# {sid}:\n{txt}"));
            } else if let Some(err) = self.errors.get(sid) {
                sections.push(format!("# {sid} (error):\n{err}"));
            }
        }
        sections.join("\n")
    }
}

/// Execute an [`ExecBlock`] through the topological wave scheduler.
pub async fn execute_dag(
    run_id: &str,
    block: &ExecBlock,
    invoker: Arc<dyn ToolInvoker>,
    gate: Arc<ApprovalGate>,
    handles: &HandleStore,
    auto_read: bool,
    max_inline_bytes: usize,
) -> Result<DagRunResult, ExecError> {
    execute_dag_with_delta(
        run_id,
        block,
        invoker,
        gate,
        handles,
        None,
        auto_read,
        max_inline_bytes,
    )
    .await
}

/// Execute an [`ExecBlock`] with an optional session-scoped [`DeltaCache`] for
/// cross-turn `unchanged:` / `diff()` compaction.
#[allow(clippy::too_many_arguments)]
pub async fn execute_dag_with_delta(
    run_id: &str,
    block: &ExecBlock,
    invoker: Arc<dyn ToolInvoker>,
    gate: Arc<ApprovalGate>,
    handles: &HandleStore,
    delta: Option<(&DeltaCache, &str)>,
    auto_read: bool,
    max_inline_bytes: usize,
) -> Result<DagRunResult, ExecError> {
    let n = block.ops.len();
    if n == 0 {
        return Ok(DagRunResult {
            outputs: BTreeMap::new(),
            compact_outputs: BTreeMap::new(),
            errors: BTreeMap::new(),
            handles: Vec::new(),
            raw_bytes: 0,
            compact_bytes: 0,
            step_order: Vec::new(),
        });
    }

    // 1. Assign canonical step IDs and reject duplicate user-supplied IDs upfront.
    let mut step_ids = Vec::with_capacity(n);
    let mut id_to_idx = BTreeMap::new();
    for (idx, op) in block.ops.iter().enumerate() {
        let sid = op.id.clone().unwrap_or_else(|| format!("op_{idx}"));
        if id_to_idx.insert(sid.clone(), idx).is_some() {
            return Err(ExecError::DuplicateOpId(sid));
        }
        step_ids.push(sid);
    }

    // 2. Validate dependencies upfront across ALL modes (Dag, Seq, Par).
    let mut deps: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); n];
    for (idx, op) in block.ops.iter().enumerate() {
        for dep_id in extract_dep_ids(&op.a) {
            let Some(&dep_idx) = id_to_idx.get(&dep_id) else {
                return Err(ExecError::UnknownDependency {
                    op_id: step_ids[idx].clone(),
                    dep_id,
                });
            };
            if dep_idx == idx {
                return Err(ExecError::CyclicDependency(step_ids[idx].clone()));
            }
            if block.mode == ExecMode::Dag {
                deps[idx].insert(dep_idx);
            }
        }
    }
    if block.mode == ExecMode::Seq {
        for (idx, dep) in deps.iter_mut().enumerate().skip(1) {
            dep.insert(idx - 1);
        }
    }

    // 3. Upfront cycle detection (Kahn's algorithm) + reverse adjacency list + refcounts.
    detect_cycles(&step_ids, &deps)?;
    let mut in_degree: Vec<usize> = deps.iter().map(BTreeSet::len).collect();
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); n];
    for (idx, op_deps) in deps.iter().enumerate() {
        for &d in op_deps {
            dependents[d].push(idx);
        }
    }
    let mut unconsumed_refs: Vec<usize> = dependents.iter().map(Vec::len).collect();

    // 4. Event-driven topological JoinSet loop (zero wave barrier).
    let mut raw_store: BTreeMap<String, Value> = BTreeMap::new();
    let mut outputs: BTreeMap<String, Value> = BTreeMap::new();
    let mut compact_outputs: BTreeMap<String, String> = BTreeMap::new();
    let mut errors: BTreeMap<String, String> = BTreeMap::new();
    let mut created_handles: Vec<String> = Vec::new();
    let mut raw_bytes = 0usize;
    let mut compact_bytes = 0usize;
    let mut ready_queue: VecDeque<usize> = (0..n).filter(|&i| in_degree[i] == 0).collect();
    let mut join_set = JoinSet::new();

    loop {
        // Atomically pre-resolve all currently ready ops before spawning any of them.
        let mut batch: Vec<(usize, String, ExecOp, Value)> = Vec::with_capacity(ready_queue.len());
        while let Some(idx) = ready_queue.pop_front() {
            let op = block.ops[idx].clone();
            let step_id = step_ids[idx].clone();
            match resolve_value_for_op(
                &step_id,
                &op.a,
                &block.ctx,
                &raw_store,
                handles,
                !matches!(op.op.as_str(), "mem.grep" | "mem.slice"),
            ) {
                Ok(resolved_args) => {
                    for &dep_idx in &deps[idx] {
                        unconsumed_refs[dep_idx] = unconsumed_refs[dep_idx].saturating_sub(1);
                        if unconsumed_refs[dep_idx] == 0 {
                            raw_store.remove(&step_ids[dep_idx]);
                        }
                    }
                    batch.push((idx, step_id, op, resolved_args));
                }
                Err(err) => {
                    if block.fail_fast {
                        join_set.abort_all();
                        return Err(err);
                    }
                    errors.insert(step_id, err.to_string());
                    for &dep_of_idx in &dependents[idx] {
                        in_degree[dep_of_idx] -= 1;
                        if in_degree[dep_of_idx] == 0 {
                            ready_queue.push_back(dep_of_idx);
                        }
                    }
                }
            }
        }

        for (idx, step_id, op, resolved_args) in batch {
            let invoker = Arc::clone(&invoker);
            let gate = Arc::clone(&gate);
            let run_id_owned = run_id.to_owned();
            let has_delta = delta.is_some();

            join_set.spawn(async move {
                let tier = invoker.risk_tier(&op.op);
                if let Err(err) = gate
                    .check_approval(
                        &run_id_owned,
                        &step_id,
                        &op.op,
                        tier,
                        &resolved_args,
                        auto_read,
                    )
                    .await
                {
                    return (idx, step_id, None, tier, op.pick, Err(err));
                }

                let call_hash = if has_delta && tier == RiskTier::ReadOnly && op.pick.is_none() {
                    Some(canonical_call_hash(&op.op, &resolved_args))
                } else {
                    None
                };

                match invoker.call_tool(&op.op, resolved_args).await {
                    Ok(raw) => {
                        gate.emit_state(
                            &run_id_owned,
                            &step_id,
                            &op.op,
                            tier,
                            StepStatus::Completed,
                            None,
                            None,
                        )
                        .await;
                        (idx, step_id, call_hash, tier, op.pick, Ok(raw))
                    }
                    Err(msg) => {
                        gate.emit_state(
                            &run_id_owned,
                            &step_id,
                            &op.op,
                            tier,
                            StepStatus::Failed,
                            None,
                            Some(msg.clone()),
                        )
                        .await;
                        (
                            idx,
                            step_id.clone(),
                            call_hash,
                            tier,
                            op.pick,
                            Err(ExecError::ToolFailed {
                                step_id,
                                op: op.op,
                                message: msg,
                            }),
                        )
                    }
                }
            });
        }

        let Some(res) = join_set.join_next().await else {
            if ready_queue.is_empty() {
                break;
            }
            continue;
        };

        match res {
            Ok((idx, step_id, call_hash, tier, pick, Ok(raw_envelope))) => {
                // Invariant 1: unwrap MCP envelope and store in raw_store ONLY if downstream ops need it.
                let raw = unwrap_mcp_envelope(raw_envelope);
                if unconsumed_refs[idx] > 0 {
                    raw_store.insert(step_id.clone(), raw.clone());
                }

                let projected = project_pick(raw.clone(), pick.as_deref());

                if pick.as_deref() == Some(&[]) {
                    let txt = "{\"ok\":1}".to_owned();
                    raw_bytes += txt.len();
                    compact_bytes += txt.len();
                    outputs.insert(step_id.clone(), serde_json::json!({"ok": 1}));
                    compact_outputs.insert(step_id, txt);
                } else {
                    let keep_keys: BTreeSet<String> = pick
                        .as_deref()
                        .unwrap_or(&[])
                        .iter()
                        .flat_map(|p| p.split('.').map(str::to_owned))
                        .collect();

                    let mut handled_delta = false;
                    if tier == RiskTier::ReadOnly
                        && pick.is_none()
                        && let (Some((cache, session_id)), Some(ch)) = (delta, call_hash)
                    {
                        match cache.check_and_update_hashed(
                            session_id,
                            ch,
                            &raw,
                            true,
                            None,
                            handles,
                        ) {
                            DeltaResult::Unchanged { handle } => {
                                let txt = format!("unchanged:{handle}");
                                raw_bytes +=
                                    serde_json::to_string(&raw).map(|s| s.len()).unwrap_or(0);
                                compact_bytes += txt.len();
                                outputs.insert(step_id.clone(), serde_json::json!({"handle": handle}));
                                created_handles.push(handle);
                                compact_outputs.insert(step_id.clone(), txt);
                                handled_delta = true;
                            }
                            DeltaResult::UnifiedDiff {
                                from_handle,
                                to_handle,
                                patch,
                            } => {
                                let txt = format!("diff({from_handle} -> {to_handle}):\n{patch}");
                                raw_bytes +=
                                    serde_json::to_string(&raw).map(|s| s.len()).unwrap_or(0);
                                compact_bytes += txt.len();
                                outputs.insert(step_id.clone(), serde_json::json!({"handle": to_handle}));
                                created_handles.push(to_handle);
                                compact_outputs.insert(step_id.clone(), txt);
                                handled_delta = true;
                            }
                            DeltaResult::Full => {}
                        }
                    }

                    if !handled_delta {
                        let compact =
                            handles.compact_and_spill(&projected, &keep_keys, max_inline_bytes);
                        raw_bytes += compact.raw_bytes;
                        compact_bytes += compact.compact_bytes;
                        if let Some(h) = compact.handle {
                            outputs.insert(step_id.clone(), serde_json::json!({"handle": h}));
                            created_handles.push(h);
                        } else {
                            outputs.insert(step_id.clone(), projected);
                        }
                        compact_outputs.insert(step_id, compact.text);
                    }
                }

                for &dep_of_idx in &dependents[idx] {
                    in_degree[dep_of_idx] -= 1;
                    if in_degree[dep_of_idx] == 0 {
                        ready_queue.push_back(dep_of_idx);
                    }
                }
            }
            Ok((idx, step_id, _, _, _, Err(err))) => {
                if block.fail_fast {
                    join_set.abort_all();
                    return Err(err);
                }
                errors.insert(step_id, err.to_string());
                for &dep_of_idx in &dependents[idx] {
                    in_degree[dep_of_idx] -= 1;
                    if in_degree[dep_of_idx] == 0 {
                        ready_queue.push_back(dep_of_idx);
                    }
                }
            }
            Err(join_err) => {
                let err = ExecError::ToolFailed {
                    step_id: "unknown".to_owned(),
                    op: "unknown".to_owned(),
                    message: format!("task panicked: {join_err}"),
                };
                if block.fail_fast {
                    join_set.abort_all();
                    return Err(err);
                }
            }
        }
    }

    Ok(DagRunResult {
        outputs,
        compact_outputs,
        errors,
        handles: created_handles,
        raw_bytes,
        compact_bytes,
        step_order: step_ids,
    })
}

/// Single-pass pointer resolver.
///
/// Substituted values are **never** re-scanned for `@h:`, `@c.`, or `$id.` tokens,
/// preventing second-order pointer injection from untrusted tool outputs.
pub fn resolve_value(
    val: &Value,
    ctx: &BTreeMap<String, Value>,
    store: &BTreeMap<String, Value>,
    handles: &HandleStore,
) -> Result<Value, ExecError> {
    resolve_value_for_op("op", val, ctx, store, handles, true)
}

fn resolve_value_for_op(
    op_id: &str,
    val: &Value,
    ctx: &BTreeMap<String, Value>,
    store: &BTreeMap<String, Value>,
    handles: &HandleStore,
    deref_handles: bool,
) -> Result<Value, ExecError> {
    match val {
        Value::String(s) => resolve_string(op_id, s, ctx, store, handles, deref_handles),
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(resolve_value_for_op(
                    op_id,
                    item,
                    ctx,
                    store,
                    handles,
                    deref_handles,
                )?);
            }
            Ok(Value::Array(out))
        }
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(
                    k.clone(),
                    resolve_value_for_op(op_id, v, ctx, store, handles, deref_handles)?,
                );
            }
            Ok(Value::Object(out))
        }
        other => Ok(other.clone()),
    }
}

/// Project `val` using `pick[]`.
///
/// - `None` -> keep full value
/// - `Some(&[])` -> `{"ok": 1}` (pipe-only suppression)
/// - `Some(fields)` -> extract dotted paths on objects/arrays, or return primitive as-is
pub fn project_pick(val: Value, pick: Option<&[String]>) -> Value {
    let Some(fields) = pick else {
        return val;
    };
    if fields.is_empty() {
        return serde_json::json!({"ok": 1});
    }

    match val {
        Value::Object(_) => pick_object(&val, fields),
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .map(|item| match item {
                    Value::Object(_) => pick_object(&item, fields),
                    primitive => primitive,
                })
                .collect(),
        ),
        primitive => primitive,
    }
}

fn pick_object(obj: &Value, fields: &[String]) -> Value {
    let mut out = Map::new();
    for field in fields {
        if let Some(found) = lookup_dotted(obj, field) {
            out.insert(field.clone(), found.clone());
        }
    }
    Value::Object(out)
}

fn resolve_string(
    op_id: &str,
    s: &str,
    ctx: &BTreeMap<String, Value>,
    store: &BTreeMap<String, Value>,
    handles: &HandleStore,
    deref_handles: bool,
) -> Result<Value, ExecError> {
    // 1. Exact handle reference: "@h:xxxxxx"
    if deref_handles && is_exact_handle(s) {
        return Ok(handles.get_checked(s)?);
    }
    if !deref_handles && is_exact_handle(s) {
        return Ok(Value::String(s.to_owned()));
    }

    // 2. Exact context reference: "@c.<path>"
    if let Some(path) = s.strip_prefix("@c.")
        && is_simple_path(path)
    {
        return lookup_map_path(ctx, path)
            .cloned()
            .ok_or_else(|| ExecError::UnresolvedReference {
                op_id: op_id.to_owned(),
                reference: s.to_owned(),
            });
    }

    // 3. Exact step output reference: "$<id>.<path>"
    if let Some(rest) = s.strip_prefix('$')
        && let Some((id, path)) = rest.split_once('.')
        && is_valid_id(id)
        && is_simple_path(path)
    {
        let step_val = store.get(id).ok_or_else(|| ExecError::UnresolvedReference {
            op_id: op_id.to_owned(),
            reference: s.to_owned(),
        })?;
        return lookup_dotted(step_val, path)
            .cloned()
            .ok_or_else(|| ExecError::UnresolvedReference {
                op_id: op_id.to_owned(),
                reference: s.to_owned(),
            });
    }

    // 4. Single-pass substring interpolation (never re-scans substituted text).
    interpolate_string(op_id, s, ctx, store, handles)
}

fn interpolate_string(
    op_id: &str,
    s: &str,
    ctx: &BTreeMap<String, Value>,
    store: &BTreeMap<String, Value>,
    handles: &HandleStore,
) -> Result<Value, ExecError> {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut total_handle_bytes = 0usize;
    let mut i = 0;

    while i < bytes.len() {
        if s[i..].starts_with("@h:") {
            let start = i + 3;
            let mut end = start;
            while end < bytes.len() && bytes[end].is_ascii_hexdigit() {
                end += 1;
            }
            if end > start {
                let handle = &s[i..end];
                let val = handles.get_checked(handle)?;
                let rendered = stringify_value(&val);
                total_handle_bytes = total_handle_bytes.saturating_add(rendered.len());
                if total_handle_bytes > MAX_INLINE_HANDLE_INTERP_BYTES
                    || out.len().saturating_add(rendered.len()) > MAX_INLINE_HANDLE_INTERP_BYTES
                {
                    return Err(ExecError::HandleInterpolationTooLarge {
                        handle: handle.to_owned(),
                        bytes: total_handle_bytes,
                    });
                }
                out.push_str(&rendered);
                i = end;
                continue;
            }
        }

        if s[i..].starts_with("@c.") {
            let path_start = i + 3;
            let path_end = scan_path_end(bytes, path_start);
            if path_end > path_start {
                let path = &s[path_start..path_end];
                let found =
                    lookup_map_path(ctx, path).ok_or_else(|| ExecError::UnresolvedReference {
                        op_id: op_id.to_owned(),
                        reference: s[i..path_end].to_owned(),
                    })?;
                out.push_str(&stringify_value(found));
                i = path_end;
                continue;
            }
        }

        if bytes[i] == b'$' {
            let id_start = i + 1;
            if id_start < bytes.len() && is_id_start(bytes[id_start]) {
                let mut dot = id_start + 1;
                while dot < bytes.len() && is_id_continue(bytes[dot]) {
                    dot += 1;
                }
                if dot + 1 < bytes.len() && bytes[dot] == b'.' && is_path_char(bytes[dot + 1]) {
                    let id = &s[id_start..dot];
                    let path_end = scan_path_end(bytes, dot + 1);
                    let path = &s[dot + 1..path_end];
                    let step_val = store.get(id).ok_or_else(|| ExecError::UnresolvedReference {
                        op_id: op_id.to_owned(),
                        reference: s[i..path_end].to_owned(),
                    })?;
                    let found = lookup_dotted(step_val, path).ok_or_else(|| {
                        ExecError::UnresolvedReference {
                            op_id: op_id.to_owned(),
                            reference: s[i..path_end].to_owned(),
                        }
                    })?;
                    out.push_str(&stringify_value(found));
                    i = path_end;
                    continue;
                }
            }
        }

        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    Ok(Value::String(out))
}

fn stringify_value(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn lookup_map_path<'a>(map: &'a BTreeMap<String, Value>, path: &str) -> Option<&'a Value> {
    let mut parts = path.split('.');
    let first = parts.next()?;
    let mut cur = map.get(first)?;
    for part in parts {
        cur = cur.get(part)?;
    }
    Some(cur)
}

fn lookup_dotted<'a>(mut val: &'a Value, path: &str) -> Option<&'a Value> {
    for part in path.split('.') {
        if let Ok(idx) = part.parse::<usize>()
            && let Some(arr_val) = val.as_array().and_then(|a| a.get(idx))
        {
            val = arr_val;
            continue;
        }
        val = val.get(part)?;
    }
    Some(val)
}

fn detect_cycles(step_ids: &[String], deps: &[BTreeSet<usize>]) -> Result<(), ExecError> {
    let n = step_ids.len();
    let mut in_deg: Vec<usize> = deps.iter().map(BTreeSet::len).collect();
    let mut rev: Vec<Vec<usize>> = vec![Vec::new(); n];
    for (node, node_deps) in deps.iter().enumerate() {
        for &d in node_deps {
            rev[d].push(node);
        }
    }

    let mut queue: Vec<usize> = (0..n).filter(|&i| in_deg[i] == 0).collect();
    let mut visited = 0usize;
    while let Some(u) = queue.pop() {
        visited += 1;
        for &v in &rev[u] {
            in_deg[v] -= 1;
            if in_deg[v] == 0 {
                queue.push(v);
            }
        }
    }

    if visited != n {
        let stuck = (0..n)
            .find(|&i| in_deg[i] > 0)
            .map(|i| step_ids[i].clone())
            .unwrap_or_else(|| "dag".to_owned());
        return Err(ExecError::CyclicDependency(stuck));
    }
    Ok(())
}

fn is_exact_handle(s: &str) -> bool {
    let Some(hex) = s.strip_prefix("@h:") else {
        return false;
    };
    !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty() && is_id_start(bytes[0]) && bytes[1..].iter().all(|&b| is_id_continue(b))
}

fn is_simple_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('.')
        && !path.ends_with('.')
        && path.bytes().all(|b| is_path_char(b) || b == b'.')
}

fn scan_path_end(bytes: &[u8], start: usize) -> usize {
    let mut end = start;
    while end < bytes.len() && (is_path_char(bytes[end]) || bytes[end] == b'.') {
        if bytes[end] == b'.' && (end + 1 >= bytes.len() || !is_path_char(bytes[end + 1])) {
            break;
        }
        end += 1;
    }
    end
}

fn is_id_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

fn is_id_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_path_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
