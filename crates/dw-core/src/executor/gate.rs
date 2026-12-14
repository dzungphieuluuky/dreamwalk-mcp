//! Pause-on-write approval gate shared by DAG and PTC engines.

use std::time::Duration;

use dashmap::{DashMap, DashSet};
use crate::protocol::{RiskTier, ServerMsg, StepStatus};
use serde_json::{Map, Value};
use tokio::sync::{mpsc, oneshot};

use super::error::ExecError;

const DEFAULT_APPROVAL_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MAX_PREVIEW_STRING_CHARS: usize = 120;
const MAX_PREVIEW_ARRAY_ITEMS: usize = 3;

/// Coordinates user approval for mutating and destructive tool calls.
pub struct ApprovalGate {
    pending: DashMap<(String, String), oneshot::Sender<bool>>,
    cancelled_runs: DashSet<String>,
    events: mpsc::Sender<ServerMsg>,
    timeout: Duration,
}

impl ApprovalGate {
    pub fn new(events: mpsc::Sender<ServerMsg>) -> Self {
        Self::with_timeout(events, DEFAULT_APPROVAL_TIMEOUT)
    }

    pub fn with_timeout(events: mpsc::Sender<ServerMsg>, timeout: Duration) -> Self {
        Self {
            pending: DashMap::new(),
            cancelled_runs: DashSet::new(),
            events,
            timeout,
        }
    }

    /// Number of currently paused approval requests.
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    /// Resolve a pending approval request from the browser UI.
    /// Returns `true` if a matching pending step was found.
    pub fn resolve(&self, run_id: &str, step_id: &str, approved: bool) -> bool {
        if let Some((_, tx)) = self.pending.remove(&(run_id.to_owned(), step_id.to_owned())) {
            tx.send(approved).is_ok()
        } else {
            false
        }
    }

    /// Cancel all current and future approvals for `run_id` (e.g., on WebSocket disconnect).
    pub fn cancel_run(&self, run_id: &str) {
        self.cancelled_runs.insert(run_id.to_owned());
        let keys: Vec<(String, String)> = self
            .pending
            .iter()
            .filter(|entry| entry.key().0 == run_id)
            .map(|entry| entry.key().clone())
            .collect();
        for key in keys {
            self.pending.remove(&key);
        }
    }

    /// Returns `true` if `run_id` has been cancelled.
    pub fn is_cancelled(&self, run_id: &str) -> bool {
        self.cancelled_runs.contains(run_id)
    }

    /// Emit a live [`ServerMsg::StepState`] update.
    /// Returns `false` if the receiver has been dropped.
    #[allow(clippy::too_many_arguments)]
    pub async fn emit_state(
        &self,
        run_id: &str,
        step_id: &str,
        op: &str,
        tier: RiskTier,
        status: StepStatus,
        args_preview: Option<Value>,
        error: Option<String>,
    ) -> bool {
        self.events
            .send(ServerMsg::StepState {
                run_id: run_id.to_owned(),
                step_id: step_id.to_owned(),
                op: op.to_owned(),
                tier,
                status,
                args_preview,
                error,
            })
            .await
            .is_ok()
    }

    /// Check whether `op` may proceed, pausing for user approval when required.
    pub async fn check_approval(
        &self,
        run_id: &str,
        step_id: &str,
        op: &str,
        tier: RiskTier,
        args: &Value,
        auto_read: bool,
    ) -> Result<(), ExecError> {
        if self.cancelled_runs.contains(run_id) {
            return Err(ExecError::ApprovalCancelled {
                step_id: step_id.to_owned(),
                op: op.to_owned(),
            });
        }

        if tier == RiskTier::ReadOnly && auto_read {
            self.emit_state(run_id, step_id, op, tier, StepStatus::Running, None, None)
                .await;
            return Ok(());
        }

        let (tx, rx) = oneshot::channel();
        let key = (run_id.to_owned(), step_id.to_owned());
        self.pending.insert(key.clone(), tx);

        struct PendingGuard<'a> {
            pending: &'a DashMap<(String, String), oneshot::Sender<bool>>,
            key: (String, String),
        }
        impl Drop for PendingGuard<'_> {
            fn drop(&mut self) {
                self.pending.remove(&self.key);
            }
        }
        let _guard = PendingGuard {
            pending: &self.pending,
            key,
        };

        // Re-check after inserting to close the race window with cancel_run().
        if self.cancelled_runs.contains(run_id) {
            return Err(ExecError::ApprovalCancelled {
                step_id: step_id.to_owned(),
                op: op.to_owned(),
            });
        }

        // Fail immediately if the outbound channel is closed rather than hanging for 5 minutes.
        let sent = self
            .emit_state(
                run_id,
                step_id,
                op,
                tier,
                StepStatus::AwaitingApproval,
                Some(compact_args_preview(args)),
                None,
            )
            .await;
        if !sent {
            return Err(ExecError::ApprovalCancelled {
                step_id: step_id.to_owned(),
                op: op.to_owned(),
            });
        }

        let approved = match tokio::time::timeout(self.timeout, rx).await {
            Ok(Ok(val)) => val,
            Ok(Err(_)) => {
                self.emit_state(
                    run_id,
                    step_id,
                    op,
                    tier,
                    StepStatus::Failed,
                    None,
                    Some("approval channel closed".to_owned()),
                )
                .await;
                return Err(ExecError::ApprovalCancelled {
                    step_id: step_id.to_owned(),
                    op: op.to_owned(),
                });
            }
            Err(_) => {
                self.emit_state(
                    run_id,
                    step_id,
                    op,
                    tier,
                    StepStatus::Failed,
                    None,
                    Some("approval timed out".to_owned()),
                )
                .await;
                return Err(ExecError::ApprovalTimeout {
                    step_id: step_id.to_owned(),
                    op: op.to_owned(),
                });
            }
        };

        if approved {
            self.emit_state(run_id, step_id, op, tier, StepStatus::Running, None, None)
                .await;
            Ok(())
        } else {
            self.emit_state(
                run_id,
                step_id,
                op,
                tier,
                StepStatus::Denied,
                None,
                Some("denied by user".to_owned()),
            )
            .await;
            Err(ExecError::DeniedByUser {
                step_id: step_id.to_owned(),
                op: op.to_owned(),
            })
        }
    }
}

/// Per-field structural truncation keeping every top-level key visible so long
/// fields cannot hide trailing dangerous parameters (e.g. `path`, `force`).
pub fn compact_args_preview(args: &Value) -> Value {
    truncate_preview_value(args, 0)
}

fn truncate_preview_value(val: &Value, depth: usize) -> Value {
    if depth >= 4 {
        return Value::String("…".to_owned());
    }
    match val {
        Value::String(s) => {
            let mut chars = s.chars();
            let prefix: String = chars.by_ref().take(MAX_PREVIEW_STRING_CHARS).collect();
            if chars.next().is_some() {
                Value::String(format!("{prefix}…[{}B]", s.len()))
            } else {
                Value::String(prefix)
            }
        }
        Value::Array(items) => {
            let mut out: Vec<Value> = items
                .iter()
                .take(MAX_PREVIEW_ARRAY_ITEMS)
                .map(|v| truncate_preview_value(v, depth + 1))
                .collect();
            if items.len() > MAX_PREVIEW_ARRAY_ITEMS {
                out.push(Value::String(format!(
                    "…(+{} more)",
                    items.len() - MAX_PREVIEW_ARRAY_ITEMS
                )));
            }
            Value::Array(out)
        }
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                out.insert(k.clone(), truncate_preview_value(v, depth + 1));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}
