//! Tiny mock `rmcp 3.10` stdio echo/calc server used by `gateway_tests`.

use std::sync::Arc;

use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, ListToolsResult,
    PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool, ToolAnnotations,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData as McpError, RoleServer, ServerHandler, ServiceExt};
use serde_json::{Map, Value, json};

#[derive(Clone, Default)]
struct MockServer;

impl ServerHandler for MockServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let mut echo_schema = Map::new();
        echo_schema.insert("type".into(), json!("object"));
        echo_schema.insert(
            "properties".into(),
            json!({
                "owner": {"type": "string"},
                "repo": {"type": "string"},
                "title": {"type": "string"}
            }),
        );
        echo_schema.insert("required".into(), json!(["owner", "repo", "title"]));

        let mut calc_schema = Map::new();
        calc_schema.insert("type".into(), json!("object"));
        calc_schema.insert(
            "properties".into(),
            json!({
                "a": {"type": "number"},
                "b": {"type": "number"}
            }),
        );
        calc_schema.insert("required".into(), json!(["a", "b"]));

        let read_only = ToolAnnotations::new().read_only(true).destructive(false);

        let echo_tool = Tool::new(
            "get_echo",
            "Echoes owner, repo, and title to validate uncompressed upstream args",
            Arc::new(echo_schema),
        )
        .with_annotations(read_only.clone());

        let calc_tool = Tool::new(
            "get_sum",
            "Adds two numbers a and b",
            Arc::new(calc_schema),
        )
        .with_annotations(read_only.clone());

        let mut note_schema = Map::new();
        note_schema.insert("type".into(), json!("object"));
        note_schema.insert(
            "properties".into(),
            json!({
                "owner": {"type": "string"},
                "repo": {"type": "string"},
                "body": {"type": "string"}
            }),
        );
        note_schema.insert("required".into(), json!(["owner", "repo", "body"]));
        let note_tool = Tool::new(
            "get_note",
            "Reads a repo note",
            Arc::new(note_schema),
        )
        .with_annotations(read_only);

        Ok(ListToolsResult::with_all_items(vec![
            echo_tool, calc_tool, note_tool,
        ]))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = request.arguments.unwrap_or_default();
        match request.name.as_ref() {
            "get_echo" => {
                // Strictly validate uncompressed raw upstream field names.
                let owner = args
                    .get("owner")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::invalid_params("missing raw 'owner'", None))?;
                let repo = args
                    .get("repo")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::invalid_params("missing raw 'repo'", None))?;
                let title = args
                    .get("title")
                    .and_then(Value::as_str)
                    .ok_or_else(|| McpError::invalid_params("missing raw 'title'", None))?;
                let out = json!({"owner": owner, "repo": repo, "title": title});
                Ok(CallToolResult::success(vec![ContentBlock::text(out.to_string())]).into())
            }
            "get_sum" => {
                let a = args.get("a").and_then(Value::as_f64).unwrap_or(0.0);
                let b = args.get("b").and_then(Value::as_f64).unwrap_or(0.0);
                let out = json!({"sum": a + b});
                Ok(CallToolResult::success(vec![ContentBlock::text(out.to_string())]).into())
            }
            _other => Err(McpError::method_not_found::<
                rmcp::model::CallToolRequestMethod,
            >()),
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let service = MockServer
        .serve(rmcp::transport::stdio())
        .await?;
    service.waiting().await?;
    Ok(())
}
