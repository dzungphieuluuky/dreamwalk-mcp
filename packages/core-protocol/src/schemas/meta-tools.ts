import { Type, type Static } from 'typebox';
import { defineTool, projectToolSchemas, type ToolTextContent } from '../define-tool';

const MAX_BATCH_CALLS = 10;

const ToolLookupParamsSchema = Type.Object(
  {
    query: Type.String({ minLength: 1, description: 'Search query describing the needed capability or tool.' }),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 20,
        default: 8,
        description: 'Maximum matching tools to return (default 8).',
      }),
    ),
  },
  { additionalProperties: false },
);

const GetToolSchemaSingleBranch = Type.Object({ name: Type.String({ minLength: 1 }) }, { additionalProperties: false });

const GetToolSchemaBatchBranch = Type.Object(
  { names: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }) },
  { additionalProperties: false },
);

const GetToolSchemaParamsSchema = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, description: 'Single tool name to inspect.' })),
    names: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: 'List of tool names to inspect.' }),
    ),
  },
  {
    additionalProperties: false,
    oneOf: [GetToolSchemaSingleBranch, GetToolSchemaBatchBranch],
  },
);

const GetToolResultRangeSnakeBranch = Type.Object(
  {
    call_id: Type.String({ minLength: 1 }),
    start_line: Type.Optional(Type.Integer({ minimum: 1 })),
    end_line: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

const GetToolResultRangeCamelBranch = Type.Object(
  {
    callId: Type.String({ minLength: 1 }),
    start_line: Type.Optional(Type.Integer({ minimum: 1 })),
    end_line: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

const GetToolResultRangeParamsSchema = Type.Object(
  {
    call_id: Type.Optional(Type.String({ minLength: 1, description: 'Stored truncated result call_id.' })),
    callId: Type.Optional(Type.String({ minLength: 1, description: 'Alias for call_id.' })),
    start_line: Type.Optional(Type.Integer({ minimum: 1, description: '1-indexed start line (inclusive).' })),
    end_line: Type.Optional(Type.Integer({ minimum: 1, description: '1-indexed end line (inclusive).' })),
  },
  {
    additionalProperties: false,
    oneOf: [GetToolResultRangeSnakeBranch, GetToolResultRangeCamelBranch],
  },
);

const BatchCallItemSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

const BatchCallParamsSchema = Type.Object(
  {
    calls: Type.Array(BatchCallItemSchema, {
      minItems: 1,
      maxItems: MAX_BATCH_CALLS,
      description: `Tool calls to execute sequentially (1-${MAX_BATCH_CALLS}).`,
    }),
  },
  { additionalProperties: false },
);

export type ToolLookupArgs = Static<typeof ToolLookupParamsSchema>;
export type GetToolSchemaArgs = Static<typeof GetToolSchemaSingleBranch> | Static<typeof GetToolSchemaBatchBranch>;
export type GetToolResultRangeArgs =
  Static<typeof GetToolResultRangeSnakeBranch> | Static<typeof GetToolResultRangeCamelBranch>;
export type BatchCallArgs = Static<typeof BatchCallParamsSchema>;

const BatchCallResultItemSchema = Type.Object(
  {
    name: Type.String(),
    isError: Type.Boolean(),
    text: Type.String(),
  },
  { additionalProperties: false },
);

export const BatchCallOutputSchema = Type.Object(
  {
    results: Type.Array(BatchCallResultItemSchema),
  },
  { additionalProperties: false },
);

export type BatchCallOutput = Static<typeof BatchCallOutputSchema>;

export function renderBatchCallOutput(_args: BatchCallArgs, value: BatchCallOutput): ToolTextContent[] {
  const failed = value.results.filter(result => result.isError).length;
  const sections = value.results.map(
    ({ name, isError, text }, i) => `## ${i + 1}. ${name || '(unnamed)'} — ${isError ? 'ERROR' : 'ok'}\n${text}`,
  );
  return [
    {
      type: 'text',
      text: `Batch of ${value.results.length} calls (${value.results.length - failed} ok, ${failed} failed):\n\n${sections.join('\n\n')}`,
    },
  ];
}

const noopExecute = () => {
  throw new Error('Schema-only meta-tool definition; execute via pages/content/src/core/metaTools.ts');
};

export const META_TOOL_DEFINITIONS = [
  defineTool({
    name: 'tool_lookup',
    description:
      'Search available tools by keyword and return ranked matches with compact signatures for the top hits.',
    parameters: ToolLookupParamsSchema,
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'get_tool_schema',
    description: 'Return the full description and JSON input schema for one or more tools by name.',
    parameters: GetToolSchemaParamsSchema,
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'get_tool_result_range',
    description: 'Read a line range from a previously truncated tool result stored by call_id.',
    parameters: GetToolResultRangeParamsSchema,
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'batch_call',
    description: `Execute 1-${MAX_BATCH_CALLS} independent tool calls sequentially through the standard call pipeline.`,
    parameters: BatchCallParamsSchema,
    output: { schema: BatchCallOutputSchema, render: renderBatchCallOutput },
    annotations: { readOnlyHint: false, destructiveHint: false },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
] as const;

export const META_TOOL_SCHEMAS = projectToolSchemas(META_TOOL_DEFINITIONS);
