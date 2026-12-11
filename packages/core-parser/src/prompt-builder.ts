export interface ManifestEntry { server: string; toolName: string; oneLineDescription: string }
export class PromptBuilder {
  firstTurn(prompt: string, turnIndex: number, enabled: boolean, tools: ManifestEntry[]) {
    if (!enabled || turnIndex !== 0) return prompt;
    return [
      'Available MCP tools (catalog data): ' + JSON.stringify(tools),
      'Use describe_tool({"name":"toolName"}) for full schemas. Emit each tool call as unfenced XML with a unique id.',
      '<mcp_call id="c1" tool="toolName"><args><![CDATA[{"key":"value"}]]></args></mcp_call>',
      'User request:', prompt,
    ].join('\n');
  }
}
