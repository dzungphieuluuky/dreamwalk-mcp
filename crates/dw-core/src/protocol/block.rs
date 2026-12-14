//! Wire types for `mcp-v2` fenced code blocks emitted by models.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Top-level `mcp-v2` block payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpV2Block {
    /// Declarative multi-op execution block (sequential, parallel, or DAG).
    Exec(ExecBlock),
    /// Local programmatic tool calling (PTC) JavaScript block.
    Ptc(PtcBlock),
}

/// Execution scheduling mode for [`ExecBlock`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecMode {
    /// Execute operations sequentially in declared order.
    Seq,
    /// Execute all operations concurrently without dependency ordering.
    Par,
    /// Execute operations in topological waves derived from `$id.path` pointers.
    #[default]
    Dag,
}

/// Declarative execution block containing context variables and operations.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExecBlock {
    /// Scheduling mode (`seq`, `par`, or `dag`). Defaults to `dag`.
    #[serde(default)]
    pub mode: ExecMode,
    /// Whether to abort remaining operations on first error. Defaults to `true`.
    #[serde(default = "default_true")]
    pub fail_fast: bool,
    /// Shared context values referenced via `@c.<key>`.
    #[serde(default)]
    pub ctx: BTreeMap<String, Value>,
    /// Ordered list of operations to execute.
    pub ops: Vec<ExecOp>,
}

/// A single tool invocation within an [`ExecBlock`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExecOp {
    /// Optional identifier referenced by downstream ops as `$<id>.<path>`.
    #[serde(default)]
    pub id: Option<String>,
    /// Tool alias (e.g., `gd.get`, `gh.iss+`).
    pub op: String,
    /// Tool arguments (may contain `@c.<key>`, `$<id>.<path>`, or `@h:<id>` pointers).
    #[serde(default = "default_empty_object")]
    pub a: Value,
    /// Optional field projection list; `Some(vec![])` suppresses return output while keeping full result in store.
    #[serde(default)]
    pub pick: Option<Vec<String>>,
}

/// Local QuickJS programmatic tool calling block.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PtcBlock {
    /// Execution deadline in milliseconds.
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    /// JavaScript source executed inside the sandboxed `rquickjs` runtime.
    pub code: String,
}

fn default_true() -> bool {
    true
}

fn default_empty_object() -> Value {
    Value::Object(serde_json::Map::new())
}

fn default_timeout_ms() -> u64 {
    8_000
}
