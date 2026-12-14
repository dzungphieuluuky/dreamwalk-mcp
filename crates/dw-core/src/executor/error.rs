//! Execution errors for DAG and PTC engines.

use crate::handles::HandleError;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ExecError {
    #[error("step '{step_id}' ({op}) was denied by user")]
    DeniedByUser { step_id: String, op: String },

    #[error("approval timed out for step '{step_id}' ({op})")]
    ApprovalTimeout { step_id: String, op: String },

    #[error("approval cancelled for step '{step_id}' ({op})")]
    ApprovalCancelled { step_id: String, op: String },

    #[error("duplicate operation id '{0}'")]
    DuplicateOpId(String),

    #[error("cyclic dependency detected involving '{0}'")]
    CyclicDependency(String),

    #[error("operation '{op_id}' references unknown dependency '${dep_id}'")]
    UnknownDependency { op_id: String, dep_id: String },

    #[error("operation '{op_id}' could not resolve reference '{reference}'")]
    UnresolvedReference { op_id: String, reference: String },

    #[error(transparent)]
    Handle(#[from] HandleError),

    #[error("handle '{handle}' ({bytes} bytes) is too large for inline string interpolation; use ptc with mem.get(\"{handle}\") instead")]
    HandleInterpolationTooLarge { handle: String, bytes: usize },

    #[error("step '{step_id}' ({op}) failed: {message}")]
    ToolFailed {
        step_id: String,
        op: String,
        message: String,
    },

    #[error("ptc execution failed: {0}")]
    JsError(String),

    #[error("ptc execution exceeded active timeout ({timeout_ms} ms)")]
    JsTimeout { timeout_ms: u64 },
}
