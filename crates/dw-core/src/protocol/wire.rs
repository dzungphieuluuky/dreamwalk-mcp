//! WebSocket protocol messages, risk tiers, step statuses, and handle stubs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::block::McpV2Block;

/// Fail-closed tool risk classification per MCP `2026-07-28`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RiskTier {
    /// Tool has `readOnlyHint: true`.
    #[serde(rename = "read", alias = "read_only")]
    ReadOnly,
    /// Tool mutates state or lacks `readOnlyHint: true` (fail-closed default).
    #[serde(rename = "write", alias = "mutating")]
    Mutating,
    /// Tool has `destructiveHint: true`.
    #[serde(rename = "destructive")]
    Destructive,
}

/// Lifecycle state of an individual operation or PTC tool call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    Pending,
    Running,
    AwaitingApproval,
    Completed,
    Denied,
    Failed,
}

/// Payload kind stored behind an `@h:<id>` handle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandleKind {
    JsonArray,
    JsonObject,
    Text,
}

/// Compact stub returned when a payload exceeds `max_inline_bytes`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HandleStub {
    /// Handle identifier formatted as `@h:<hex>`.
    pub handle: String,
    /// Underlying payload kind.
    pub kind: HandleKind,
    /// Serialized byte length of the full stored payload.
    pub bytes: usize,
    /// Number of elements if `kind` is `JsonArray`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<usize>,
    /// Number of lines if `kind` is `Text`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lines: Option<usize>,
    /// Top-level keys (for `JsonObject` or element 0 of `JsonArray`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<Vec<String>>,
    /// Truncated preview of the stored payload.
    pub preview: Value,
}

/// Messages sent from the browser extension to `dw-gateway` over `/ws`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMsg {
    /// Request the compiled telegraphic tool catalog.
    GetCatalog {
        #[serde(default = "default_hot_limit")]
        hot_limit: usize,
    },
    /// Execute a parsed `mcp-v2` block.
    RunBlock {
        run_id: String,
        block: McpV2Block,
    },
    /// Approve or deny a paused mutating/destructive step.
    ApproveStep {
        run_id: String,
        step_id: String,
        approved: bool,
    },
    /// Fetch a slice of a stored `@h:<id>` payload for sidebar inspection.
    InspectHandle {
        handle: String,
        #[serde(default)]
        offset: usize,
        #[serde(default = "default_inspect_limit")]
        limit: usize,
    },
}

/// Messages sent from `dw-gateway` to the browser extension over `/ws`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMsg {
    /// Compiled telegraphic catalog and token savings estimate.
    Catalog {
        prompt: String,
        raw_tokens_est: usize,
        compiled_tokens_est: usize,
    },
    /// Live status update for a step within a run.
    StepState {
        run_id: String,
        step_id: String,
        op: String,
        tier: RiskTier,
        status: StepStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        args_preview: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Final result summary when a run finishes.
    RunComplete {
        run_id: String,
        compact_result: String,
        #[serde(default)]
        handles: Vec<String>,
        elapsed_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        raw_bytes: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        compact_bytes: Option<usize>,
    },
    /// Slice of a stored handle payload returned in response to `InspectHandle`.
    HandleContent {
        handle: String,
        content: String,
        total_bytes: usize,
        offset: usize,
    },
    /// Structured protocol or execution error.
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        message: String,
    },
}

fn default_hot_limit() -> usize {
    12
}

fn default_inspect_limit() -> usize {
    2_000
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn wire_contracts_round_trip() {
        let cat: ClientMsg = serde_json::from_str(r#"{"type":"get_catalog","hot_limit":12}"#).unwrap();
        assert_eq!(cat, ClientMsg::GetCatalog { hot_limit: 12 });

        let approve: ClientMsg =
            serde_json::from_str(r#"{"type":"approve_step","run_id":"r1","step_id":"s1","approved":true}"#)
                .unwrap();
        assert_eq!(
            approve,
            ClientMsg::ApproveStep {
                run_id: "r1".into(),
                step_id: "s1".into(),
                approved: true
            }
        );

        let inspect: ClientMsg =
            serde_json::from_str(r#"{"type":"inspect_handle","handle":"@h:9f3a1c","offset":0,"limit":2000}"#)
                .unwrap();
        assert_eq!(
            inspect,
            ClientMsg::InspectHandle {
                handle: "@h:9f3a1c".into(),
                offset: 0,
                limit: 2000
            }
        );

        let step = ServerMsg::StepState {
            run_id: "r1".into(),
            step_id: "s1".into(),
            op: "gh.iss+".into(),
            tier: RiskTier::Mutating,
            status: StepStatus::AwaitingApproval,
            args_preview: Some(json!({"t": "Sync"})),
            error: None,
        };
        let v = serde_json::to_value(&step).unwrap();
        assert_eq!(v["type"], "step_state");
        assert_eq!(v["tier"], "write");
        assert_eq!(v["status"], "awaiting_approval");

        let complete = ServerMsg::RunComplete {
            run_id: "r1".into(),
            compact_result: "ok".into(),
            handles: vec!["@h:9f3a1c".into()],
            elapsed_ms: 142,
            raw_bytes: None,
            compact_bytes: None,
        };
        let v2 = serde_json::to_value(&complete).unwrap();
        assert_eq!(v2["type"], "run_complete");
        assert_eq!(v2["elapsed_ms"], 142);
    }

    #[test]
    fn handle_stub_matches_wire_contract() {
        let raw = r#"{
            "handle": "@h:9f3a1c",
            "kind": "json_array",
            "bytes": 48210,
            "rows": 412,
            "keys": ["id", "err", "ts"],
            "preview": [{"id": 1, "err": "timeout", "ts": 1765001}]
        }"#;
        let stub: HandleStub = serde_json::from_str(raw).unwrap();
        assert_eq!(stub.handle, "@h:9f3a1c");
        assert_eq!(stub.kind, HandleKind::JsonArray);
        assert_eq!(stub.rows, Some(412));
        assert_eq!(stub.lines, None);
    }
}
