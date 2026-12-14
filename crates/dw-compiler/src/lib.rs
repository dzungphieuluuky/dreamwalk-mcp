//! Telegraphic JSON Schema compiler, fail-closed risk tagger, and `mcp.find` search.

pub mod alias;
pub mod risk;
pub mod search;
pub mod telegraphic;

pub use alias::{AliasTable, ToolTarget, server_prefix};
pub use risk::{ToolAnnotations, classify_risk, risk_badge};
pub use search::{SearchHit, find_tools};
pub use telegraphic::{
    CompiledCatalog, CompiledTool, ParamExpansion, UpstreamTool, compile_catalog,
    format_arg_error,
};
