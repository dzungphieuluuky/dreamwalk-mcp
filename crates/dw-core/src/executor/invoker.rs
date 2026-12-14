//! Unified tool invocation trait implemented by `dw-gateway` and test mocks.

use async_trait::async_trait;
use crate::protocol::RiskTier;
use serde_json::Value;

#[async_trait]
pub trait ToolInvoker: Send + Sync {
    fn risk_tier(&self, op: &str) -> RiskTier;
    async fn call_tool(&self, op: &str, args: Value) -> Result<Value, String>;
}
