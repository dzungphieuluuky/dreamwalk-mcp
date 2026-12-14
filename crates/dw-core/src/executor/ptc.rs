//! Sandboxed `rquickjs` (`QuickJS-NG`) async Programmatic Tool Calling (PTC) engine
//! backed by a persistent pre-warmed worker pool.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use cpu_time::ThreadTime;
use crate::handles::HandleStore;
use crate::protocol::{PtcBlock, StepStatus};
use rquickjs::prelude::{Async, Func, Rest};
use rquickjs::{
    AsyncContext, AsyncRuntime, CatchResultExt, Ctx, Object, Promise, Type, Value as JsValue,
};
use serde_json::{Map, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use super::error::ExecError;
use super::gate::ApprovalGate;
use super::invoker::ToolInvoker;

const MAX_STACK_BYTES: usize = 256 * 1024;
const MAX_HEAP_BYTES: usize = 32 * 1024 * 1024;
const MAX_EMIT_ITEMS: usize = 1024;
const MAX_JSON_DEPTH: usize = 64;
const POOL_WORKERS: usize = 2;
const WORKER_QUEUE_CAP: usize = 16;

/// Tool descriptor exposed to the PTC sandbox (`tools.<js_ident>` -> `op_alias`).
#[derive(Debug, Clone)]
pub struct PtcToolDef {
    pub alias: String,
    pub js_ident: String,
}

/// Summary returned after executing a [`PtcBlock`].
#[derive(Debug, Clone)]
pub struct PtcRunResult {
    /// Emitted values (spilled into `@h:<id>` if total exceeds `max_inline_bytes`).
    pub output: Value,
    /// Compact LLM-facing `dw-out` text.
    pub compact_text: String,
    /// Captured `console.log` lines.
    pub logs: Vec<String>,
    /// Any `@h:<id>` handles created during output spilling.
    pub handles: Vec<String>,
    /// Raw JSON byte length before compaction.
    pub raw_bytes: usize,
    /// Compact text byte length.
    pub compact_bytes: usize,
}

impl PtcRunResult {
    /// Format PTC result + optional logs into `dw-out`.
    pub fn to_dw_out(&self) -> String {
        if self.logs.is_empty() {
            self.compact_text.clone()
        } else {
            format!("{}\n# logs:\n{}", self.compact_text, self.logs.join("\n"))
        }
    }
}

struct PtcJob {
    run_id: String,
    block: PtcBlock,
    tool_defs: Vec<PtcToolDef>,
    invoker: Arc<dyn ToolInvoker>,
    gate: Arc<ApprovalGate>,
    handles: HandleStore,
    auto_read: bool,
    max_inline_bytes: usize,
    cancel_token: CancellationToken,
    cancel_flag: Arc<AtomicBool>,
    reply: oneshot::Sender<Result<PtcRunResult, ExecError>>,
}

struct PtcPool {
    workers: Vec<mpsc::Sender<PtcJob>>,
    next: AtomicUsize,
}

static PTC_POOL: OnceLock<PtcPool> = OnceLock::new();

fn ptc_pool() -> &'static PtcPool {
    PTC_POOL.get_or_init(|| {
        let mut workers = Vec::with_capacity(POOL_WORKERS);
        for id in 0..POOL_WORKERS {
            let (tx, mut rx) = mpsc::channel::<PtcJob>(WORKER_QUEUE_CAP);
            std::thread::Builder::new()
                .name(format!("dw-ptc-{id}"))
                .spawn(move || {
                    let tokio_rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .expect("failed to build PTC worker tokio runtime");

                    tokio_rt.block_on(async move {
                        let mut js_rt = create_warm_runtime().await;
                        while let Some(job) = rx.recv().await {
                            let (res, poisoned) = run_job_on_runtime(&js_rt, &job).await;
                            let _ = job.reply.send(res);
                            if poisoned {
                                drop(js_rt);
                                js_rt = create_warm_runtime().await;
                            }
                        }
                    });
                })
                .expect("failed to spawn PTC worker thread");
            workers.push(tx);
        }
        PtcPool {
            workers,
            next: AtomicUsize::new(0),
        }
    })
}

async fn create_warm_runtime() -> AsyncRuntime {
    let rt = AsyncRuntime::new().expect("failed to create rquickjs AsyncRuntime");
    rt.set_max_stack_size(MAX_STACK_BYTES).await;
    rt.set_memory_limit(MAX_HEAP_BYTES).await;
    rt
}

/// Drop guard that cancels the PTC worker job if the caller's future is dropped.
struct PtcDropCancel {
    token: CancellationToken,
    flag: Arc<AtomicBool>,
}

impl Drop for PtcDropCancel {
    fn drop(&mut self) {
        self.flag.store(true, Ordering::SeqCst);
        self.token.cancel();
    }
}

/// Execute a [`PtcBlock`] on the pre-warmed `rquickjs` worker pool with mandatory
/// stack, memory, OS thread CPU-time interrupt limits, and cancellation support.
#[allow(clippy::too_many_arguments)]
pub async fn execute_ptc(
    run_id: &str,
    block: &PtcBlock,
    tool_defs: &[PtcToolDef],
    invoker: Arc<dyn ToolInvoker>,
    gate: Arc<ApprovalGate>,
    handles: &HandleStore,
    auto_read: bool,
    max_inline_bytes: usize,
) -> Result<PtcRunResult, ExecError> {
    let cancel_token = CancellationToken::new();
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let _drop_guard = PtcDropCancel {
        token: cancel_token.clone(),
        flag: Arc::clone(&cancel_flag),
    };

    let (reply_tx, reply_rx) = oneshot::channel();
    let job = PtcJob {
        run_id: run_id.to_owned(),
        block: block.clone(),
        tool_defs: tool_defs.to_vec(),
        invoker,
        gate,
        handles: handles.clone(),
        auto_read,
        max_inline_bytes,
        cancel_token,
        cancel_flag,
        reply: reply_tx,
    };

    let pool = ptc_pool();
    let idx = pool.next.fetch_add(1, Ordering::Relaxed) % pool.workers.len();
    pool.workers[idx]
        .send(job)
        .await
        .map_err(|_| ExecError::JsError("ptc worker pool closed".to_owned()))?;

    reply_rx
        .await
        .map_err(|_| ExecError::JsError("ptc worker dropped reply".to_owned()))?
}

async fn run_job_on_runtime(
    rt: &AsyncRuntime,
    job: &PtcJob,
) -> (Result<PtcRunResult, ExecError>, bool) {
    if job.cancel_flag.load(Ordering::Relaxed) || job.gate.is_cancelled(&job.run_id) {
        return (
            Err(ExecError::ApprovalCancelled {
                step_id: "ptc".to_owned(),
                op: "ptc".to_owned(),
            }),
            false,
        );
    }

    let timeout_ms = job.block.timeout_ms.clamp(500, 30_000);
    let cpu_limit = Duration::from_millis(timeout_ms);
    let cpu_start = ThreadTime::now();
    let timed_out = Arc::new(AtomicBool::new(false));
    let timed_out_irq = Arc::clone(&timed_out);
    let cancel_irq = Arc::clone(&job.cancel_flag);
    let gate_irq = Arc::clone(&job.gate);
    let run_id_irq = job.run_id.clone();

    rt.set_interrupt_handler(Some(Box::new(move || {
        if cancel_irq.load(Ordering::Relaxed) || gate_irq.is_cancelled(&run_id_irq) {
            return true;
        }
        if cpu_start.elapsed() > cpu_limit {
            timed_out_irq.store(true, Ordering::Relaxed);
            return true;
        }
        false
    })))
    .await;

    let ctx = match AsyncContext::full(rt).await {
        Ok(c) => c,
        Err(e) => {
            rt.set_interrupt_handler(None).await;
            return (Err(ExecError::JsError(e.to_string())), true);
        }
    };

    let emitted: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let step_seq = Arc::new(AtomicU64::new(1));

    let ret_res: Result<Value, ExecError> = ctx
        .async_with(async |ctx| {
            install_globals(
                &ctx,
                &job.run_id,
                &job.tool_defs,
                Arc::clone(&job.invoker),
                Arc::clone(&job.gate),
                job.handles.clone(),
                Arc::clone(&emitted),
                Arc::clone(&logs),
                step_seq,
                job.auto_read,
                job.cancel_token.clone(),
            )?;

            let wrapped = format!("(async () => {{\n{}\n}})()", job.block.code);
            let promise: Promise = ctx
                .eval(wrapped)
                .catch(&ctx)
                .map_err(|e| map_js_err(e, &timed_out, timeout_ms))?;

            let val: JsValue = promise
                .into_future::<JsValue>()
                .await
                .catch(&ctx)
                .map_err(|e| map_js_err(e, &timed_out, timeout_ms))?;

            if val.is_undefined() {
                Ok(Value::Null)
            } else {
                js_to_json(val, 0).map_err(ExecError::JsError)
            }
        })
        .await
        .map_err(|e| ExecError::JsError(e.to_string()))
        .and_then(|inner| inner);

    drop(ctx);
    rt.set_interrupt_handler(None).await;

    let pending = rt.is_job_pending().await;
    if pending {
        let _ = tokio::time::timeout(Duration::from_millis(25), rt.idle()).await;
    }

    let poisoned = timed_out.load(Ordering::Relaxed)
        || job.cancel_flag.load(Ordering::Relaxed)
        || rt.is_job_pending().await
        || matches!(&ret_res, Err(ExecError::JsError(m)) if m.contains("memory"));

    if !poisoned {
        rt.run_gc().await;
    }

    let ret_val = match ret_res {
        Ok(v) => v,
        Err(e) => return (Err(e), poisoned),
    };

    let items = emitted.lock().map(|g| g.clone()).unwrap_or_default();
    let raw_output = match items.len() {
        0 => ret_val,
        1 => items.into_iter().next().unwrap(),
        _ => Value::Array(items),
    };

    let compact = job
        .handles
        .compact_and_spill(&raw_output, &BTreeSet::new(), job.max_inline_bytes);
    let mut created_handles = Vec::new();
    let output = if let Some(ref h) = compact.handle {
        created_handles.push(h.clone());
        serde_json::json!({ "handle": h })
    } else {
        raw_output
    };

    let captured_logs = logs.lock().map(|g| g.clone()).unwrap_or_default();
    (
        Ok(PtcRunResult {
            output,
            compact_text: compact.text,
            logs: captured_logs,
            handles: created_handles,
            raw_bytes: compact.raw_bytes,
            compact_bytes: compact.compact_bytes,
        }),
        poisoned,
    )
}

#[allow(clippy::too_many_arguments)]
fn install_globals<'js>(
    ctx: &Ctx<'js>,
    run_id: &str,
    tool_defs: &[PtcToolDef],
    invoker: Arc<dyn ToolInvoker>,
    gate: Arc<ApprovalGate>,
    handles: HandleStore,
    emitted: Arc<Mutex<Vec<Value>>>,
    logs: Arc<Mutex<Vec<String>>>,
    step_seq: Arc<AtomicU64>,
    auto_read: bool,
    cancel_token: CancellationToken,
) -> Result<(), ExecError> {
    let globals = ctx.globals();

    // 1. tools (frozen)
    let tools_obj = Object::new(ctx.clone()).map_err(|e| ExecError::JsError(e.to_string()))?;
    for def in tool_defs {
        let alias = def.alias.clone();
        let run_id = run_id.to_owned();
        let invoker = Arc::clone(&invoker);
        let gate = Arc::clone(&gate);
        let step_seq = Arc::clone(&step_seq);
        let cancel_token = cancel_token.clone();

        let func = Func::from(Async(move |ctx: Ctx<'js>, arg: Option<JsValue<'js>>| {
            let alias = alias.clone();
            let run_id = run_id.clone();
            let invoker = Arc::clone(&invoker);
            let gate = Arc::clone(&gate);
            let step_seq = Arc::clone(&step_seq);
            let cancel_token = cancel_token.clone();

            async move {
                let args_json = match arg {
                    None => Value::Object(Map::new()),
                    Some(v) if v.is_undefined() || v.is_null() => Value::Object(Map::new()),
                    Some(v) => js_to_json(v, 0).map_err(|msg| {
                        rquickjs::Error::new_from_js_message("js", "json", msg)
                    })?,
                };

                let seq = step_seq.fetch_add(1, Ordering::Relaxed);
                let step_id = format!("ptc_{seq}");
                let tier = invoker.risk_tier(&alias);

                let gate_res = tokio::select! {
                    _ = cancel_token.cancelled() => {
                        Err(ExecError::ApprovalCancelled {
                            step_id: step_id.clone(),
                            op: alias.clone(),
                        })
                    }
                    res = gate.check_approval(&run_id, &step_id, &alias, tier, &args_json, auto_read) => res,
                };
                if let Err(e) = gate_res {
                    return Err(rquickjs::Error::new_from_js_message(
                        "approval",
                        "tool",
                        e.to_string(),
                    ));
                }

                let call_res = tokio::select! {
                    _ = cancel_token.cancelled() => Err("run cancelled".to_owned()),
                    res = invoker.call_tool(&alias, args_json) => res,
                };

                match call_res {
                    Ok(raw_envelope) => {
                        let raw = crate::handles::compact::unwrap_mcp_envelope(raw_envelope);
                        gate.emit_state(
                            &run_id,
                            &step_id,
                            &alias,
                            tier,
                            StepStatus::Completed,
                            None,
                            None,
                        )
                        .await;
                        json_to_js(&ctx, &raw)
                    }
                    Err(msg) => {
                        gate.emit_state(
                            &run_id,
                            &step_id,
                            &alias,
                            tier,
                            StepStatus::Failed,
                            None,
                            Some(msg.clone()),
                        )
                        .await;
                        Err(rquickjs::Error::new_from_js_message("tool", "call", msg))
                    }
                }
            }
        }));

        tools_obj
            .set(def.js_ident.as_str(), func)
            .map_err(|e| ExecError::JsError(e.to_string()))?;
    }
    globals
        .set("tools", tools_obj)
        .map_err(|e| ExecError::JsError(e.to_string()))?;

    // 2. mem: { get: async (handle) => ... } (frozen)
    let mem_obj = Object::new(ctx.clone()).map_err(|e| ExecError::JsError(e.to_string()))?;
    let handles_get = handles.clone();
    let get_fn = Func::from(Async(move |ctx: Ctx<'js>, handle: String| {
        let handles = handles_get.clone();
        async move {
            let val = handles.get_checked(&handle).map_err(|e| {
                rquickjs::Error::new_from_js_message("handle", "mem.get", e.to_string())
            })?;
            json_to_js(&ctx, &val)
        }
    }));
    mem_obj
        .set("get", get_fn)
        .map_err(|e| ExecError::JsError(e.to_string()))?;
    globals
        .set("mem", mem_obj)
        .map_err(|e| ExecError::JsError(e.to_string()))?;

    // 3. emit(val) and console.log(...args)
    let emit_fn = Func::from(move |val: JsValue<'js>| -> rquickjs::Result<()> {
        let json = js_to_json(val, 0)
            .map_err(|msg| rquickjs::Error::new_from_js_message("js", "emit", msg))?;
        if let Ok(mut guard) = emitted.lock() {
            if guard.len() >= MAX_EMIT_ITEMS {
                return Err(rquickjs::Error::new_from_js_message(
                    "emit",
                    "limit",
                    "emit() item limit exceeded",
                ));
            }
            guard.push(json);
        }
        Ok(())
    });
    globals
        .set("emit", emit_fn)
        .map_err(|e| ExecError::JsError(e.to_string()))?;

    let console_obj = Object::new(ctx.clone()).map_err(|e| ExecError::JsError(e.to_string()))?;
    let log_fn = Func::from(move |args: Rest<JsValue<'js>>| -> rquickjs::Result<()> {
        let parts: Vec<String> = args
            .0
            .into_iter()
            .map(|val| match js_to_json(val, 0) {
                Ok(Value::String(s)) => s,
                Ok(v) => v.to_string(),
                Err(e) => format!("<unserializable: {e}>"),
            })
            .collect();
        if let Ok(mut guard) = logs.lock()
            && guard.len() < MAX_EMIT_ITEMS
        {
            guard.push(parts.join(" "));
        }
        Ok(())
    });
    console_obj
        .set("log", log_fn)
        .map_err(|e| ExecError::JsError(e.to_string()))?;
    globals
        .set("console", console_obj)
        .map_err(|e| ExecError::JsError(e.to_string()))?;

    ctx.eval::<(), _>("Object.freeze(tools); Object.freeze(mem); Object.freeze(console);")
        .map_err(|e| ExecError::JsError(e.to_string()))?;

    Ok(())
}

fn map_js_err(
    err: rquickjs::CaughtError<'_>,
    timed_out: &AtomicBool,
    timeout_ms: u64,
) -> ExecError {
    if timed_out.load(Ordering::Relaxed) {
        return ExecError::JsTimeout { timeout_ms };
    }
    ExecError::JsError(err.to_string())
}

fn js_to_json<'js>(val: JsValue<'js>, depth: usize) -> Result<Value, String> {
    if depth > MAX_JSON_DEPTH {
        return Err("maximum nesting depth exceeded (possible circular reference)".to_owned());
    }

    match val.type_of() {
        Type::Null => Ok(Value::Null),
        Type::Bool => Ok(Value::Bool(val.as_bool().unwrap_or(false))),
        Type::Int => Ok(Value::Number(val.as_int().unwrap_or(0).into())),
        Type::Float => {
            let f = val.as_float().unwrap_or(0.0);
            serde_json::Number::from_f64(f)
                .map(Value::Number)
                .ok_or_else(|| format!("non-finite float ({f}) is not valid JSON"))
        }
        Type::String => {
            let s = val
                .as_string()
                .and_then(|s| s.to_string().ok())
                .ok_or_else(|| "invalid UTF-8 string".to_owned())?;
            Ok(Value::String(s))
        }
        Type::Array => {
            let arr = val
                .as_array()
                .ok_or_else(|| "expected array".to_owned())?;
            let mut out = Vec::with_capacity(arr.len());
            for item in arr.iter::<JsValue>() {
                let item = item.map_err(|e| e.to_string())?;
                if item.is_undefined() {
                    out.push(Value::Null);
                } else {
                    out.push(js_to_json(item, depth + 1)?);
                }
            }
            Ok(Value::Array(out))
        }
        Type::Object => {
            let obj = val
                .as_object()
                .ok_or_else(|| "expected object".to_owned())?;
            let mut out = Map::new();
            for prop in obj.props::<String, JsValue>() {
                let (k, v) = prop.map_err(|e| e.to_string())?;
                if v.is_undefined() {
                    continue;
                }
                out.insert(k, js_to_json(v, depth + 1)?);
            }
            Ok(Value::Object(out))
        }
        other => Err(format!("unsupported JS value type: {other:?}")),
    }
}

fn json_to_js<'js>(ctx: &Ctx<'js>, val: &Value) -> rquickjs::Result<JsValue<'js>> {
    match val {
        Value::Null => Ok(JsValue::new_null(ctx.clone())),
        Value::Bool(b) => Ok(JsValue::new_bool(ctx.clone(), *b)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64()
                && let Ok(i32_val) = i32::try_from(i)
            {
                return Ok(JsValue::new_int(ctx.clone(), i32_val));
            }
            Ok(JsValue::new_float(ctx.clone(), n.as_f64().unwrap_or(0.0)))
        }
        Value::String(s) => rquickjs::String::from_str(ctx.clone(), s).map(|s| s.into_value()),
        Value::Array(items) => {
            let arr = rquickjs::Array::new(ctx.clone())?;
            for (idx, item) in items.iter().enumerate() {
                arr.set(idx, json_to_js(ctx, item)?)?;
            }
            Ok(arr.into_value())
        }
        Value::Object(map) => {
            let obj = Object::new(ctx.clone())?;
            for (k, v) in map {
                obj.set(k.as_str(), json_to_js(ctx, v)?)?;
            }
            Ok(obj.into_value())
        }
    }
}
