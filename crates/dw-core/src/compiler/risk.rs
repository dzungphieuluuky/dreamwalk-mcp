//! Fail-closed risk classification from MCP `2026-07-28` tool annotations.

use crate::protocol::RiskTier;
use serde::{Deserialize, Serialize};

/// Subset of MCP tool annotations used for fail-closed risk classification.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAnnotations {
    #[serde(default)]
    pub read_only_hint: Option<bool>,
    #[serde(default)]
    pub destructive_hint: Option<bool>,
    #[serde(default)]
    pub idempotent_hint: Option<bool>,
    #[serde(default)]
    pub open_world_hint: Option<bool>,
}

/// Classify a tool's [`RiskTier`] from its optional MCP annotations.
///
/// Per MCP `2026-07-28`, tools without `readOnlyHint: true` default to
/// [`RiskTier::Mutating`] (fail-closed).
pub fn classify_risk(annotations: Option<&ToolAnnotations>) -> RiskTier {
    let Some(ann) = annotations else {
        return RiskTier::Mutating;
    };

    if ann.destructive_hint == Some(true) {
        RiskTier::Destructive
    } else if ann.read_only_hint == Some(true) {
        RiskTier::ReadOnly
    } else {
        RiskTier::Mutating
    }
}

/// Single-character badge for telegraphic catalog output (`[R]`, `[W]`, `[D]`).
pub fn risk_badge(tier: RiskTier) -> &'static str {
    match tier {
        RiskTier::ReadOnly => "[R]",
        RiskTier::Mutating => "[W]",
        RiskTier::Destructive => "[D]",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unannotated_tool_is_mutating_fail_closed() {
        assert_eq!(classify_risk(None), RiskTier::Mutating);
        assert_eq!(
            classify_risk(Some(&ToolAnnotations::default())),
            RiskTier::Mutating
        );
        assert_eq!(
            classify_risk(Some(&ToolAnnotations {
                read_only_hint: Some(false),
                ..Default::default()
            })),
            RiskTier::Mutating
        );
    }

    #[test]
    fn read_only_and_destructive_hints() {
        assert_eq!(
            classify_risk(Some(&ToolAnnotations {
                read_only_hint: Some(true),
                ..Default::default()
            })),
            RiskTier::ReadOnly
        );
        assert_eq!(
            classify_risk(Some(&ToolAnnotations {
                destructive_hint: Some(true),
                ..Default::default()
            })),
            RiskTier::Destructive
        );
    }
}
