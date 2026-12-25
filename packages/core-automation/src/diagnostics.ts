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
  unconfirmed: ['Preview verification', 'Unknown', 'Attachment unconfirmed'],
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
export type Diagnostic = Context & { version: 1; elapsed?: number } & {
    [K in Reason]: { reason: K; stage: (typeof stages)[K][0]; outcome: (typeof stages)[K][1] };
  }[Reason];
export type StoredTrace = Diagnostic & { tabId: number; sequence: number; time: number; truncated?: true };

export function diagnostic(context: Context, reason: Reason, elapsed?: number): Diagnostic {
  const [stage, outcome] = stages[reason];
  return { ...context, version: 1, reason, stage, outcome, elapsed } as Diagnostic;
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
  } = value as Diagnostic;
  if (
    version !== 1 ||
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
  );
}
export function restore(value: unknown) {
  const event = validate(value);
  if (!event) return;
  const { tabId, time, sequence, truncated } = value as StoredTrace;
  if (
    !Number.isInteger(tabId) ||
    tabId < 0 ||
    tabId > 2147483647 ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    !Number.isSafeInteger(time) ||
    time < 0 ||
    time > 8640000000000000
  )
    return;
  return { ...event, tabId, time, sequence, ...(truncated === true ? { truncated: true as const } : {}) };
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
export function line(e: StoredTrace) {
  const detail: readonly string[] = stages[e.reason];
  return detail.join(' · ') + (e.elapsed === undefined ? '' : ' · ' + (e.elapsed / 1000).toFixed(2) + ' s');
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
  return [
    'Dreamwalk ' + version + ' · Schema 1',
    turn.first.adapter + ' · Tab 1 · Turn 1',
    turn.gap ? 'History incomplete' : '',
    ...turn.rows.map(e =>
      [
        new Date(e.time).toISOString(),
        e.attemptId ? callLabel(turn, e) : '',
        e.batchId ? 'Batch ' + (1 + ids.indexOf(e.batchId)) : '',
        line(e),
        settings(e),
      ]
        .filter(Boolean)
        .join(' · '),
    ),
  ]
    .filter(Boolean)
    .join('\n');
}
