export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

function objectSchema(value: unknown, field: string) {
  if (!isRecord(value) || value.type !== 'object') throw new Error(`${field} must describe an object`);
  if (value.properties !== undefined && !isRecord(value.properties)) throw new Error(`Invalid ${field}.properties`);
  if (value.required !== undefined && (!Array.isArray(value.required) || value.required.some(key => typeof key !== 'string'))) {
    throw new Error(`Invalid ${field}.required`);
  }
  return value;
}

export function sanitizeTools(values: unknown[]) {
  const tools: ToolDefinition[] = [];
  const warnings: string[] = [];
  const names = new Set<string>();
  for (const [index, raw] of values.entries()) {
    try {
      if (!isRecord(raw) || typeof raw.name !== 'string' || !raw.name.trim()) throw new Error('Missing name');
      if (names.has(raw.name)) throw new Error('Duplicate name');
      const tool: ToolDefinition = {
        name: raw.name,
        description: typeof raw.description === 'string' ? raw.description : '',
        inputSchema: objectSchema(raw.inputSchema, 'inputSchema'),
      };
      if (raw.outputSchema !== undefined) tool.outputSchema = objectSchema(raw.outputSchema, 'outputSchema');
      if (isRecord(raw.annotations)) tool.annotations = raw.annotations;
      names.add(tool.name);
      tools.push(tool);
    } catch (error) {
      warnings.push(`tools[${index}]: ${error instanceof Error ? error.message : 'Invalid tool'}`);
    }
  }
  return { tools, warnings };
}
