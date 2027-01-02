import { hasCommandInput, isProcessTool, toolCapability } from '../../../packages/core-protocol/src/tool-identity';

export type ProcessArgs = { command?: unknown; shell?: unknown; action?: unknown; job_id?: unknown } | undefined;

export interface ToolHints {
  providerId?: string;
  commandCompatible?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
}

export function toolHints(tool: {
  providerId?: string;
  annotations?: Record<string, unknown>;
  inputSchema?: unknown;
  input_schema?: unknown;
}): ToolHints {
  return {
    providerId: tool.providerId,
    commandCompatible:
      tool.inputSchema === undefined && tool.input_schema === undefined
        ? undefined
        : hasCommandInput(tool.inputSchema ?? tool.input_schema) === true,
    readOnly: typeof tool.annotations?.readOnlyHint === 'boolean' ? tool.annotations.readOnlyHint : undefined,
    destructive: tool.annotations?.destructiveHint === true,
  };
}

export function callEffect(name: string, args: ProcessArgs, hints: ToolHints = {}) {
  if (hints.providerId === 'dreamwalk' && toolCapability(name, hints.providerId) === 'job') {
    return (args as { action?: unknown } | undefined)?.action === 'read' ? 'readonly' : 'mutating';
  }
  if (hints.commandCompatible !== false && isProcessTool(name, hints.providerId)) {
    return 'shell';
  }
  if (hints.destructive || hints.readOnly === false) return 'mutating';
  return hints.readOnly === true ? 'readonly' : 'unknown';
}
