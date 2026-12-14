//! Proxy-side `@h:<id>` payload store with TTL eviction, capacity caps,
//! and compact schema preview stubs.

pub mod store;

pub use store::{HandleError, HandleStore};
