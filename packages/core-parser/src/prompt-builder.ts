export interface ManifestEntry { server: string; toolName: string; oneLineDescription: string }
export class PromptBuilder {
  firstTurn(prompt: string, turnIndex: number, enabled: boolean, tools: ManifestEntry[]) {
    if (!enabled || turnIndex !== 0) return prompt;
    return [
      'Available MCP tools (catalog data): ' + JSON.stringify(tools),
      'Use describe_tool({"name":"toolName"}) for full schemas. Emit each tool call as one antml block; string values are raw literal text (no JSON escaping), object/array values use type="json".',
      '<function_calls><invoke name="toolName" call_id="c1"><parameter name="key">value</parameter></invoke></function_calls>',
      'User request:', prompt,
    ].join('\n');
  }
}
