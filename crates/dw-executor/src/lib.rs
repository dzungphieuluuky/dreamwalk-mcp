//! Dual execution engine: declarative DAG wave resolver + `rquickjs` PTC sandbox.

pub mod dag;
pub mod error;
pub mod gate;
pub mod invoker;
pub mod ptc;

pub use dag::{DagRunResult, execute_dag, project_pick, resolve_value};
pub use error::ExecError;
pub use gate::ApprovalGate;
pub use invoker::ToolInvoker;
pub use ptc::{PtcRunResult, PtcToolDef, execute_ptc};
