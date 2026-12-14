//! Dreamwalk MCP v2 core library:
//! - Pure-Rust (`--no-default-features`, WASM-safe): `protocol`, `compiler`, `hash`
//! - Runtime (`default = ["runtime"]`): `handles` (LZ4 + delta + compact), `executor` (DAG + PTC pool)

pub mod compiler;
pub mod hash;
pub mod protocol;

#[cfg(feature = "runtime")]
pub mod executor;
#[cfg(feature = "runtime")]
pub mod handles;
