//! Deterministic alias generator and bidirectional `AliasTable`.

use std::collections::{BTreeMap, HashSet};

/// Target upstream tool identity.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ToolTarget {
    pub server: String,
    pub tool: String,
}

/// Bidirectional mapping between telegraphic aliases, JS-safe PTC names, and
/// upstream `(server, tool)` pairs.
#[derive(Debug, Clone, Default)]
pub struct AliasTable {
    alias_to_target: BTreeMap<String, ToolTarget>,
    target_to_alias: BTreeMap<ToolTarget, String>,
    js_to_alias: BTreeMap<String, String>,
    alias_to_js: BTreeMap<String, String>,
}

impl AliasTable {
    /// Register a `(server, tool)` pair and return `(alias, js_ident)`.
    pub fn register(&mut self, server: &str, tool: &str) -> (String, String) {
        let target = ToolTarget {
            server: server.to_owned(),
            tool: tool.to_owned(),
        };
        if let Some(existing_alias) = self.target_to_alias.get(&target) {
            let js = self
                .alias_to_js
                .get(existing_alias)
                .cloned()
                .unwrap_or_default();
            return (existing_alias.clone(), js);
        }

        let (prefix, stem, verb) = split_alias_parts(server, tool);
        let mut candidate = format!("{prefix}.{stem}{verb}");
        if self.alias_to_target.contains_key(&candidate) {
            let mut n = 2usize;
            loop {
                let next = format!("{prefix}.{stem}{n}{verb}");
                if !self.alias_to_target.contains_key(&next) {
                    candidate = next;
                    break;
                }
                n += 1;
            }
        }

        let base_js = to_js_ident(server, tool);
        let mut js_ident = base_js.clone();
        if self.js_to_alias.contains_key(&js_ident) {
            let mut n = 2usize;
            loop {
                let next = format!("{base_js}_{n}");
                if !self.js_to_alias.contains_key(&next) {
                    js_ident = next;
                    break;
                }
                n += 1;
            }
        }

        self.alias_to_target.insert(candidate.clone(), target.clone());
        self.target_to_alias.insert(target, candidate.clone());
        self.js_to_alias.insert(js_ident.clone(), candidate.clone());
        self.alias_to_js.insert(candidate.clone(), js_ident.clone());

        (candidate, js_ident)
    }

    /// Resolve a telegraphic alias (e.g. `gh.iss+`) to its upstream `(server, tool)`.
    pub fn resolve_alias(&self, alias: &str) -> Option<&ToolTarget> {
        self.alias_to_target.get(alias)
    }

    /// Resolve a JS-safe PTC identifier (e.g. `gh_create_issue`) to its telegraphic alias.
    pub fn resolve_js(&self, js_ident: &str) -> Option<&str> {
        self.js_to_alias.get(js_ident).map(String::as_str)
    }

    /// Look up the telegraphic alias for an upstream `(server, tool)`.
    pub fn alias_for(&self, server: &str, tool: &str) -> Option<&str> {
        let key = ToolTarget {
            server: server.to_owned(),
            tool: tool.to_owned(),
        };
        self.target_to_alias.get(&key).map(String::as_str)
    }

    /// Look up the JS-safe PTC identifier for a telegraphic alias.
    pub fn js_for(&self, alias: &str) -> Option<&str> {
        self.alias_to_js.get(alias).map(String::as_str)
    }

    /// Iterate over all registered `(alias, target)` pairs.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &ToolTarget)> {
        self.alias_to_target.iter().map(|(k, v)| (k.as_str(), v))
    }
}

/// Produce a short server prefix (e.g. `github` -> `gh`, `filesystem` -> `fs`, `slack` -> `sl`).
pub fn server_prefix(server: &str) -> String {
    let lower = server.to_ascii_lowercase();
    match lower.as_str() {
        "github" => "gh".to_owned(),
        "filesystem" => "fs".to_owned(),
        "google_drive" | "googledrive" | "gdrive" => "gd".to_owned(),
        "slack" => "sl".to_owned(),
        "jira" => "jr".to_owned(),
        "postgres" | "postgresql" => "pg".to_owned(),
        _ => {
            let alpha: String = lower.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
            if alpha.len() <= 3 {
                alpha
            } else {
                alpha.chars().take(2).collect()
            }
        }
    }
}

fn split_alias_parts(server: &str, tool: &str) -> (String, String, char) {
    let prefix = server_prefix(server);
    let tokens: Vec<String> = tool
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_ascii_lowercase())
        .collect();

    let mut verb = '?';
    let mut noun_tokens: Vec<&str> = Vec::new();
    let verb_words: HashSet<&str> = [
        "create", "add", "post", "insert", "new", "open", "write", "send", "submit", "get",
        "list", "search", "query", "read", "find", "fetch", "show", "inspect", "update", "edit",
        "patch", "set", "modify", "rename", "move", "close", "delete", "remove", "drop",
        "destroy", "archive", "revoke",
    ]
    .into_iter()
    .collect();

    let mut found_verb = false;
    for tok in &tokens {
        if !found_verb && verb_words.contains(tok.as_str()) {
            verb = classify_verb(tok);
            found_verb = true;
        } else {
            noun_tokens.push(tok.as_str());
        }
    }

    let stem_source = noun_tokens
        .last()
        .copied()
        .or_else(|| tokens.last().map(String::as_str))
        .unwrap_or("op");
    let stem: String = stem_source.chars().take(3).collect();
    (prefix, stem, verb)
}

fn classify_verb(tok: &str) -> char {
    match tok {
        "create" | "add" | "post" | "insert" | "new" | "open" | "write" | "send" | "submit" => '+',
        "update" | "edit" | "patch" | "set" | "modify" | "rename" | "move" | "close" => '~',
        "delete" | "remove" | "drop" | "destroy" | "archive" | "revoke" => '-',
        _ => '?',
    }
}

fn to_js_ident(server: &str, tool: &str) -> String {
    let mut out = String::with_capacity(server.len() + tool.len() + 1);
    for c in server.chars() {
        out.push(if c.is_ascii_alphanumeric() {
            c.to_ascii_lowercase()
        } else {
            '_'
        });
    }
    out.push('_');
    for c in tool.chars() {
        out.push(if c.is_ascii_alphanumeric() {
            c.to_ascii_lowercase()
        } else {
            '_'
        });
    }
    if out.starts_with(|c: char| c.is_ascii_digit()) {
        out.insert(0, '_');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_aliases_and_collision_suffixes() {
        let mut table = AliasTable::default();
        let (a1, js1) = table.register("github", "create_issue");
        let (a2, js2) = table.register("github", "add_issue");
        assert_eq!(a1, "gh.iss+");
        assert_eq!(a2, "gh.iss2+");
        assert_eq!(js1, "github_create_issue");
        assert_eq!(js2, "github_add_issue");
        assert_eq!(table.resolve_alias(&a1).unwrap().tool, "create_issue");
        assert_eq!(table.resolve_js(&js2), Some(a2.as_str()));
    }
}
