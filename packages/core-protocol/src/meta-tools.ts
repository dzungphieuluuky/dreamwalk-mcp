import type { ToolDefinition } from './schema-sanitizer';

export class ToolCatalog {
  private readonly definitions = new Map<string, ToolDefinition>();

  constructor(readonly server: string, tools: ToolDefinition[]) {
    for (const tool of tools) this.definitions.set(tool.name, tool);
  }

  manifest() {
    return Array.from(this.definitions.values(), tool => ({
      server: this.server, toolName: tool.name, oneLineDescription: tool.description.replace(/\s+/g, ' ').trim(),
    }));
  }

  describe_tool({ name }: { name: string }): ToolDefinition {
    const tool = this.definitions.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    return structuredClone(tool);
  }
}
