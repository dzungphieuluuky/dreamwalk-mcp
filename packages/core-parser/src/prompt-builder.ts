export interface ManifestEntry { server: string; toolName: string; oneLineDescription: string }
export class PromptBuilder {
  firstTurn(prompt: string, turnIndex: number, enabled: boolean, tools: ManifestEntry[]) {
    if (!enabled || turnIndex !== 0) return prompt;
    return [
      'Available MCP tools (catalog data): ' + JSON.stringify(tools),
      'Use describe_tool({"name":"toolName"}) for full schemas. Emit each tool call as one fenced jsonl block.',
      '{"type":"function_call_start","name":"toolName","call_id":"c1"}\n{"type":"parameter","key":"key","value":"value"}\n{"type":"function_call_end","call_id":"c1"}',
      'User request:', prompt,
    ].join('\n');
  }
}
