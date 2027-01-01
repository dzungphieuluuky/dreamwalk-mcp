const stages = {
  candidate: ['Candidate', 'Detected'],
  parsed: ['Parsing', 'Completed'],
  invalid: ['Parsing', 'Blocked', 'Invalid JSONL'],
  skipped: ['Automation', 'Skipped'],
  automatic: ['Automatic run', 'Started'],
  manual: ['Trusted manual run', 'Started'],
  rerun: ['Rerun', 'Started'],
  superseded: ['Card', 'New attempt started'],
  exact: ['Tool resolution', 'Exact'],
  short: ['Tool resolution', 'Unique short name'],
  ambiguous: ['Tool resolution', 'Blocked', 'Ambiguous name'],
  missing: ['Tool resolution', 'Missing'],
  disabled: ['Enablement', 'Blocked', 'Tool disabled'],
  enabled: ['Enablement', 'Allowed'],
  offline: ['Connection', 'Blocked', 'Disconnected'],
  ready: ['Connection', 'Ready'],
  bridge: ['Bridge request', 'Pending'],
  received: ['Bridge result', 'Received'],
  bridgeError: ['Bridge result', 'Failed'],
  approval: ['Permission', 'Blocked', 'Manual approval required'],
  denied: ['Permission', 'Blocked', 'Policy denied'],
  allowed: ['Permission', 'Allowed'],
  duplicate: ['Dispatch', 'Skipped', 'Joined in-flight call'],
  duplicateCompleted: ['Deduplication', 'Skipped', 'Already executed'],
  duplicateUnknown: ['Deduplication', 'Blocked', 'Previous outcome unknown'],
  duplicateRepeat: ['Deduplication', 'Blocked', 'Repeated model call'],
  dispatch: ['Proxy dispatch', 'Attempted'],
  local: ['Local execution', 'Started'],
  response: ['Execution', 'Succeeded', 'Proxy response'],
  toolError: ['Execution', 'Failed', 'Proxy response'],
  localOk: ['Local execution', 'Succeeded'],
  localError: ['Local execution', 'Failed'],
  timeout: ['Execution', 'Unknown', 'Timeout'],
  lost: ['Execution', 'Unknown', 'Connection lost'],
  unknown: ['Execution', 'Unknown'],
  processed: ['Result processing', 'Completed'],
  processingError: ['Result processing', 'Failed'],
  attachment: ['File attachment', 'Attempted'],
  attachmentFailed: ['File attachment', 'Failed', 'Inline text fallback'],
  preview: ['Preview verification', 'Confirmed'],
  unconfirmed: ['Preview verification', 'Unknown', 'Inline text fallback'],
  inserted: ['Insertion', 'Adapter accepted'],
  insertError: ['Insertion', 'Failed'],
  noInsert: ['Insertion', 'Skipped'],
  pending: ['Submission', 'Pending'],
  busy: ['Submission', 'Blocked', 'Host busy'],
  draft: ['Submission', 'Skipped', 'User draft protected'],
  noSubmit: ['Submission', 'Skipped'],
  submit: ['Submission', 'Attempted'],
  submitConfirmed: ['Submission', 'Confirmed'],
  unchecked: ['Submission', 'Unknown', 'Submission unconfirmed'],
  stageTimeout: ['Automation', 'Failed', 'Stage timed out'],
  navigation: ['Delivery', 'Skipped', 'Navigation'],
  cancelled: ['Delivery', 'Skipped', 'Cancelled'],
  request: ['RPC request', 'Attempted'],
  reply: ['RPC response', 'Received'],
  selectorFallback: ['Adapter health', 'Degraded', 'Fallback selector used'],
  selectorBroken: ['Adapter health', 'Blocked', 'Page control not found'],
  hostRestricted: ['Adapter health', 'Blocked', 'Website restricted automation'],
} as const;
export type Reason = keyof typeof stages;
const adapters = [
  'ChatGPT',
  'Gemini',
  'AI Studio',
  'Google AI Mode',
  'Claude',
  'DeepSeek',
  'Grok',
  'Copilot',
  'Kimi',
  'Mistral',
  'OpenRouter',
  'Perplexity',
  'Qwen',
  'T3 Chat',
  'Z',
  'RPC',
  'Other',
] as const;
const META_ENUMS = {
  subReason: [
    'malformed_jsonl',
    'missing_name',
    'duplicate_call_id',
    'token_invalid',
    'connection_changed',
    'ledger_unavailable',
    'policy_denied',
    'missing_picker',
    'dispatch_failed',
    'busy_timeout',
    'no_chip_timeout',
    'inline_blocked',
    'not_armed',
    'composer_not_cleared',
    'receipt_unconfirmed',
    'edit_loop_nudge',
    'attachment_slot_held',
    'user_abort',
    'user_edit',
    'stage_timeout',
    'submit_unavailable',
    'submit_failed',
    'submit_error',
    'insert_unavailable',
    'adapter_unready',
    'recovery_capped',
  ],
  control: ['input', 'send', 'fileInput', 'preview', 'composer'],
  transport: ['sse', 'streamable-http', 'websocket', 'local'],
  toolKind: ['builtin_read', 'builtin_edit', 'builtin_sh', 'builtin_job', 'browser', 'external'],
  errorCode: [
    'EDIT_UNKNOWN_SNAPSHOT',
    'EDIT_STALE_SNAPSHOT',
    'EDIT_UNSEEN_RANGE',
    'TIMEOUT',
    'TRANSPORT_LOST',
    'HTTP_401',
    'HTTP_404',
    'HTTP_5XX',
    'RPC_ERROR',
    'TOOL_ERROR',
    'UNKNOWN',
  ],
  deliveryMode: ['file', 'inline', 'inline_fallback', 'stub', 'delta'],
  visibility: ['visible', 'hidden'],
  stage: ['parsing', 'executing', 'attaching', 'inserting', 'submitting'],
} as const;

const META_INT_BOUNDS = {
  payloadChars: [0, 10_000_000],
  revision: [0, 1_000_000],
} as const;

export type DiagnosticMeta = {
  [K in keyof typeof META_ENUMS]?: (typeof META_ENUMS)[K][number];
} & {
  [K in keyof typeof META_INT_BOUNDS]?: number;
};

export type Context = {
  turnId: string;
  callId?: string;
  attemptId?: string;
  batchId?: string;
  adapter: (typeof adapters)[number];
  connection: 'connected' | 'disconnected' | 'unknown';
  autoExecute: boolean | null;
  autoSubmit: boolean | null;
  autoInsert: boolean | null;
};
export type Diagnostic = Context & { version: 2; elapsed?: number; meta?: DiagnosticMeta } & {
    [K in Reason]: { reason: K; stage: (typeof stages)[K][0]; outcome: (typeof stages)[K][1] };
  }[Reason];
export type StoredTrace = Diagnostic & {
  tabId: number;
  sequence: number;
  time: number;
  truncated?: true;
  count?: number;
  lastTime?: number;
};

function inRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function sanitizeMeta(raw: unknown): DiagnosticMeta | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  // Closed allowlist: only known enum values enter traces (no free-form strings).
  for (const [field, allowed] of Object.entries(META_ENUMS)) {
    const value = src[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) return null;
    out[field] = value;
  }

  for (const [field, [min, max]] of Object.entries(META_INT_BOUNDS)) {
    const value = src[field];
    if (value === undefined) continue;
    if (!inRange(value, min, max)) return null;
    out[field] = value;
  }

  return Object.keys(out).length ? (out as DiagnosticMeta) : undefined;
}

export function diagnostic(context: Context, reason: Reason, elapsed?: number, meta?: DiagnosticMeta): Diagnostic {
  const [stage, outcome] = stages[reason];
  const cleanMeta = meta ? sanitizeMeta(meta) : undefined;
  return {
    ...context,
    version: 2,
    reason,
    stage,
    outcome,
    elapsed,
    ...(cleanMeta ? { meta: cleanMeta } : {}),
  } as Diagnostic;
}
const uuid = (v: unknown) =>
  typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
export function validate(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const {
    version,
    turnId,
    callId,
    attemptId,
    batchId,
    adapter,
    connection,
    autoExecute,
    autoInsert,
    autoSubmit,
    elapsed,
    reason,
    stage,
    outcome,
    meta,
  } = value as Omit<Diagnostic, 'version'> & { version: unknown };
  if (
    (version !== 1 && version !== 2) ||
    !uuid(turnId) ||
    (callId !== undefined && !uuid(callId)) ||
    (attemptId !== undefined && !uuid(attemptId)) ||
    (batchId !== undefined && !uuid(batchId)) ||
    !adapters.includes(adapter) ||
    !['connected', 'disconnected', 'unknown'].includes(connection) ||
    ![autoExecute, autoInsert, autoSubmit].every(v => typeof v === 'boolean' || v === null) ||
    (elapsed !== undefined && (!Number.isInteger(elapsed) || elapsed < 0 || elapsed > 86400000)) ||
    typeof reason !== 'string' ||
    !Object.hasOwn(stages, reason) ||
    stages[reason][0] !== stage ||
    stages[reason][1] !== outcome
  )
    return;
  const cleanMeta = sanitizeMeta(meta);
  if (cleanMeta === null) return;
  const rpc = reason === 'request' || reason === 'reply';
  if (rpc !== (adapter === 'RPC')) return;
  if (
    rpc
      ? callId || attemptId || batchId
      : !batchId || (!attemptId && stage !== 'Submission' && stage !== 'Delivery' && stage !== 'Adapter health')
  )
    return;
  return diagnostic(
    { turnId, callId, attemptId, batchId, adapter, connection, autoExecute, autoInsert, autoSubmit },
    reason,
    elapsed,
    cleanMeta,
  );
}
export function restore(value: unknown) {
  const event = validate(value);
  if (!event) return;
  const { tabId, time, sequence, truncated, count, lastTime } = value as StoredTrace;
  if (
    !Number.isInteger(tabId) ||
    tabId < 0 ||
    tabId > 2147483647 ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    !Number.isSafeInteger(time) ||
    time < 0 ||
    time > 8640000000000000 ||
    (count !== undefined && !inRange(count, 2, 10000)) ||
    (lastTime !== undefined && (!Number.isSafeInteger(lastTime) || lastTime < time || lastTime > 8640000000000000))
  )
    return;
  return {
    ...event,
    tabId,
    time,
    sequence,
    ...(truncated === true ? { truncated: true as const } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(lastTime !== undefined ? { lastTime } : {}),
  };
}
export const key = (e: StoredTrace) => [e.tabId, e.adapter, e.turnId].join('/');
function group(events: StoredTrace[], by: (e: StoredTrace) => string) {
  const map = new Map<string, StoredTrace[]>();
  for (const e of events) {
    const id = by(e);
    if (!map.has(id)) map.set(id, []);
    map.get(id)!.push(e);
  }
  return [...map.values()];
}
export function turns(events: StoredTrace[]) {
  return group(events, key)
    .map(events => {
      let gap = events.some(e => e.truncated);
      const seen = new Map<string, Set<Reason>>();
      const rows = events.map(e => {
        if (!e.attemptId) return e;
        const previous = seen.get(e.attemptId) ?? new Set<Reason>();
        seen.set(e.attemptId, previous);
        if (e.reason !== 'candidate' && !previous.has('candidate')) gap = true;
        previous.add(e.reason);
        const start =
          e.reason === 'response' || e.reason === 'toolError'
            ? 'dispatch'
            : e.reason === 'localOk' || e.reason === 'localError'
              ? 'local'
              : undefined;
        if (start && (!previous.has('candidate') || !previous.has(start))) {
          gap = true;
          return { ...e, ...diagnostic(e, 'unknown') };
        }
        return e;
      });
      const calls = group(
        rows.filter(e => e.attemptId),
        e => e.attemptId!,
      );
      if (!calls.length && (rows[0].adapter !== 'RPC' || rows[0].reason !== 'request')) gap = true;
      return { rows, calls, gap, first: rows[0], last: rows[rows.length - 1] };
    })
    .sort((a, b) => b.last.sequence - a.last.sequence);
}
export type Turn = ReturnType<typeof turns>[number];
export function callLabel(turn: Turn, row: Pick<StoredTrace, 'callId' | 'attemptId'>): string {
  const logicalId = row.callId ?? row.attemptId;
  if (!logicalId) return '';
  const logicalIds: string[] = [];
  for (const call of turn.calls) {
    const id = call[0]?.callId ?? call[0]?.attemptId;
    if (id && !logicalIds.includes(id)) logicalIds.push(id);
  }
  const callIndex = logicalIds.indexOf(logicalId);
  if (callIndex === -1) return '';
  const attempts = turn.calls.filter(c => (c[0]?.callId ?? c[0]?.attemptId) === logicalId);
  const label = `Call ${callIndex + 1}`;
  if (attempts.length <= 1 || !row.attemptId) return label;
  const attemptIndex = attempts.findIndex(c => c[0]?.attemptId === row.attemptId);
  return attemptIndex === -1 ? label : `${label} · Attempt ${attemptIndex + 1}`;
}
export function formatMeta(meta?: DiagnosticMeta): string[] {
  if (!meta) return [];
  const parts: string[] = [];
  if (meta.subReason) parts.push(meta.subReason);
  if (meta.control) parts.push('control=' + meta.control);
  if (meta.stage) parts.push('stage=' + meta.stage);
  if (meta.transport) parts.push('transport=' + meta.transport);
  if (meta.toolKind) parts.push('tool=' + meta.toolKind);
  if (meta.errorCode) parts.push('code=' + meta.errorCode);
  if (meta.deliveryMode) parts.push('mode=' + meta.deliveryMode);
  if (meta.payloadChars !== undefined) {
    parts.push(meta.payloadChars >= 1024 ? (meta.payloadChars / 1024).toFixed(1) + ' KB' : meta.payloadChars + ' B');
  }
  if (meta.revision !== undefined) parts.push('rev=' + meta.revision);
  if (meta.visibility === 'hidden') parts.push('hidden tab');
  return parts;
}
export function formatDelta(ms: number): string {
  if (ms <= 0) return '+0ms';
  return ms >= 1000 ? '+' + (ms / 1000).toFixed(2) + 's' : '+' + ms + 'ms';
}
export function line(e: StoredTrace) {
  const detail: readonly string[] = stages[e.reason];
  const metaParts = formatMeta(e.meta);
  return (
    detail.join(' · ') +
    (e.elapsed === undefined ? '' : ' · ' + (e.elapsed / 1000).toFixed(2) + ' s') +
    (e.count && e.count > 1 ? ' · ×' + e.count : '') +
    (metaParts.length ? ' · [' + metaParts.join(', ') + ']' : '')
  );
}
export function turnSummary(turn: Turn) {
  // Coalesced repeatable events advance lastTime on their first row, so scan every row for the true end.
  const endTime = Math.max(...turn.rows.map(e => e.lastTime ?? e.time));
  const durationMs = Math.max(0, endTime - turn.first.time);
  let succeeded = 0;
  let failed = 0;
  let blocked = 0;
  let unknown = 0;
  for (const call of turn.calls) {
    const exec = call.find(e => ['response', 'toolError', 'localOk', 'localError'].includes(e.reason));
    if (exec) {
      if (exec.outcome === 'Succeeded') succeeded++;
      else failed++;
    } else if (call.some(e => e.outcome === 'Blocked' && e.reason !== 'busy')) {
      blocked++;
    } else if (call.some(e => ['bridgeError', 'unknown', 'timeout', 'lost'].includes(e.reason))) {
      unknown++;
    }
  }
  const hidden = turn.rows.some(e => e.meta?.visibility === 'hidden');
  const transport = turn.rows.find(e => e.meta?.transport)?.meta?.transport;
  return { durationMs, totalCalls: turn.calls.length, succeeded, failed, blocked, unknown, hidden, transport };
}
export function settings(e: Context) {
  const flag = (v: boolean | null) => (v === null ? 'unknown' : v ? 'on' : 'off');
  return (
    'Auto Execute ' +
    flag(e.autoExecute) +
    ' · Auto Insert ' +
    flag(e.autoInsert) +
    ' · Auto Submit ' +
    flag(e.autoSubmit) +
    ' · ' +
    e.connection
  );
}
export function report(turn: Turn, version: string) {
  const ids = [...new Set(turn.rows.map(e => e.batchId).filter(Boolean))];
  const summary = turnSummary(turn);
  const summaryLine = [
    'Duration ' + (summary.durationMs / 1000).toFixed(2) + 's',
    summary.totalCalls
      ? `Calls ${summary.totalCalls} (${summary.succeeded} ok, ${summary.failed} err, ${summary.blocked} blocked, ${summary.unknown} unknown)`
      : '',
    summary.transport ? 'Transport ' + summary.transport : '',
    summary.hidden ? 'Hidden tab' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return [
    'Dreamwalk ' + version + ' · Schema 2',
    turn.first.adapter + ' · Tab 1 · Turn 1',
    summaryLine,
    turn.gap ? 'History incomplete' : '',
    ...turn.rows.map((e, i) => {
      const delta = i === 0 ? '' : formatDelta(e.time - turn.rows[i - 1].time);
      return [
        new Date(e.time).toISOString(),
        delta,
        e.attemptId ? callLabel(turn, e) : '',
        e.batchId ? 'Batch ' + (1 + ids.indexOf(e.batchId)) : '',
        line(e),
        settings(e),
      ]
        .filter(Boolean)
        .join(' · ');
    }),
  ]
    .filter(Boolean)
    .join('\n');
}
export function reportJson(turn: Turn, version: string) {
  const ids = [...new Set(turn.rows.map(e => e.batchId).filter(Boolean))];
  return JSON.stringify(
    {
      schema: 2,
      version,
      adapter: turn.first.adapter,
      gap: turn.gap,
      summary: turnSummary(turn),
      events: turn.rows.map((e, i) => ({
        time: new Date(e.time).toISOString(),
        deltaMs: i === 0 ? 0 : Math.max(0, e.time - turn.rows[i - 1].time),
        ...(e.attemptId ? { call: callLabel(turn, e) } : {}),
        ...(e.batchId ? { batch: 1 + ids.indexOf(e.batchId) } : {}),
        reason: e.reason,
        stage: e.stage,
        outcome: e.outcome,
        ...(e.elapsed !== undefined ? { elapsedMs: e.elapsed } : {}),
        ...(e.count !== undefined ? { count: e.count } : {}),
        ...(e.meta ? { meta: e.meta } : {}),
        settings: {
          autoExecute: e.autoExecute,
          autoInsert: e.autoInsert,
          autoSubmit: e.autoSubmit,
          connection: e.connection,
        },
      })),
    },
    null,
    2,
  );
}
