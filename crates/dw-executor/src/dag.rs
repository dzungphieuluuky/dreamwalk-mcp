//! Declarative DAG wave execution engine with single-pass pointer resolution.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use dw_handles::HandleStore;
use dw_protocol::{ExecBlock, ExecMode, ExecOp, StepStatus, extract_dep_ids};
use serde_json::{Map, Value};
use tokio::task::JoinSet;

use crate::error::ExecError;
use crate::gate::ApprovalGate;
use crate::invoker::ToolInvoker;

const MAX_INLINE_HANDLE_INTERP_BYTES: usize = 64 * 1024;

/// Summary returned after executing an [`ExecBlock`].
#[derive(Debug, Clone)]
pub struct DagRunResult {
    /// Per-op projected outputs (spilled into `@h:<id>` stubs when > `max_inline_bytes`).
    pub outputs: BTreeMap<String, Value>,
    /// Per-op error messages recorded when `fail_fast == false`.
    pub errors: BTreeMap<String, String>,
    /// Any `@h:<id>` handles created during projection spilling.
    pub handles: Vec<String>,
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
    let n = block.ops.len();
    if n == 0 {
        return Ok(DagRunResult {
            outputs: BTreeMap::new(),
            errors: BTreeMap::new(),
            handles: Vec::new(),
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

    // 3. Upfront cycle detection (Kahn's algorithm).
    detect_cycles(&step_ids, &deps)?;

    // 4. Execute in topological waves.
    let mut raw_store: BTreeMap<String, Value> = BTreeMap::new();
    let mut outputs: BTreeMap<String, Value> = BTreeMap::new();
    let mut errors: BTreeMap<String, String> = BTreeMap::new();
    let mut created_handles: Vec<String> = Vec::new();
    let mut completed = vec![false; n];
    let mut done_count = 0usize;

    while done_count < n {
        let ready: Vec<usize> = (0..n)
            .filter(|&i| !completed[i] && deps[i].iter().all(|&d| completed[d]))
            .collect();

        if ready.is_empty() {
            return Err(ExecError::CyclicDependency("unresolved wave".to_owned()));
        }

        // Wave pre-resolution atomicity: resolve ALL ready ops before spawning ANY task.
        let mut prepared: Vec<(usize, String, ExecOp, Value)> = Vec::with_capacity(ready.len());
        let mut prep_failed = false;
        for idx in ready {
            let op = block.ops[idx].clone();
            let step_id = step_ids[idx].clone();
            match resolve_value_for_op(&step_id, &op.a, &block.ctx, &raw_store, handles) {
                Ok(resolved_args) => prepared.push((idx, step_id, op, resolved_args)),
                Err(err) => {
                    if block.fail_fast {
                        return Err(err);
                    }
                    completed[idx] = true;
                    done_count += 1;
                    errors.insert(step_id, err.to_string());
                    prep_failed = true;
                }
            }
        }
        if prepared.is_empty() && prep_failed {
            continue;
        }

        let mut join_set = JoinSet::new();
        for (idx, step_id, op, resolved_args) in prepared {
            let invoker = Arc::clone(&invoker);
            let gate = Arc::clone(&gate);
            let run_id_owned = run_id.to_owned();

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
                    return (idx, step_id, op.pick, Err(err));
                }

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
                        (idx, step_id, op.pick, Ok(raw))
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

        while let Some(res) = join_set.join_next().await {
            match res {
                Ok((idx, step_id, pick, Ok(raw))) => {
                    completed[idx] = true;
                    done_count += 1;
                    raw_store.insert(step_id.clone(), raw.clone());
                    let projected = project_pick(raw, pick.as_deref());
                    let (spilled, maybe_h) = handles.maybe_spill(projected, max_inline_bytes);
                    if let Some(h) = maybe_h {
                        created_handles.push(h);
                    }
                    outputs.insert(step_id, spilled);
                }
                Ok((idx, step_id, _, Err(err))) => {
                    if block.fail_fast {
                        join_set.abort_all();
                        return Err(err);
                    }
                    completed[idx] = true;
                    done_count += 1;
                    errors.insert(step_id, err.to_string());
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
    }

    Ok(DagRunResult {
        outputs,
        errors,
        handles: created_handles,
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
    resolve_value_for_op("op", val, ctx, store, handles)
}

fn resolve_value_for_op(
    op_id: &str,
    val: &Value,
    ctx: &BTreeMap<String, Value>,
    store: &BTreeMap<String, Value>,
    handles: &HandleStore,
) -> Result<Value, ExecError> {
    match val {
        Value::String(s) => resolve_string(op_id, s, ctx, store, handles),
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(resolve_value_for_op(op_id, item, ctx, store, handles)?);
            }
            Ok(Value::Array(out))
        }
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), resolve_value_for_op(op_id, v, ctx, store, handles)?);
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
) -> Result<Value, ExecError> {
    // 1. Exact handle reference: "@h:xxxxxx"
    if is_exact_handle(s) {
        return Ok(handles.get_checked(s)?);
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
