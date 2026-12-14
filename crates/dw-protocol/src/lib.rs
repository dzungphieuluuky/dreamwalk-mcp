//! Shared wire types and fault-tolerant streaming parser for `mcp-v2` blocks.
//!
//! This crate is pure Rust with zero OS or async runtime dependencies so it
//! compiles cleanly to both native targets and `wasm32-unknown-unknown`.

pub mod block;
pub mod parser;
pub mod wire;

pub use block::{ExecBlock, ExecMode, ExecOp, McpV2Block, PtcBlock};
pub use parser::{ParseErr, ParsedBlock, extract_blocks, extract_dep_ids};
pub use wire::{ClientMsg, HandleKind, HandleStub, RiskTier, ServerMsg, StepStatus};
