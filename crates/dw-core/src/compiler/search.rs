//! Lightweight token-overlap / BM25-style search powering `mcp.find`.

use std::collections::HashSet;

use super::telegraphic::{CompiledCatalog, CompiledTool};

/// Search result returned by [`find_tools`].
#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit<'a> {
    pub tool: &'a CompiledTool,
    pub score: f64,
}

/// Search all compiled tools (both hot and cold) by query tokens over
/// alias, server, raw tool name, description, and parameter names.
pub fn find_tools<'a>(
    catalog: &'a CompiledCatalog,
    query: &str,
    limit: usize,
) -> Vec<SearchHit<'a>> {
    let q_tokens = tokenize(query);
    if q_tokens.is_empty() || limit == 0 {
        return Vec::new();
    }

    let mut hits: Vec<SearchHit<'a>> = catalog
        .tools
        .iter()
        .filter_map(|tool| {
            let score = score_tool(tool, &q_tokens);
            if score > 0.0 {
                Some(SearchHit { tool, score })
            } else {
                None
            }
        })
        .collect();

    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.tool.alias.cmp(&b.tool.alias))
    });
    hits.truncate(limit);
    hits
}

fn score_tool(tool: &CompiledTool, q_tokens: &[String]) -> f64 {
    let name_tokens: HashSet<String> = tokenize(&format!(
        "{} {} {}",
        tool.server, tool.raw_name, tool.alias
    ))
    .into_iter()
    .collect();
    let desc_tokens: HashSet<String> = tokenize(&tool.description).into_iter().collect();
    let param_tokens: HashSet<String> = tool
        .raw_param_names
        .iter()
        .flat_map(|p| tokenize(p))
        .collect();

    let mut score = 0.0;
    for qt in q_tokens {
        if name_tokens.contains(qt) {
            score += 3.0;
        } else if name_tokens.iter().any(|nt| nt.starts_with(qt)) {
            score += 1.5;
        }
        if desc_tokens.contains(qt) {
            score += 1.0;
        }
        if param_tokens.contains(qt) {
            score += 0.75;
        }
    }
    score
}

fn tokenize(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_ascii_lowercase())
        .collect()
}
