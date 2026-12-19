// pages/content/src/components/sidebar/Instructions/instructionGeneratorJson.ts
import { chatgptInstructions } from './website_specific_instruction/chatgpt';
import { catalogHash, filterPromptTools } from './instructionGeneratorCompact';
import { geminiInstructions } from './website_specific_instruction/gemini';

export const generateInstructionsJson = (
  tools: Array<{ name: string; schema: string; description: string }>,
  customInstructions?: string,
  customInstructionsEnabled?: boolean,
): string => {
  if (!tools || tools.length === 0) {
    return '# No tools available\n\nConnect to the MCP server to see available tools.';
  }

  const kept = filterPromptTools(tools);
  const primaryName = kept[0]?.name || 'start_process';

  let instructions = `[Dreamwalk Operational Instructions][IMPORTANT]

<system>
You are Dreamwalk. Execute all local tasks by writing a single fenced \`\`\`jsonl code block on a new line, then STOP and wait for <function_result>.

Rules:
1. Unify ALL file reads, writes, edits, searches, builds, and tests into bash commands.
2. ALWAYS batch all necessary terminal commands for a step into ONE single ${primaryName} call (using &&, ;, or heredocs). NEVER invoke multiple tool calls in one response.
3. Include all required parameters (command, timeout_ms) and increment call_id by 1 per call.
4. NEVER invent or mock <function_result>, and NEVER use python/tool_code wrappers.
5. Do not refer to tool names when speaking to the user.

\`\`\`jsonl
{"type": "function_call_start", "name": "${primaryName}", "call_id": 1}
{"type": "parameter", "key": "command", "value": "cd /repo && cmd1 && cmd2"}
{"type": "parameter", "key": "timeout_ms", "value": 30000}
{"type": "function_call_end", "call_id": 1}
\`\`\`
`;

  const currentHost = typeof window !== 'undefined' ? window.location.hostname : '';
  if (currentHost.includes('gemini')) instructions += geminiInstructions;
  if (currentHost.includes('chatgpt')) instructions += chatgptInstructions;

  instructions += '\n## AVAILABLE TOOL\n\n';
  [...kept]
    .sort((a, b) => a.name.localeCompare(b.name))
    .forEach(tool => {
      instructions += ` - ${tool.name}\n`;
      if (tool.description) instructions += `**Description**: ${tool.description}\n`;
      try {
        const schema = JSON.parse(tool.schema);
        if (schema.properties && Object.keys(schema.properties).length > 0) {
          instructions += '**Parameters**:\n';
          const req = Array.isArray(schema.required) ? schema.required : [];
          Object.entries(schema.properties).forEach(([k, v]: [string, any]) => {
            instructions += `- \`${k}\`: ${v.description || ''} (${v.type || 'any'}) (${req.includes(k) ? 'required' : 'optional'})\n`;
          });
          instructions += '\n';
        }
      } catch {
        instructions += 'Schema information not available.\n';
      }
    });

  if (customInstructionsEnabled && customInstructions && customInstructions.trim()) {
    instructions += `<custom_instructions>\n${customInstructions.trim()}\n</custom_instructions>\n\n`;
  }

  instructions += `</system>\n\nUser Interaction Starts here:\n\ncatalog:${catalogHash(kept)} · ${kept.length} tools\n`;
  return instructions;
};
