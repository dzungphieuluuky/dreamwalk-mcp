use dw_core::compiler::{
    ToolAnnotations, UpstreamTool, classify_risk, compile_catalog, find_tools,
};
use dw_core::protocol::RiskTier;
use serde_json::json;

fn verbose_schema(props: serde_json::Value, required: &[&str]) -> serde_json::Value {
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "additionalProperties": false,
        "properties": props,
        "required": required
    })
}

fn build_25_tool_fixture() -> Vec<UpstreamTool> {
    let mut tools = Vec::new();

    // 10 GitHub tools (owner + repo present on >= 40%, so R=owner/repo is hoisted)
    let gh_specs = [
        ("create_issue", "Create a new GitHub issue in the repository with title, body, and optional labels", Some(false), Some(false)),
        ("get_issue", "Fetch a single GitHub issue by its numeric identifier and return full metadata", Some(true), Some(false)),
        ("list_issues", "List open and closed GitHub issues matching filter criteria in a repository", Some(true), Some(false)),
        ("update_issue", "Update an existing GitHub issue title, body, state, or assigned labels", Some(false), Some(false)),
        ("delete_issue", "Permanently delete a GitHub issue from the repository if permitted", Some(false), Some(true)),
        ("create_pull_request", "Open a new pull request from head branch to base branch in repository", Some(false), Some(false)),
        ("get_pull_request", "Retrieve detailed metadata and diff statistics for a pull request", Some(true), Some(false)),
        ("list_pull_requests", "List pull requests in a repository filtered by branch and state", Some(true), Some(false)),
        ("merge_pull_request", "Merge an approved pull request into the target base branch", Some(false), Some(false)),
        ("list_commits", "List recent commits on a branch with author and timestamp metadata", Some(true), Some(false)),
    ];

    for (name, desc, ro, destr) in gh_specs {
        tools.push(UpstreamTool {
            server: "github".into(),
            name: name.into(),
            description: desc.into(),
            input_schema: verbose_schema(
                json!({
                    "owner": {"type": "string", "description": "The account owner of the repository. The name is not case sensitive."},
                    "repo": {"type": "string", "description": "The name of the repository without the .git extension."},
                    "title": {"type": "string", "description": "The title of the issue or pull request."},
                    "body": {"type": "string", "description": "The contents of the issue or pull request in markdown format."},
                    "labels": {"type": "array", "items": {"type": "string"}, "description": "Labels to associate with this issue."},
                    "state": {"type": "string", "description": "State of the item, either open or closed."}
                }),
                &["owner", "repo", "title"],
            ),
            annotations: Some(ToolAnnotations {
                read_only_hint: ro,
                destructive_hint: destr,
                ..Default::default()
            }),
        });
    }

    // 8 Filesystem tools
    let fs_specs = [
        ("read_file", "Read the complete contents of a file from the local filesystem", Some(true), Some(false)),
        ("write_file", "Create a new file or completely overwrite an existing file with new content", Some(false), Some(false)),
        ("edit_file", "Make line-based edits to a text file on disk", Some(false), Some(false)),
        ("list_directory", "Get a detailed listing of all files and directories in a specified path", Some(true), Some(false)),
        ("create_directory", "Create a new directory or ensure a directory tree exists on disk", Some(false), Some(false)),
        ("move_file", "Move or rename files and directories from source to destination path", Some(false), Some(false)),
        ("delete_file", "Delete a file permanently from the local filesystem", Some(false), Some(true)),
        ("search_files", "Recursively search for files and directories matching a glob pattern", Some(true), Some(false)),
    ];

    for (name, desc, ro, destr) in fs_specs {
        tools.push(UpstreamTool {
            server: "filesystem".into(),
            name: name.into(),
            description: desc.into(),
            input_schema: verbose_schema(
                json!({
                    "path": {"type": "string", "description": "Absolute or workspace-relative filesystem path to operate on."},
                    "content": {"type": "string", "description": "UTF-8 text content to write into the target file."},
                    "query": {"type": "string", "description": "Search pattern or glob expression to match entries."}
                }),
                &["path"],
            ),
            annotations: Some(ToolAnnotations {
                read_only_hint: ro,
                destructive_hint: destr,
                ..Default::default()
            }),
        });
    }

    // 7 Slack tools (including unannotated tool to verify fail-closed default)
    let sl_specs: [(&str, &str, Option<ToolAnnotations>); 7] = [
        ("post_message", "Post a new message to a Slack channel or thread", None),
        ("list_channels", "List all public and private Slack channels in the workspace", Some(ToolAnnotations { read_only_hint: Some(true), ..Default::default() })),
        ("get_channel_history", "Fetch recent message history from a Slack channel", Some(ToolAnnotations { read_only_hint: Some(true), ..Default::default() })),
        ("update_message", "Update the text content of an existing Slack message", Some(ToolAnnotations { read_only_hint: Some(false), ..Default::default() })),
        ("delete_message", "Delete a Slack message permanently from a channel", Some(ToolAnnotations { destructive_hint: Some(true), ..Default::default() })),
        ("add_reaction", "Add an emoji reaction to a specific Slack message", None),
        ("search_messages", "Search Slack messages across channels matching a query string", Some(ToolAnnotations { read_only_hint: Some(true), ..Default::default() })),
    ];

    for (name, desc, ann) in sl_specs {
        tools.push(UpstreamTool {
            server: "slack".into(),
            name: name.into(),
            description: desc.into(),
            input_schema: verbose_schema(
                json!({
                    "channel_id": {"type": "string", "description": "The unique Slack channel identifier such as C12345678."},
                    "text": {"type": "string", "description": "The message text payload formatted in Slack mrkdwn."},
                    "query": {"type": "string", "description": "Full-text search query string for Slack messages."}
                }),
                &["channel_id"],
            ),
            annotations: ann,
        });
    }

    assert_eq!(tools.len(), 25);
    tools
}

#[test]
fn compiles_25_schemas_under_25_percent_and_supports_find_and_reverse_expand() {
    let tools = build_25_tool_fixture();
    let catalog = compile_catalog(&tools, 12);

    // 1. Prompt must be < 25% of raw JSON Schema size.
    assert!(
        catalog.compiled_chars * 4 < catalog.raw_chars,
        "compiled={} raw={}",
        catalog.compiled_chars,
        catalog.raw_chars
    );

    // 2. Hoisted PTRS header should contain R=owner/repo.
    assert!(catalog.prompt.contains("PTRS:"));
    assert!(catalog.prompt.contains("R=owner/repo"));
    assert!(catalog.prompt.contains("mcp.find(q,lim?:5)"));

    // 3. mcp.find("slack") returns compiled Slack signatures even when collapsed.
    let hits = find_tools(&catalog, "slack", 10);
    assert_eq!(hits.len(), 7);
    assert!(hits.iter().all(|h| h.tool.server == "slack"));
    assert!(hits.iter().any(|h| h.tool.signature.contains("sl.")));

    // 4. Unannotated Slack tool classifies as RiskTier::Mutating (fail-closed).
    let post_msg = catalog
        .tools
        .iter()
        .find(|t| t.server == "slack" && t.raw_name == "post_message")
        .unwrap();
    assert_eq!(post_msg.risk, RiskTier::Mutating);
    assert_eq!(classify_risk(None), RiskTier::Mutating);

    // 5. Reverse argument expansion restores raw upstream JSON schema keys.
    let expanded = catalog.expand_args(
        "gh.iss+",
        &json!({
            "R": "acme/core",
            "t": "Sync bug",
            "b": "Body text",
            "lbl": ["bug"]
        }),
    );
    assert_eq!(
        expanded,
        json!({
            "owner": "acme",
            "repo": "core",
            "title": "Sync bug",
            "body": "Body text",
            "labels": ["bug"]
        })
    );

    // 6. Self-correcting error includes signature.
    let err = catalog.format_arg_error("gh.iss+", "missing required field 't'");
    assert!(err.contains("gh.iss+("));
}
