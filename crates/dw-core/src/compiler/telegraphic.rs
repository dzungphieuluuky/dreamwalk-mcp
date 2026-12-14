//! Telegraphic JSON Schema compiler, `PTRS:` hoisting, and reverse arg expansion.

use std::collections::{BTreeMap, HashSet};

use crate::protocol::RiskTier;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::alias::AliasTable;
use super::risk::{ToolAnnotations, classify_risk, risk_badge};

/// Raw MCP tool definition discovered from an upstream server.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpstreamTool {
    pub server: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub input_schema: Value,
    #[serde(default)]
    pub annotations: Option<ToolAnnotations>,
}

impl UpstreamTool {
    /// Deterministic 64-bit fingerprint of `(name, description, input_schema, annotations)`
    /// used to detect upstream schema rug-pulls across reloads.
    pub fn fingerprint(&self) -> u64 {
        let mut h = crate::hash::FNV1A_OFFSET_BASIS;
        for bytes in [
            self.name.as_bytes(),
            self.description.as_bytes(),
            self.input_schema.to_string().as_bytes(),
        ] {
            for &b in bytes {
                h ^= u64::from(b);
                h = h.wrapping_mul(crate::hash::FNV1A_PRIME);
            }
            h ^= 0xff;
            h = h.wrapping_mul(crate::hash::FNV1A_PRIME);
        }
        if let Some(ann) = &self.annotations {
            let s = serde_json::to_string(ann).unwrap_or_default();
            for &b in s.as_bytes() {
                h ^= u64::from(b);
                h = h.wrapping_mul(crate::hash::FNV1A_PRIME);
            }
        }
        h
    }
}

/// How a compressed parameter key maps back to raw upstream JSON Schema fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParamExpansion {
    /// Single raw parameter name (e.g. `ch` -> `channel_id`).
    Single(String),
    /// Combined slash-delimited pair (e.g. `R` = `owner/repo` -> `owner` + `repo`).
    SlashPair { first: String, second: String },
}

/// Compiled metadata for a single tool, including its telegraphic signature
/// and reverse parameter mapping.
#[derive(Debug, Clone, PartialEq)]
pub struct CompiledTool {
    pub alias: String,
    pub js_ident: String,
    pub server: String,
    pub raw_name: String,
    pub description: String,
    pub risk: RiskTier,
    pub signature: String,
    pub raw_param_names: Vec<String>,
    pub reverse_params: BTreeMap<String, ParamExpansion>,
    pub fingerprint: u64,
}

/// Output of [`compile_catalog`].
#[derive(Debug, Clone)]
pub struct CompiledCatalog {
    pub prompt: String,
    pub raw_chars: usize,
    pub compiled_chars: usize,
    pub raw_tokens_est: usize,
    pub compiled_tokens_est: usize,
    pub aliases: AliasTable,
    pub tools: Vec<CompiledTool>,
    alias_index: BTreeMap<String, usize>,
}

impl CompiledCatalog {
    /// Look up a compiled tool by its telegraphic alias.
    pub fn get_tool(&self, alias: &str) -> Option<&CompiledTool> {
        self.alias_index.get(alias).map(|&idx| &self.tools[idx])
    }

    /// Expand compressed/hoisted arguments back into the raw upstream JSON Schema
    /// field names before forwarding to an upstream `rmcp` server.
    pub fn expand_args(&self, alias: &str, args: &Value) -> Value {
        let Some(tool) = self.get_tool(alias) else {
            return args.clone();
        };
        let Some(obj) = args.as_object() else {
            return args.clone();
        };

        let mut out = Map::with_capacity(obj.len() + 1);
        for (k, v) in obj {
            match tool.reverse_params.get(k) {
                Some(ParamExpansion::Single(raw)) => {
                    out.insert(raw.clone(), v.clone());
                }
                Some(ParamExpansion::SlashPair { first, second }) => {
                    if let Some(s) = v.as_str()
                        && let Some((a, b)) = s.split_once('/')
                    {
                        out.insert(first.clone(), Value::String(a.to_owned()));
                        out.insert(second.clone(), Value::String(b.to_owned()));
                        continue;
                    }
                    out.insert(k.clone(), v.clone());
                }
                None => {
                    out.insert(k.clone(), v.clone());
                }
            }
        }
        Value::Object(out)
    }

    /// Format a crisp, self-correcting error message including the tool's signature.
    pub fn format_arg_error(&self, alias: &str, reason: &str) -> String {
        match self.get_tool(alias) {
            Some(tool) => format!("ERR {alias}: {reason}. Expected: {}", tool.signature),
            None => format_arg_error(alias, reason),
        }
    }
}

/// Standalone self-correcting argument error formatter.
pub fn format_arg_error(alias: &str, reason: &str) -> String {
    format!("ERR {alias}: {reason}")
}

/// Compile upstream MCP tool schemas into a telegraphic catalog with `PTRS:` hoisting,
/// fail-closed risk badges, and `hot_limit` collapsing.
pub fn compile_catalog(tools: &[UpstreamTool], hot_limit: usize) -> CompiledCatalog {
    let mut raw_chars = 0usize;
    let mut server_groups: BTreeMap<&str, Vec<&UpstreamTool>> = BTreeMap::new();
    for t in tools {
        raw_chars += t.name.len() + t.description.len() + t.input_schema.to_string().len();
        server_groups.entry(t.server.as_str()).or_default().push(t);
    }

    // 1. Detect hoisted parameters (>= 40% frequency within a server, min 2 tools).
    let mut hoisted_by_server: BTreeMap<String, HoistedServerPtrs> = BTreeMap::new();
    let mut ptr_header_items: Vec<String> = Vec::new();
    let mut seen_ptr_labels: HashSet<String> = HashSet::new();

    for (server, group) in &server_groups {
        if group.len() < 2 {
            continue;
        }
        let mut freq: BTreeMap<String, usize> = BTreeMap::new();
        for t in group {
            if let Some(props) = t.input_schema.get("properties").and_then(Value::as_object) {
                for key in props.keys() {
                    *freq.entry(key.clone()).or_insert(0) += 1;
                }
            }
        }

        let total = group.len();
        let mut hoisted = HoistedServerPtrs::default();
        let has_owner = freq.get("owner").is_some_and(|&c| c * 10 >= total * 4 && c >= 2);
        let has_repo = freq.get("repo").is_some_and(|&c| c * 10 >= total * 4 && c >= 2);

        if has_owner && has_repo {
            hoisted.repo_pair_key = Some("R".to_owned());
            let label = "R=owner/repo".to_owned();
            if seen_ptr_labels.insert(label.clone()) {
                ptr_header_items.push(label);
            }
        }

        for (param, count) in freq {
            if count * 10 < total * 4 || count < 2 {
                continue;
            }
            if has_owner && has_repo && (param == "owner" || param == "repo") {
                continue;
            }
            let short = shorten_param(&param, &hoisted.used_shorts);
            hoisted.used_shorts.insert(short.clone());
            let label = format!("{short}={param}");
            if seen_ptr_labels.insert(label.clone()) {
                ptr_header_items.push(label);
            }
            hoisted.single.insert(param, short);
        }

        if hoisted.repo_pair_key.is_some() || !hoisted.single.is_empty() {
            hoisted_by_server.insert((*server).to_owned(), hoisted);
        }
    }

    // 2. Compile each tool deterministically.
    let mut aliases = AliasTable::default();
    let mut compiled_tools = Vec::with_capacity(tools.len());
    let mut alias_index = BTreeMap::new();

    for t in tools {
        let (alias, js_ident) = aliases.register(&t.server, &t.name);
        let risk = classify_risk(t.annotations.as_ref());
        let hoisted = hoisted_by_server.get(&t.server);
        let (sig_params, reverse_params, raw_param_names) =
            compile_params(&t.input_schema, hoisted);
        let desc_short = truncate_words(&t.description, 8);
        let badge = risk_badge(risk);
        let signature = if desc_short.is_empty() {
            format!("- {alias}({}) {badge}", sig_params.join(","))
        } else {
            format!("- {alias}({}) {badge} #{desc_short}", sig_params.join(","))
        };

        let idx = compiled_tools.len();
        alias_index.insert(alias.clone(), idx);
        compiled_tools.push(CompiledTool {
            alias,
            js_ident,
            server: t.server.clone(),
            raw_name: t.name.clone(),
            description: t.description.clone(),
            risk,
            signature,
            raw_param_names,
            reverse_params,
            fingerprint: t.fingerprint(),
        });
    }

    // 3. Assemble prompt with hot/cold split.
    let mut lines: Vec<String> = Vec::new();
    if !ptr_header_items.is_empty() {
        lines.push(format!("PTRS: {}", ptr_header_items.join(", ")));
    }
    lines.push("OUT: results arrive in dw-out using TOON [N]{cols}: tables, @base= prefixes, unchanged:/diff() deltas, or @h:id stubs (inspect via mem.grep(h,q,ctx?) / mem.slice(h,off?,lim?) or ptc mem.get(\"@h:id\")).".to_owned());

    let hot_count = compiled_tools.len().min(hot_limit);
    for tool in compiled_tools.iter().take(hot_count) {
        lines.push(tool.signature.clone());
    }

    if compiled_tools.len() > hot_count {
        let mut cold_by_prefix: BTreeMap<String, usize> = BTreeMap::new();
        for tool in compiled_tools.iter().skip(hot_count) {
            let prefix = tool
                .alias
                .split('.')
                .next()
                .unwrap_or(&tool.server)
                .to_owned();
            *cold_by_prefix.entry(prefix).or_insert(0) += 1;
        }
        lines.push("- mcp.find(q,lim?:5) [R] #Search cold tools".to_owned());
        for (prefix, count) in cold_by_prefix {
            lines.push(format!("+{count} {prefix}.* tools -> use mcp.find(q)"));
        }
    }

    let prompt = lines.join("\n");
    let compiled_chars = prompt.len();
    let raw_tokens_est = raw_chars.div_ceil(4);
    let compiled_tokens_est = compiled_chars.div_ceil(4);

    CompiledCatalog {
        prompt,
        raw_chars,
        compiled_chars,
        raw_tokens_est,
        compiled_tokens_est,
        aliases,
        tools: compiled_tools,
        alias_index,
    }
}

#[derive(Default)]
struct HoistedServerPtrs {
    repo_pair_key: Option<String>,
    single: BTreeMap<String, String>,
    used_shorts: HashSet<String>,
}

fn compile_params(
    schema: &Value,
    hoisted: Option<&HoistedServerPtrs>,
) -> (Vec<String>, BTreeMap<String, ParamExpansion>, Vec<String>) {
    let mut sig_params = Vec::new();
    let mut reverse_params = BTreeMap::new();
    let mut raw_param_names = Vec::new();

    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return (sig_params, reverse_params, raw_param_names);
    };

    let required: HashSet<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();

    let mut used_shorts: HashSet<String> = HashSet::new();
    if let Some(h) = hoisted {
        if h.repo_pair_key.is_some() {
            used_shorts.insert("R".to_owned());
        }
        used_shorts.extend(h.single.values().cloned());
    }

    let has_owner = props.contains_key("owner");
    let has_repo = props.contains_key("repo");
    let mut emitted_r = false;

    // Emit required params first, then optional params.
    let mut ordered_keys: Vec<&String> = props.keys().collect();
    ordered_keys.sort_by_key(|k| (!required.contains(k.as_str()), k.as_str()));

    for raw_key in ordered_keys {
        raw_param_names.push(raw_key.clone());
        let prop_val = &props[raw_key];
        let is_req = required.contains(raw_key.as_str());
        let is_arr = prop_val.get("type").and_then(Value::as_str) == Some("array");

        if let Some(h) = hoisted
            && h.repo_pair_key.is_some()
            && has_owner
            && has_repo
            && (raw_key == "owner" || raw_key == "repo")
        {
            if !emitted_r {
                emitted_r = true;
                let r_req = required.contains("owner") || required.contains("repo");
                let suffix = if r_req { "" } else { "?" };
                sig_params.push(format!("R{suffix}"));
                reverse_params.insert(
                    "R".to_owned(),
                    ParamExpansion::SlashPair {
                        first: "owner".to_owned(),
                        second: "repo".to_owned(),
                    },
                );
            }
            continue;
        }

        let short = if let Some(s) = hoisted.and_then(|h| h.single.get(raw_key)) {
            s.clone()
        } else {
            let s = shorten_param(raw_key, &used_shorts);
            used_shorts.insert(s.clone());
            s
        };

        reverse_params.insert(short.clone(), ParamExpansion::Single(raw_key.clone()));

        let opt = if is_req { "" } else { "?" };
        let arr = if is_arr { "[]" } else { "" };
        sig_params.push(format!("{short}{opt}{arr}"));
    }

    (sig_params, reverse_params, raw_param_names)
}

fn shorten_param(raw: &str, used: &HashSet<String>) -> String {
    let preferred = match raw {
        "title" => "t",
        "body" => "b",
        "labels" => "lbl",
        "channel_id" | "channel" => "ch",
        "query" => "q",
        "limit" => "lim",
        "path" => "p",
        "content" => "c",
        "message" | "text" => "msg",
        "state" => "st",
        "number" => "num",
        "assignee" | "assignees" => "asn",
        _ => "",
    };

    if !preferred.is_empty() && !used.contains(preferred) {
        return preferred.to_owned();
    }

    let clean: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let base: String = if clean.len() <= 3 {
        clean
    } else {
        clean.chars().take(3).collect()
    };

    if !base.is_empty() && !used.contains(&base) {
        return base;
    }

    let mut n = 2usize;
    loop {
        let candidate = format!("{base}{n}");
        if !used.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

fn truncate_words(s: &str, max_words: usize) -> String {
    let words: Vec<&str> = s.split_whitespace().take(max_words).collect();
    words.join(" ")
}
