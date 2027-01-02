import { formatJobOutput, formatJobStart } from '../job-output';
import { Type, type Static } from 'typebox';
import { defineTool, projectToolSchemas, StringEnum, type ToolTextContent } from '../define-tool';

export const DEFAULT_READ_MAX_LINES = 250;
export const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_READ_MAX_BYTES = 65_536;
export const MAX_READ_MAX_BYTES = 262_144;
export const MAX_SH_STREAM_BYTES = 131_072;
export const DEFAULT_SH_TIMEOUT_MS = 30_000;
export const MIN_SH_TIMEOUT_MS = 100;
export const MAX_SH_TIMEOUT_MS = 300_000;
export const DEFAULT_SEARCH_MAX_RESULTS = 50;
export const MAX_SEARCH_RESULTS = 200;

const maxReadMiB = MAX_READ_FILE_BYTES / (1024 * 1024);
const endDesc = `1-indexed end line (inclusive; defaults to ${DEFAULT_READ_MAX_LINES} lines from start when omitted).`;
const maxBytesDesc = `Maximum output bytes (default ${DEFAULT_READ_MAX_BYTES}, max ${MAX_READ_MAX_BYTES}).`;
const shTimeoutDesc = `Timeout in milliseconds (default ${DEFAULT_SH_TIMEOUT_MS}).`;
const maxResDesc = `Maximum matching lines returned (default ${DEFAULT_SEARCH_MAX_RESULTS}, max ${MAX_SEARCH_RESULTS}).`;
const patchDesc = 'Hashline PUT N.=M:, PUT <N:, PUT >N:, PUT >$: with + lines, or CUT N.=M.';

export const ReadParamsSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, description: 'Path to the file to read.' }),
    start: Type.Optional(Type.Integer({ minimum: 1, default: 1, description: '1-indexed start line (inclusive).' })),
    end: Type.Optional(Type.Integer({ minimum: 1, description: endDesc })),
    hashline: Type.Optional(
      Type.Boolean({ default: false, description: 'Include a snapshot tag and track fully returned lines.' }),
    ),
    max_bytes: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_READ_MAX_BYTES,
        default: DEFAULT_READ_MAX_BYTES,
        description: maxBytesDesc,
      }),
    ),
  },
  { additionalProperties: false },
);

// Structural-only oneOf branches: keep prose solely on top-level EditParamsSchema properties.
export const EditHashlineBranch = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    mode: Type.Optional(Type.Literal('hashline')),
    snapshot: Type.String({ pattern: '^[A-F0-9]{12}$' }),
    patch: Type.String(),
  },
  { additionalProperties: false },
);

export const EditContentBranch = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    mode: StringEnum(['write', 'append']),
    content: Type.String(),
  },
  { additionalProperties: false },
);

export const EditUndoBranch = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    mode: Type.Literal('undo'),
    snapshot: Type.String({ pattern: '^[A-F0-9]{12}$' }),
  },
  { additionalProperties: false },
);

export const EditDiscriminatedSchema = Type.Union([EditHashlineBranch, EditContentBranch, EditUndoBranch]);

export const EditParamsSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, description: 'Path to the file to edit or write.' }),
    mode: Type.Optional(
      StringEnum(['hashline', 'write', 'append', 'undo'], {
        default: 'hashline',
        description: 'Edit mode (default: hashline).',
      }),
    ),
    snapshot: Type.Optional(Type.String({ pattern: '^[A-F0-9]{12}$', description: 'Tag from a hashline read.' })),
    patch: Type.Optional(Type.String({ description: patchDesc })),
    content: Type.Optional(Type.String({ description: 'File content for write or append mode.' })),
  },
  {
    additionalProperties: false,
    oneOf: [EditHashlineBranch, EditContentBranch, EditUndoBranch],
  },
);

export const ShParamsSchema = Type.Object(
  {
    command: Type.String({ minLength: 1, description: 'Shell command to execute.' }),
    timeout_ms: Type.Optional(
      Type.Integer({
        minimum: MIN_SH_TIMEOUT_MS,
        maximum: MAX_SH_TIMEOUT_MS,
        default: DEFAULT_SH_TIMEOUT_MS,
        description: shTimeoutDesc,
      }),
    ),
    stall_timeout_ms: Type.Optional(
      Type.Integer({
        minimum: 0,
        default: 30_000,
        description: 'Stop after this many milliseconds without stdout or stderr. Set 0 for quiet commands.',
      }),
    ),
    cwd: Type.Optional(Type.String({ description: 'Working directory for the command.' })),
    shell: Type.Optional(Type.String({ description: 'Optional shell executable override.' })),
    background: Type.Optional(
      Type.Boolean({
        default: false,
        description: 'Run in background and return a job_id immediately (default: false).',
      }),
    ),
  },
  { additionalProperties: false },
);

export const SearchParamsSchema = Type.Object(
  {
    query: Type.String({ minLength: 1, description: 'Regex pattern (or literal string when fixed_strings is true).' }),
    path: Type.Optional(
      Type.String({ description: 'File or directory to search (default: current working directory).' }),
    ),
    glob: Type.Optional(Type.String({ description: 'Optional glob filter (supports braces and leading ! negation).' })),
    case_sensitive: Type.Optional(
      Type.Boolean({ default: true, description: 'Case-sensitive matching (default: true).' }),
    ),
    fixed_strings: Type.Optional(
      Type.Boolean({ default: false, description: 'Treat query as a literal string (default: false).' }),
    ),
    max_results: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_SEARCH_RESULTS,
        default: DEFAULT_SEARCH_MAX_RESULTS,
        description: maxResDesc,
      }),
    ),
  },
  { additionalProperties: false },
);

export type ReadArgs = Static<typeof ReadParamsSchema>;
export type EditArgs = Static<typeof EditDiscriminatedSchema>;
export type ShArgs = Static<typeof ShParamsSchema>;
export const JobParamsSchema = Type.Object(
  {
    action: StringEnum(['read', 'cancel'], {
      description: 'Operation: "read" streams retained output from cursor; "cancel" stops a running job.',
    }),
    job_id: Type.String({
      minLength: 1,
      maxLength: 128,
      description: 'Opaque job ID returned by dreamwalk.sh background=true.',
    }),
    cursor: Type.Optional(
      Type.Integer({ minimum: 0, default: 0, description: 'Next sequence cursor to read from (default: 0).' }),
    ),
    wait_ms: Type.Optional(
      Type.Integer({
        minimum: 0,
        maximum: 5000,
        default: 0,
        description: 'Milliseconds to wait for new output or exit when reading (0-5000, default: 0).',
      }),
    ),
  },
  { additionalProperties: false },
);

export const RunParamsSchema = Type.Object(
  {
    code: Type.String({
      minLength: 1,
      description: 'JavaScript body (Node ESM, top-level await/return) with access to the `mcp` SDK.',
    }),
    timeout_ms: Type.Optional(
      Type.Integer({
        minimum: MIN_SH_TIMEOUT_MS,
        maximum: MAX_SH_TIMEOUT_MS,
        default: 60_000,
        description: 'Execution timeout in milliseconds (default 60000).',
      }),
    ),
    cwd: Type.Optional(Type.String({ description: 'Optional working directory inside a mounted root.' })),
  },
  { additionalProperties: false },
);

export type SearchArgs = Static<typeof SearchParamsSchema>;
export type JobArgs = Static<typeof JobParamsSchema>;
export type RunArgs = Static<typeof RunParamsSchema>;

// Strictly structural output schemas (zero description prose) to minimize bundle and wire overhead.
export const ReadOutputSchema = Type.Object(
  {
    path: Type.String(),
    snapshot: Type.Optional(Type.String({ pattern: '^[A-F0-9]{12}$' })),
    start: Type.Integer({ minimum: 0 }),
    end: Type.Integer({ minimum: 0 }),
    totalLines: Type.Integer({ minimum: 0 }),
    lines: Type.Array(Type.String()),
    truncated: Type.Boolean(),
    truncationReason: Type.Optional(StringEnum(['bytes', 'lines'])),
    maxBytes: Type.Optional(Type.Integer({ minimum: 1 })),
    exceedsLength: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const EditHashlineOutputBranch = Type.Object(
  {
    mode: Type.Literal('hashline'),
    path: Type.String(),
    snapshot: Type.String({ pattern: '^[A-F0-9]{12}$' }),
    hunks: Type.Integer({ minimum: 0 }),
    added: Type.Integer({ minimum: 0 }),
    removed: Type.Integer({ minimum: 0 }),
    totalLines: Type.Integer({ minimum: 0 }),
    chainNote: Type.String(),
    diff: Type.String(),
  },
  { additionalProperties: false },
);

export const EditWriteAppendOutputBranch = Type.Object(
  {
    mode: StringEnum(['write', 'append']),
    path: Type.String(),
    bytes: Type.Integer({ minimum: 0 }),
    lines: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const EditUndoOutputBranch = Type.Object(
  { ...EditUndoBranch.properties, totalLines: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);

export const EditOutputDiscriminatedSchema = Type.Union([
  EditHashlineOutputBranch,
  EditWriteAppendOutputBranch,
  EditUndoOutputBranch,
]);

export const EditOutputSchema = Type.Object(
  {
    mode: StringEnum(['hashline', 'write', 'append', 'undo']),
    path: Type.String(),
    snapshot: Type.Optional(Type.String({ pattern: '^[A-F0-9]{12}$' })),
    hunks: Type.Optional(Type.Integer({ minimum: 0 })),
    added: Type.Optional(Type.Integer({ minimum: 0 })),
    removed: Type.Optional(Type.Integer({ minimum: 0 })),
    totalLines: Type.Optional(Type.Integer({ minimum: 0 })),
    chainNote: Type.Optional(Type.String()),
    diff: Type.Optional(Type.String()),
    bytes: Type.Optional(Type.Integer({ minimum: 0 })),
    lines: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  {
    additionalProperties: false,
    oneOf: [EditHashlineOutputBranch, EditWriteAppendOutputBranch, EditUndoOutputBranch],
  },
);

export const ShOutputSchema = Type.Object(
  {
    exitCode: Type.Union([Type.Integer(), Type.Null()]),
    signal: Type.Union([Type.String(), Type.Null()]),
    timedOut: Type.Boolean(),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
    errorClass: Type.Optional(Type.String()),
    stallTimeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
    command: Type.Optional(Type.String()),
    durationMs: Type.Integer({ minimum: 0 }),
    stdout: Type.String(),
    stderr: Type.String(),
    error: Type.Optional(Type.String()),
    job_id: Type.Optional(Type.String()),
    state: Type.Optional(StringEnum(['running', 'exited', 'canceled', 'failed'])),
    cursor: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

const JobRecordItemSchema = Type.Object(
  {
    seq: Type.Integer({ minimum: 0 }),
    stream: StringEnum(['stdout', 'stderr']),
    text: Type.String(),
  },
  { additionalProperties: false },
);

export const JobOutputSchema = Type.Object(
  {
    job_id: Type.String(),
    state: StringEnum(['running', 'exited', 'canceled', 'failed']),
    records: Type.Optional(Type.Array(JobRecordItemSchema)),
    cursor: Type.Optional(Type.Integer({ minimum: 0 })),
    nextCursor: Type.Optional(Type.Integer({ minimum: 0 })),
    hasMore: Type.Optional(Type.Boolean()),
    truncated: Type.Optional(Type.Boolean()),
    canceled: Type.Optional(Type.Boolean()),
    exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
    signal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    errorClass: Type.Optional(Type.String()),
    hint: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const SearchMatchItemSchema = Type.Object(
  {
    path: Type.String(),
    line: Type.Integer({ minimum: 1 }),
    snippet: Type.String(),
  },
  { additionalProperties: false },
);

export const SearchOutputSchema = Type.Object(
  {
    query: Type.String(),
    path: Type.String(),
    glob: Type.Optional(Type.String()),
    matches: Type.Array(SearchMatchItemSchema),
    totalMatches: Type.Integer({ minimum: 0 }),
    filesCount: Type.Integer({ minimum: 0 }),
    overflowCapped: Type.Boolean(),
    byteCapped: Type.Boolean(),
    maxBytes: Type.Optional(Type.Integer({ minimum: 1 })),
    timedOut: Type.Boolean(),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

const RunDiagnosticItemSchema = Type.Object(
  {
    path: Type.String(),
    ok: Type.Boolean(),
    error: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const RunOutputSchema = Type.Object(
  {
    ok: Type.Boolean(),
    runId: Type.String(),
    value: Type.Optional(Type.Unknown()),
    valuePreview: Type.Optional(Type.String()),
    stdout: Type.String(),
    stderr: Type.String(),
    truncated: Type.Boolean(),
    artifactId: Type.Union([Type.String(), Type.Null()]),
    durationMs: Type.Integer({ minimum: 0 }),
    tainted: Type.Boolean(),
    error: Type.Optional(Type.String()),
    diagnostics: Type.Optional(Type.Array(RunDiagnosticItemSchema)),
  },
  { additionalProperties: false },
);

export type ReadOutput = Static<typeof ReadOutputSchema>;
export type EditOutput = Static<typeof EditOutputDiscriminatedSchema>;
export type ShOutput = Static<typeof ShOutputSchema>;
export type SearchOutput = Static<typeof SearchOutputSchema>;
export type JobOutput = Static<typeof JobOutputSchema>;
export type RunOutput = Static<typeof RunOutputSchema>;

export function renderReadOutput(_args: ReadArgs, value: ReadOutput): ToolTextContent[] {
  const label = value.snapshot ? `${value.path}#${value.snapshot}` : value.path;
  if (value.totalLines === 0) {
    return [{ type: 'text', text: `[${label} · lines 0-0 of 0]\n` }];
  }
  if (value.exceedsLength) {
    return [
      {
        type: 'text',
        text: `[${label} · lines ${value.start}-${value.end} of ${value.totalLines}]\n(start exceeds file length)`,
      },
    ];
  }
  const suffix =
    value.truncated && value.truncationReason === 'bytes'
      ? `\n[truncated at ${value.maxBytes} bytes — continue with start: ${value.end + 1}]`
      : value.truncated && value.truncationReason === 'lines'
        ? `\n[truncated at ${DEFAULT_READ_MAX_LINES} lines — continue with start: ${value.end + 1}]`
        : '';
  return [
    {
      type: 'text',
      text: `[${label} · lines ${value.start}-${value.end} of ${value.totalLines}]\n${value.lines.join('\n')}${suffix}`,
    },
  ];
}

export function renderEditOutput(_args: EditArgs, value: EditOutput): ToolTextContent[] {
  if (value.mode === 'undo') {
    return [
      {
        type: 'text',
        text: `Undid edit to ${value.path}; restored snapshot #${value.snapshot} (${value.totalLines} lines).`,
      },
    ];
  }
  if (value.mode === 'hashline') {
    return [
      {
        type: 'text',
        text: `Edited ${value.path}#${value.snapshot} (${value.hunks} hunk${value.hunks === 1 ? '' : 's'}, +${value.added}/-${value.removed}, ${value.totalLines} lines). ${value.chainNote}\n${value.diff}`,
      },
    ];
  }
  if (value.mode === 'write') {
    return [{ type: 'text', text: `Wrote ${value.path} (${value.bytes} bytes, ${value.lines} lines).` }];
  }
  return [{ type: 'text', text: `Appended ${value.bytes} bytes (${value.lines} lines) to ${value.path}.` }];
}

export function renderShOutput(_args: ShArgs, value: ShOutput): ToolTextContent[] {
  if (value.job_id && value.state && value.cursor !== undefined) {
    return [{ type: 'text', text: formatJobStart(value.job_id, value.state, value.cursor) }];
  }
  if (value.error !== undefined) {
    return [{ type: 'text', text: `[exit error · ${value.durationMs}ms]\n${value.error}` }];
  }
  const header =
    value.errorClass === 'stall_timeout'
      ? `[no output for ${value.stallTimeoutMs}ms · ${value.durationMs}ms] Increase stall_timeout_ms, set it to 0, or enable verbose output.`
      : value.timedOut
        ? `[timed out after ${value.timeoutMs}ms · ${value.durationMs}ms]`
        : `[exit ${value.exitCode !== null ? value.exitCode : value.signal || 'signal'} · ${value.durationMs}ms]`;
  return [
    {
      type: 'text',
      text: `${header}${value.stdout ? `\n${value.stdout}` : ''}${value.stderr ? `\n[stderr]\n${value.stderr}` : ''}`,
    },
  ];
}

export function renderSearchOutput(_args: SearchArgs, value: SearchOutput): ToolTextContent[] {
  const scope = value.glob ? ` (${value.glob})` : '';
  if (value.totalMatches === 0) {
    return [
      {
        type: 'text',
        text: `[search ${JSON.stringify(value.query)} in ${value.path}${scope} · 0 matches]\nNo matches found.`,
      },
    ];
  }
  const n = value.matches.length;
  const totalLabel = value.overflowCapped ? `${value.totalMatches}+` : String(value.totalMatches);
  const filesLabel = `${value.filesCount}${value.overflowCapped ? '+' : ''}`;
  const timeoutNote = value.timedOut ? ` (search timed out after ${value.timeoutMs}ms; partial results shown)` : '';
  const header = `[search ${JSON.stringify(value.query)} in ${value.path}${scope} · ${n} of ${totalLabel} ${value.totalMatches === 1 ? 'match' : 'matches'} across ${filesLabel} ${value.filesCount === 1 ? 'file' : 'files'}]`;
  const footer = value.byteCapped
    ? `\n[truncated at ${value.maxBytes} bytes (${n} matches shown) — narrow query, path, or glob]${timeoutNote}`
    : value.totalMatches > n
      ? `\n[truncated at ${n} of ${totalLabel} matches — narrow query, path, or glob, or raise max_results (max ${MAX_SEARCH_RESULTS})]${timeoutNote}`
      : timeoutNote
        ? `\n[${timeoutNote.trim().slice(1, -1)}]`
        : '';
  const body = value.matches.map(m => `${m.path}:${m.line}: ${m.snippet}`).join('\n');
  return [{ type: 'text', text: `${header}\n${body}${footer}` }];
}

export function renderJobOutput(_args: JobArgs, value: JobOutput): ToolTextContent[] {
  return [{ type: 'text', text: formatJobOutput(value) }];
}

export function renderRunOutput(_args: RunArgs, value: RunOutput): ToolTextContent[] {
  const base = value.ok
    ? value.stdout || (value.valuePreview ?? JSON.stringify(value.value ?? null))
    : value.error || 'Code Mode failed';
  const failedDiags = (value.diagnostics ?? []).filter(d => !d.ok);
  if (failedDiags.length === 0) return [{ type: 'text', text: base }];
  const diagLines = failedDiags.map(d => `${d.path}: ${d.error ?? 'Syntax error'}`).join('\n');
  return [{ type: 'text', text: `${base}\n[diagnostics]\n${diagLines}` }];
}

const noopExecute = () => {
  throw new Error('Schema-only builtin definition; execute via scripts/proxy/builtin-tools.mjs');
};

export const BUILTIN_TOOL_DEFINITIONS = [
  defineTool({
    name: 'read',
    description:
      `Read a text file with 1-indexed line numbers and optional start/end line range. ` +
      `Use instead of \`sh\` (\`cat\`/\`sed\`/\`head\`) for inspecting files; do not use on directories or binary files (max ${maxReadMiB} MiB). ` +
      `Set hashline=true before snapshot-based \`edit\` calls. ` +
      `Returns "[path · lines A-B of N]" (plus "#TAG" when hashline=true) followed by numbered lines and continuation hints if truncated.`,
    parameters: ReadParamsSchema,
    output: { schema: ReadOutputSchema, render: renderReadOutput },
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'edit',
    description:
      `Create, append, or edit a UTF-8 text file using snapshot line ranges (hashline). ` +
      `Use instead of \`sh\` heredocs or \`sed\` for file changes (max ${maxReadMiB} MiB, atomic write). ` +
      `Modes (default "hashline"): "hashline" uses snapshot+patch from a hashline read; "write" creates/overwrites content; "append" appends content. "undo" restores the last hashline edit within 10 seconds using its returned snapshot and path, with no body. ` +
      `Returns a summary, new "#TAG", and context diff in hashline mode; fails with EDIT_* codes on stale snapshot, overlap, or invalid range without writing.`,
    parameters: EditParamsSchema,
    output: {
      schema: EditOutputSchema,
      render: (args, value) => renderEditOutput(args as EditArgs, value as EditOutput),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
  defineTool({
    name: 'sh',
    description:
      `Execute a shell command with bounded stdout/stderr and timeout. ` +
      `Use for builds, tests, git, or system tools; prefer \`read\`, \`edit\`, and \`search\` for file inspection, edits, and text search. ` +
      `Stream cap is ${MAX_SH_STREAM_BYTES} bytes each for stdout and stderr; sensitive env keys/tokens are stripped automatically. ` +
      `Returns "[exit code · duration]" (or timeout header) plus captured stdout and optional "[stderr]" section.`,
    parameters: ShParamsSchema,
    output: { schema: ShOutputSchema, render: renderShOutput },
    annotations: { readOnlyHint: false, destructiveHint: true },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
  defineTool({
    name: 'search',
    description:
      `Search text files by regex or literal query, returning bounded path:line:snippet hits. ` +
      `Use instead of \`sh\` (\`grep\`/\`rg\`) for codebase search; do not use to read whole files (use \`read\`). ` +
      `Returns matching "path:line:snippet" lines and a truncation note when hits exceed max_results.`,
    parameters: SearchParamsSchema,
    output: { schema: SearchOutputSchema, render: renderSearchOutput },
    annotations: { readOnlyHint: true, destructiveHint: false },
    isConcurrencySafe: true,
    execute: noopExecute,
  }),
  defineTool({
    name: 'job',
    description:
      `Read output or cancel a background job started by \`sh\` with background=true. ` +
      `Use action="read" with cursor and optional wait_ms (0-5000) to stream stdout/stderr, or action="cancel" to stop a running job. ` +
      `Do not pass PIDs or shell commands; jobs are scoped to the originating session and expire 5 minutes after completion. ` +
      `Returns job state, ordered stdout/stderr records, nextCursor, hasMore, and exitCode/signal/errorClass on completion.`,
    parameters: JobParamsSchema,
    output: { schema: JobOutputSchema, render: renderJobOutput },
    annotations: { readOnlyHint: false, destructiveHint: false },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
  defineTool({
    name: 'run',
    description:
      `Execute sandboxed JavaScript (Node ESM) with the \`mcp\` SDK and top-level await. ` +
      `Chain file, shell, search, browser, and MCP tool calls, discovery, and artifact access in one run. ` +
      `Returns structured output, stdout/stderr, artifactId when truncated, and inline syntax diagnostics.`,
    parameters: RunParamsSchema,
    output: { schema: RunOutputSchema, render: renderRunOutput },
    annotations: { readOnlyHint: false, destructiveHint: true },
    isConcurrencySafe: false,
    execute: noopExecute,
  }),
] as const;

export const BUILTIN_TOOL_SCHEMAS = projectToolSchemas(BUILTIN_TOOL_DEFINITIONS);
