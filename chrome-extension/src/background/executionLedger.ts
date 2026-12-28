import { McpCallError, type CallErrorCode } from '../../../packages/core-protocol/src/call-error';
import { evaluateCallGate } from './callGate';
import { callEffect, type ToolHints } from './processCommand';
import {
  canPromoteConversation,
  isConcreteConversation as isConcreteConversationScope,
  isEphemeralConversation as isEphemeralScope,
  normalizeConversationKey as normalizeExecutionScope,
} from '../../../packages/core-automation/src/conversation-scope';

export { normalizeExecutionScope, isEphemeralScope, isConcreteConversationScope };

export const EXECUTION_LEDGER_KEY = 'mcp_execution_ledger_v1';
const LEDGER_VERSION = 1;
const TTL_MS = 14 * 24 * 60 * 60 * 1000;
const UNKNOWN_RECENT_MS = 24 * 60 * 60 * 1000;
const REPEAT_WINDOW_MS = 15 * 60 * 1000;
const PROMOTE_WINDOW_MS = 30 * 60 * 1000;
const MAX_RECORDS = 500;
const MAX_BYTES = 256 * 1024;
const MAX_EPHEMERAL_META = 200;

export type LedgerStatus = 'claimed' | 'dispatched' | 'succeeded' | 'tool_error' | 'failed_before_dispatch' | 'unknown';
export type UnknownReason = 'worker_restarted' | 'timeout' | 'transport_lost' | 'other';
export type ExecutionMode = 'automatic' | 'manual' | 'rerun';
export type DuplicateCheckVerdict = 'allow' | 'duplicate_completed' | 'duplicate_unknown' | 'duplicate_repeat';
export type GatedDenyReason = 'duplicateCompleted' | 'duplicateUnknown' | 'duplicateRepeat' | 'approval' | 'disabled' | 'denied';

export interface ExecutionLedgerRecord {
  version: 1; recordId: string; scopeHash: string; callKey: string; fingerprint: string; semanticKey: string;
  status: LedgerStatus; unknownReason?: UnknownReason; mutating: boolean; mode: ExecutionMode;
  rerunOf?: string; createdAt: number; updatedAt: number;
}
export interface ExecutionKeys { scopeHash: string; fingerprint: string; callKey: string; semanticKey: string; }
export interface ExecutionStatusEntry {
  callId: string; status: 'none' | 'dispatched' | 'succeeded' | 'tool_error' | 'unknown';
  unknownReason?: UnknownReason; mutatingRepeat: boolean; mutatingUnknown: boolean;
}
export interface ExecutionLedgerStorage {
  get?(key: string): Promise<Record<string, unknown>>;
  set?(items: Record<string, unknown>): Promise<void>;
  remove?(key: string): Promise<void>;
}
interface EphemeralMeta { tabId?: number; callId: string; fingerprint: string; scopeHash: string; createdAt: number; }

const VALID_STATUSES = new Set<LedgerStatus>(['claimed', 'dispatched', 'succeeded', 'tool_error', 'failed_before_dispatch', 'unknown']);
const VALID_UNKNOWN_REASONS = new Set<UnknownReason>(['worker_restarted', 'timeout', 'transport_lost', 'other']);
const VALID_MODES = new Set<ExecutionMode>(['automatic', 'manual', 'rerun']);
const EFFECTIVE_STATUSES = new Set<LedgerStatus>(['dispatched', 'succeeded', 'tool_error', 'unknown']);
const REPEAT_STATUSES = new Set<LedgerStatus>(['dispatched', 'succeeded', 'unknown']);
const SETTLED_STATUSES = new Set<LedgerStatus>(['succeeded', 'tool_error', 'failed_before_dispatch']);
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const HEX64_RE = /^[a-f0-9]{64}$/;

function canonicalize(value: unknown, inArray: boolean, seen: WeakSet<object>): string {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return inArray ? 'null' : '';
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value !== 'object') return 'null';
  if (seen.has(value)) throw new TypeError('Converting circular structure to canonical JSON');
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map(item => canonicalize(item, true, seen)).join(',')}]`;
    const parts: string[] = [];
    for (const key of Object.keys(value as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const prop = canonicalize((value as Record<string, unknown>)[key], false, seen);
      if (prop !== '') parts.push(`${JSON.stringify(key)}:${prop}`);
    }
    return `{${parts.join(',')}}`;
  } finally { seen.delete(value); }
}

export const canonicalJson = (value: unknown): string => canonicalize(value, false, new WeakSet()) || 'null';

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export async function computeExecutionKeys(input: { scopeUrl: string; callId: string; toolName: string; args?: unknown; providerKey?: string }): Promise<ExecutionKeys> {
  const fpInput = input.providerKey
    ? `${input.providerKey}\0${input.toolName}\0${canonicalJson(input.args ?? {})}`
    : `${input.toolName}\0${canonicalJson(input.args ?? {})}`;
  const [scopeHash, fingerprint] = await Promise.all([sha256Hex(normalizeExecutionScope(input.scopeUrl)), sha256Hex(fpInput)]);
  const [callKey, semanticKey] = await Promise.all([
    sha256Hex(`${scopeHash}\0${input.callId}\0${fingerprint}`),
    sha256Hex(`${scopeHash}\0${fingerprint}`),
  ]);
  return { scopeHash, fingerprint, callKey, semanticKey };
}

export function checkExecutionDuplicate(
  ledger: ExecutionLedger,
  keys: ExecutionKeys,
  opts: { mutating: boolean; mode: ExecutionMode; confirmUnknown?: boolean; idempotencyKey?: string; hasExact?: boolean; includeSemantic?: boolean },
): DuplicateCheckVerdict {
  const checkExact = opts.hasExact ?? (opts.idempotencyKey === undefined ? true : Boolean(opts.idempotencyKey));
  const checkSemantic = (opts.includeSemantic ?? true) && opts.mutating;
  const priorExact = checkExact ? ledger.findLatestByCallKey(keys.callKey) : undefined;
  const priorSemantic = checkSemantic ? ledger.findRecentBySemanticKey(keys.semanticKey) : undefined;
  if (opts.mode === 'automatic') {
    if (priorExact?.status === 'succeeded' || priorExact?.status === 'tool_error') return 'duplicate_completed';
    if (priorExact?.status === 'unknown' || priorExact?.status === 'dispatched') return 'duplicate_unknown';
    return priorSemantic ? (priorSemantic.status === 'unknown' ? 'duplicate_unknown' : 'duplicate_repeat') : 'allow';
  }
  return (priorExact?.status === 'unknown' || priorSemantic?.status === 'unknown') && !opts.confirmUnknown ? 'duplicate_unknown' : 'allow';
}

function validateRecord(raw: unknown): ExecutionLedgerRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const isHex = (v: unknown): v is string => typeof v === 'string' && HEX64_RE.test(v);
  const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (
    r.version !== LEDGER_VERSION || typeof r.recordId !== 'string' || !UUID_RE.test(r.recordId) ||
    !isHex(r.scopeHash) || !isHex(r.callKey) || !isHex(r.fingerprint) || !isHex(r.semanticKey) ||
    !VALID_STATUSES.has(r.status as LedgerStatus) || typeof r.mutating !== 'boolean' ||
    !VALID_MODES.has(r.mode as ExecutionMode) || !isTime(r.createdAt) || !isTime(r.updatedAt)
  ) return undefined;
  return {
    version: LEDGER_VERSION, recordId: r.recordId, scopeHash: r.scopeHash, callKey: r.callKey,
    fingerprint: r.fingerprint, semanticKey: r.semanticKey, status: r.status as LedgerStatus,
    mutating: r.mutating, mode: r.mode as ExecutionMode, createdAt: r.createdAt, updatedAt: r.updatedAt,
    ...(typeof r.unknownReason === 'string' && VALID_UNKNOWN_REASONS.has(r.unknownReason as UnknownReason) ? { unknownReason: r.unknownReason as UnknownReason } : {}),
    ...(typeof r.rerunOf === 'string' && UUID_RE.test(r.rerunOf) ? { rerunOf: r.rerunOf } : {}),
  };
}

export class ExecutionLedger {
  private records: ExecutionLedgerRecord[] = [];
  private activeRecordIds = new Set<string>();
  private ephemeralMeta = new Map<string, EphemeralMeta>();
  private writeChain: Promise<void> = Promise.resolve();
  private storageOverride?: ExecutionLedgerStorage;
  notice = '';
  readonly ready: Promise<void>;

  constructor(storage?: ExecutionLedgerStorage) {
    this.storageOverride = storage;
    this.ready = this.load();
  }

  private getStorage(): ExecutionLedgerStorage | undefined {
    return this.storageOverride ?? (globalThis.chrome?.storage?.local as unknown as ExecutionLedgerStorage | undefined);
  }
  private setStorageUnavailable(): void {
    this.notice = 'Execution ledger storage unavailable. Deduplication may not survive a worker restart.';
  }

  private async load(): Promise<void> {
    const storage = this.getStorage();
    let dirty = false;
    const now = Date.now();
    const loaded: ExecutionLedgerRecord[] = [];
    if (storage?.get) {
      try {
        const envelope = (await storage.get(EXECUTION_LEDGER_KEY))?.[EXECUTION_LEDGER_KEY] as { records?: unknown } | undefined;
        if (envelope && !Array.isArray(envelope.records)) dirty = true;
        for (const row of Array.isArray(envelope?.records) ? envelope.records : []) {
          const valid = validateRecord(row);
          if (!valid) { dirty = true; continue; }
          if (!this.activeRecordIds.has(valid.recordId) && (valid.status === 'claimed' || valid.status === 'dispatched')) {
            valid.status = valid.status === 'claimed' ? 'failed_before_dispatch' : 'unknown';
            if (valid.status === 'unknown') valid.unknownReason = 'worker_restarted';
            valid.updatedAt = now;
            dirty = true;
          }
          loaded.push(valid);
        }
      } catch { this.setStorageUnavailable(); }
    } else this.setStorageUnavailable();

    const byId = new Map<string, ExecutionLedgerRecord>();
    for (const r of [...loaded, ...this.records]) byId.set(r.recordId, r);
    this.records = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
    if (this.prune(now) || dirty) await this.persist();
  }

  private evictionRank(r: ExecutionLedgerRecord, now: number): number {
    if (this.activeRecordIds.has(r.recordId)) return 4;
    if (r.status === 'dispatched' || r.status === 'claimed') return 3;
    return r.status === 'unknown' ? (now - r.updatedAt <= UNKNOWN_RECENT_MS ? 2 : 1) : 0;
  }

  private prune(now = Date.now()): boolean {
    const beforeLen = this.records.length;
    const cutoff = now - TTL_MS;
    this.records = this.records.filter(r => this.activeRecordIds.has(r.recordId) || r.updatedAt >= cutoff);
    let changed = this.records.length !== beforeLen;
    const size = () => JSON.stringify({ version: LEDGER_VERSION, records: this.records }).length;
    if (this.records.length > MAX_RECORDS || size() > MAX_BYTES) {
      const sorted = this.records
        .map((record, idx) => ({ record, idx, rank: this.evictionRank(record, now) }))
        .sort((a, b) => a.rank - b.rank || a.record.updatedAt - b.record.updatedAt || a.idx - b.idx);
      const drop = new Set<string>();
      for (const { record } of sorted) {
        if (this.records.length - drop.size <= MAX_RECORDS) break;
        drop.add(record.recordId);
        this.ephemeralMeta.delete(record.recordId);
        changed = true;
      }
      if (drop.size > 0) this.records = this.records.filter(r => !drop.has(r.recordId));
      for (const { record } of sorted) {
        if (drop.has(record.recordId)) continue;
        if (size() <= MAX_BYTES) break;
        this.ephemeralMeta.delete(record.recordId);
        this.records = this.records.filter(r => r.recordId !== record.recordId);
        changed = true;
      }
    }
    return changed;
  }

  private persist(): Promise<boolean> {
    let ok = false;
    const task = this.writeChain.then(async () => {
      const storage = this.getStorage();
      if (!storage?.set) { this.setStorageUnavailable(); return; }
      this.prune();
      try {
        await storage.set({ [EXECUTION_LEDGER_KEY]: { version: LEDGER_VERSION, records: this.records.map(r => ({ ...r })) } });
        this.notice = '';
        ok = true;
      } catch { this.setStorageUnavailable(); }
    });
    this.writeChain = task;
    return task.then(() => ok);
  }

  private pickLatest(pred: (r: ExecutionLedgerRecord) => boolean): ExecutionLedgerRecord | undefined {
    let best: ExecutionLedgerRecord | undefined;
    for (const r of this.records) {
      if (pred(r) && (!best || r.updatedAt > best.updatedAt || (r.updatedAt === best.updatedAt && r.createdAt >= best.createdAt))) best = r;
    }
    return best ? { ...best } : undefined;
  }

  getRecord(recordId: string): ExecutionLedgerRecord | undefined {
    const found = this.records.find(r => r.recordId === recordId);
    return found ? { ...found } : undefined;
  }
  findLatestByCallKey(callKey: string): ExecutionLedgerRecord | undefined {
    return this.pickLatest(r => r.callKey === callKey && EFFECTIVE_STATUSES.has(r.status));
  }
  findRecentBySemanticKey(semanticKey: string, windowMs = REPEAT_WINDOW_MS): ExecutionLedgerRecord | undefined {
    const cutoff = Date.now() - windowMs;
    return this.pickLatest(r => r.semanticKey === semanticKey && REPEAT_STATUSES.has(r.status) && (r.updatedAt >= cutoff || r.createdAt >= cutoff));
  }

  claim(input: ExecutionKeys & { mutating: boolean; mode: ExecutionMode; rerunOf?: string; tabId?: number; callId?: string }): ExecutionLedgerRecord {
    const now = Date.now();
    const record: ExecutionLedgerRecord = {
      version: LEDGER_VERSION, recordId: globalThis.crypto.randomUUID(),
      scopeHash: input.scopeHash, callKey: input.callKey, fingerprint: input.fingerprint, semanticKey: input.semanticKey,
      status: 'claimed', mutating: input.mutating, mode: input.mode,
      ...(input.rerunOf ? { rerunOf: input.rerunOf } : {}), createdAt: now, updatedAt: now,
    };
    this.records.push(record);
    this.activeRecordIds.add(record.recordId);
    if (input.callId) {
      this.ephemeralMeta.set(record.recordId, { tabId: input.tabId, callId: input.callId, fingerprint: input.fingerprint, scopeHash: input.scopeHash, createdAt: now });
      while (this.ephemeralMeta.size > MAX_EPHEMERAL_META) {
        const oldest = this.ephemeralMeta.keys().next().value;
        if (oldest === undefined) break;
        this.ephemeralMeta.delete(oldest);
      }
    }
    return { ...record };
  }

  private async updateStatus(recordId: string, status: LedgerStatus, opts?: { reason?: UnknownReason; deactivate?: boolean; guardSettled?: boolean }): Promise<boolean> {
    const record = this.records.find(r => r.recordId === recordId);
    if (!record || (opts?.guardSettled && SETTLED_STATUSES.has(record.status))) return false;
    record.status = status;
    if (opts?.reason) record.unknownReason = opts.reason; else delete record.unknownReason;
    record.updatedAt = Date.now();
    if (opts?.deactivate) this.activeRecordIds.delete(recordId);
    return this.persist();
  }

  async markDispatched(recordId: string) { return { persisted: await this.updateStatus(recordId, 'dispatched') }; }
  async markSettled(recordId: string, outcome: 'succeeded' | 'tool_error') { await this.updateStatus(recordId, outcome, { deactivate: true }); }
  async markUnknown(recordId: string, reason: UnknownReason) { await this.updateStatus(recordId, 'unknown', { reason, deactivate: true, guardSettled: true }); }
  async markFailedBeforeDispatch(recordId: string) { await this.updateStatus(recordId, 'failed_before_dispatch', { deactivate: true }); }

  async promoteScope(oldUrl: string, newUrl: string, tabId?: number): Promise<number> {
    await this.ready;
    if (!canPromoteConversation(oldUrl, newUrl)) return 0;
    const [oldScopeHash, newScopeHash] = await Promise.all([sha256Hex(normalizeExecutionScope(oldUrl)), sha256Hex(normalizeExecutionScope(newUrl))]);
    if (oldScopeHash === newScopeHash) return 0;
    const now = Date.now();
    const cutoff = now - PROMOTE_WINDOW_MS;
    const sources = this.records.filter(r => {
      if (r.scopeHash !== oldScopeHash || r.createdAt < cutoff || r.status === 'failed_before_dispatch') return false;
      const meta = this.ephemeralMeta.get(r.recordId);
      return tabId === undefined || (meta !== undefined && meta.tabId === tabId);
    });
    let promoted = 0;
    for (const src of sources) {
      const meta = this.ephemeralMeta.get(src.recordId);
      const [newSemanticKey, newCallKey] = await Promise.all([
        sha256Hex(`${newScopeHash}\0${src.fingerprint}`),
        sha256Hex(meta ? `${newScopeHash}\0${meta.callId}\0${src.fingerprint}` : `${newScopeHash}\0${src.callKey}`),
      ]);
      if (this.records.some(r => r.scopeHash === newScopeHash && r.callKey === newCallKey && r.status === src.status && r.createdAt === src.createdAt)) continue;
      const copy: ExecutionLedgerRecord = { ...src, recordId: globalThis.crypto.randomUUID(), scopeHash: newScopeHash, callKey: newCallKey, semanticKey: newSemanticKey, updatedAt: now };
      this.records.push(copy);
      if (meta) this.ephemeralMeta.set(copy.recordId, { ...meta, scopeHash: newScopeHash });
      promoted++;
    }
    if (promoted > 0) await this.persist();
    return promoted;
  }

  async clear(): Promise<void> {
    await this.ready;
    this.records = [];
    this.activeRecordIds.clear();
    this.ephemeralMeta.clear();
    const task = this.writeChain.then(async () => {
      const storage = this.getStorage();
      try {
        if (storage?.remove) await storage.remove(EXECUTION_LEDGER_KEY);
        else if (storage?.set) await storage.set({ [EXECUTION_LEDGER_KEY]: { version: LEDGER_VERSION, records: [] } });
        this.notice = '';
      } catch { this.setStorageUnavailable(); }
    });
    this.writeChain = task;
    await task;
  }
}

export const executionLedger = new ExecutionLedger();

export function resolveScopedEnablement(storage: Record<string, unknown>, scopeKey: string): unknown {
  const byScope = storage.mcp_tool_preferences_by_scope;
  const scoped = byScope && typeof byScope === 'object' && !Array.isArray(byScope) ? (byScope as Record<string, { enabled?: unknown }>)[scopeKey] : undefined;
  return scoped && Array.isArray(scoped.enabled) ? scoped.enabled : storage.mcp_tool_enablement;
}

export function classifyUnknownReason(error: unknown): UnknownReason {
  const msg = error instanceof Error ? error.message : '';
  if (/timed? ?out/i.test(msg)) return 'timeout';
  return /connect|closed|network|fetch failed|transport|unavailable|lost/i.test(msg) ? 'transport_lost' : 'other';
}

export interface GatedToolCallOptions<T> {
  toolName: string; args: Record<string, unknown> | undefined; scopeUrl: string; providerKey: string;
  idempotencyKey?: string; effectiveMode: ExecutionMode; derivedAutomated: boolean; isOptionsSender: boolean;
  confirmUnknown?: boolean; bridgeMode: string; tabId?: number;
  resolveHints: () => Promise<{ hints: ToolHints; gateArgs: Record<string, unknown> | undefined }>;
  commandGuardrail?: () => Promise<boolean>; isStale?: () => boolean; staleMessage?: string;
  onDeny?: (reason: GatedDenyReason, subReason?: string) => void; onAllowed?: () => void;
  dispatch: (recordId: string) => Promise<T>; isToolError: (result: T) => boolean;
  onSettled?: (result: T, toolOk: boolean) => void; onError?: (error: unknown, unknownReason: UnknownReason) => void;
}

export async function executeGatedToolCall<T>(opts: GatedToolCallOptions<T>): Promise<T> {
  const { toolName, args, scopeUrl, providerKey, idempotencyKey, effectiveMode, derivedAutomated, isOptionsSender } = opts;
  const deny = (reason: GatedDenyReason, code: CallErrorCode, msg: string): never => {
    opts.onDeny?.(reason);
    throw new McpCallError(code, msg);
  };
  const keys = await computeExecutionKeys({ scopeUrl, callId: idempotencyKey || crypto.randomUUID(), toolName, args: args || {}, providerKey });
  await executionLedger.ready;
  const { hints, gateArgs } = await opts.resolveHints();
  const mutating = callEffect(toolName, args, hints) !== 'readonly';
  const priorExact = idempotencyKey ? executionLedger.findLatestByCallKey(keys.callKey) : undefined;
  const priorSemantic = mutating ? executionLedger.findRecentBySemanticKey(keys.semanticKey) : undefined;
  const baseCheck = { mutating, mode: effectiveMode, hasExact: Boolean(idempotencyKey), confirmUnknown: opts.confirmUnknown };

  if (derivedAutomated) {
    const v = checkExecutionDuplicate(executionLedger, keys, { ...baseCheck, includeSemantic: false });
    if (v === 'duplicate_completed') deny('duplicateCompleted', 'duplicate_completed', 'Already executed: this call already completed. Use Run again to execute intentionally.');
    if (v === 'duplicate_unknown') deny('duplicateUnknown', 'duplicate_unknown', 'Execution outcome unknown: this call may already have run. Check side effects before rerunning manually.');
  } else if (!isOptionsSender && checkExecutionDuplicate(executionLedger, keys, { ...baseCheck, includeSemantic: true }) === 'duplicate_unknown') {
    deny('duplicateUnknown', 'duplicate_unknown', 'Previous execution outcome is unknown. Check side effects and confirm rerun.');
  }

  const gateStorage = await chrome.storage.local.get(['mcp_tool_enablement', 'mcp_tool_preferences_by_scope', 'mcpBridgePolicies', 'mcpTrustedBridges', 'mcpAllowedTools']);
  const decision = evaluateCallGate({
    toolName, args: gateArgs, automated: derivedAutomated,
    commandGuardrail: opts.commandGuardrail ? await opts.commandGuardrail() : true,
    bridgeMode: opts.bridgeMode, ...hints,
    storedEnablement: resolveScopedEnablement(gateStorage, providerKey),
    bridgePolicies: gateStorage.mcpBridgePolicies, trustedBridges: gateStorage.mcpTrustedBridges, allowedTools: gateStorage.mcpAllowedTools,
  });
  if (!decision.ok) {
    deny(decision.code === 'approval_required' ? 'approval' : decision.code === 'tool_disabled' ? 'disabled' : 'denied', decision.code ?? 'policy_denied', decision.reason || `Tool "${toolName}" is not permitted`);
  }
  if (derivedAutomated && mutating) {
    const v = checkExecutionDuplicate(executionLedger, keys, { mutating, mode: effectiveMode, hasExact: false, includeSemantic: true });
    if (v !== 'allow') {
      deny(
        v === 'duplicate_unknown' ? 'duplicateUnknown' : 'duplicateRepeat',
        v === 'duplicate_unknown' ? 'duplicate_unknown' : 'duplicate_repeat',
        `Repeated model command blocked — identical command already ran (${priorSemantic?.status ?? 'unknown'}). This call requires manual approval.`,
      );
    }
  }

  const ledgerRecord = executionLedger.claim({
    ...keys, mutating, mode: effectiveMode,
    rerunOf: !derivedAutomated ? (priorExact?.recordId ?? (mutating ? priorSemantic?.recordId : undefined)) : undefined,
    tabId: opts.tabId, callId: idempotencyKey || undefined,
  });
  const { persisted } = await executionLedger.markDispatched(ledgerRecord.recordId);
  if (opts.isStale?.()) {
    await executionLedger.markFailedBeforeDispatch(ledgerRecord.recordId);
    opts.onDeny?.('denied', 'connection_changed');
    throw new Error(opts.staleMessage ?? 'Connection changed. Review the call and click Run again.');
  }
  if (!persisted && mutating && derivedAutomated) {
    await executionLedger.markFailedBeforeDispatch(ledgerRecord.recordId);
    opts.onDeny?.('denied', 'ledger_unavailable');
    throw new Error('Execution ledger storage unavailable; refusing automatic mutating dispatch.');
  }

  opts.onAllowed?.();
  let callResult: T;
  try {
    callResult = await opts.dispatch(ledgerRecord.recordId);
  } catch (error) {
    const unknownReason = classifyUnknownReason(error);
    await executionLedger.markUnknown(ledgerRecord.recordId, unknownReason);
    opts.onError?.(error, unknownReason);
    throw error;
  }
  const toolOk = !opts.isToolError(callResult);
  await executionLedger.markSettled(ledgerRecord.recordId, toolOk ? 'succeeded' : 'tool_error');
  opts.onSettled?.(callResult, toolOk);
  return callResult;
}
