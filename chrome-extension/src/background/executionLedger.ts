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

export interface ExecutionLedgerRecord {
  version: 1;
  recordId: string;
  scopeHash: string;
  callKey: string;
  fingerprint: string;
  semanticKey: string;
  status: LedgerStatus;
  unknownReason?: UnknownReason;
  mutating: boolean;
  mode: ExecutionMode;
  rerunOf?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExecutionKeys {
  scopeHash: string;
  fingerprint: string;
  callKey: string;
  semanticKey: string;
}

export interface ExecutionStatusEntry {
  callId: string;
  status: 'none' | 'dispatched' | 'succeeded' | 'tool_error' | 'unknown';
  unknownReason?: UnknownReason;
  mutatingRepeat: boolean;
  mutatingUnknown: boolean;
}

export interface ExecutionLedgerStorage {
  get?(key: string): Promise<Record<string, unknown>>;
  set?(items: Record<string, unknown>): Promise<void>;
  remove?(key: string): Promise<void>;
}

interface EphemeralMeta {
  tabId?: number;
  callId: string;
  fingerprint: string;
  scopeHash: string;
  createdAt: number;
}

const VALID_STATUSES = new Set<LedgerStatus>([
  'claimed',
  'dispatched',
  'succeeded',
  'tool_error',
  'failed_before_dispatch',
  'unknown',
]);
const VALID_UNKNOWN_REASONS = new Set<UnknownReason>(['worker_restarted', 'timeout', 'transport_lost', 'other']);
const VALID_MODES = new Set<ExecutionMode>(['automatic', 'manual', 'rerun']);
const EFFECTIVE_STATUSES = new Set<LedgerStatus>(['dispatched', 'succeeded', 'tool_error', 'unknown']);
const REPEAT_STATUSES = new Set<LedgerStatus>(['dispatched', 'succeeded', 'unknown']);
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const HEX64_RE = /^[a-f0-9]{64}$/;

function canonicalize(value: unknown, inArray: boolean, seen: WeakSet<object>): string {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return inArray ? 'null' : '';
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  if (typeof value !== 'object') {
    return 'null';
  }
  if (seen.has(value)) {
    throw new TypeError('Converting circular structure to canonical JSON');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map(item => canonicalize(item, true, seen)).join(',')}]`;
    }
    const entries = Object.keys(value as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of entries) {
      const prop = canonicalize((value as Record<string, unknown>)[key], false, seen);
      if (prop !== '') {
        parts.push(`${JSON.stringify(key)}:${prop}`);
      }
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  const result = canonicalize(value, false, new WeakSet());
  return result === '' ? 'null' : result;
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function computeExecutionKeys(input: {
  scopeUrl: string;
  callId: string;
  toolName: string;
  args?: unknown;
  providerKey?: string;
}): Promise<ExecutionKeys> {
  const normalizedScope = normalizeExecutionScope(input.scopeUrl);
  const fingerprintInput = input.providerKey
    ? `${input.providerKey}\0${input.toolName}\0${canonicalJson(input.args ?? {})}`
    : `${input.toolName}\0${canonicalJson(input.args ?? {})}`;
  const [scopeHash, fingerprint] = await Promise.all([sha256Hex(normalizedScope), sha256Hex(fingerprintInput)]);
  const [callKey, semanticKey] = await Promise.all([
    sha256Hex(`${scopeHash}\0${input.callId}\0${fingerprint}`),
    sha256Hex(`${scopeHash}\0${fingerprint}`),
  ]);
  return { scopeHash, fingerprint, callKey, semanticKey };
}

export type DuplicateCheckVerdict = 'allow' | 'duplicate_completed' | 'duplicate_unknown' | 'duplicate_repeat';

export function checkExecutionDuplicate(
  ledger: ExecutionLedger,
  keys: ExecutionKeys,
  opts: {
    mutating: boolean;
    mode: ExecutionMode;
    confirmUnknown?: boolean;
    idempotencyKey?: string;
    hasExact?: boolean;
    includeSemantic?: boolean;
  },
): DuplicateCheckVerdict {
  const checkExact = opts.hasExact ?? (opts.idempotencyKey === undefined ? true : Boolean(opts.idempotencyKey));
  const checkSemantic = opts.includeSemantic ?? true;
  const priorExact = checkExact ? ledger.findLatestByCallKey(keys.callKey) : undefined;
  const priorSemantic = checkSemantic && opts.mutating ? ledger.findRecentBySemanticKey(keys.semanticKey) : undefined;

  if (opts.mode === 'automatic') {
    if (priorExact) {
      if (priorExact.status === 'succeeded' || priorExact.status === 'tool_error') {
        return 'duplicate_completed';
      }
      if (priorExact.status === 'unknown' || priorExact.status === 'dispatched') {
        return 'duplicate_unknown';
      }
    }
    if (checkSemantic && opts.mutating && priorSemantic) {
      return priorSemantic.status === 'unknown' ? 'duplicate_unknown' : 'duplicate_repeat';
    }
    return 'allow';
  }

  const unknownPrior =
    priorExact?.status === 'unknown'
      ? priorExact
      : checkSemantic && opts.mutating && priorSemantic?.status === 'unknown'
        ? priorSemantic
        : undefined;
  if (unknownPrior && !opts.confirmUnknown) {
    return 'duplicate_unknown';
  }
  return 'allow';
}

function validateRecord(raw: unknown): ExecutionLedgerRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (
    r.version !== LEDGER_VERSION ||
    typeof r.recordId !== 'string' ||
    !UUID_RE.test(r.recordId) ||
    typeof r.scopeHash !== 'string' ||
    !HEX64_RE.test(r.scopeHash) ||
    typeof r.callKey !== 'string' ||
    !HEX64_RE.test(r.callKey) ||
    typeof r.fingerprint !== 'string' ||
    !HEX64_RE.test(r.fingerprint) ||
    typeof r.semanticKey !== 'string' ||
    !HEX64_RE.test(r.semanticKey) ||
    typeof r.status !== 'string' ||
    !VALID_STATUSES.has(r.status as LedgerStatus) ||
    typeof r.mutating !== 'boolean' ||
    typeof r.mode !== 'string' ||
    !VALID_MODES.has(r.mode as ExecutionMode) ||
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    r.createdAt < 0 ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt) ||
    r.updatedAt < 0
  ) {
    return undefined;
  }
  const clean: ExecutionLedgerRecord = {
    version: LEDGER_VERSION,
    recordId: r.recordId,
    scopeHash: r.scopeHash,
    callKey: r.callKey,
    fingerprint: r.fingerprint,
    semanticKey: r.semanticKey,
    status: r.status as LedgerStatus,
    mutating: r.mutating,
    mode: r.mode as ExecutionMode,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
  if (typeof r.unknownReason === 'string' && VALID_UNKNOWN_REASONS.has(r.unknownReason as UnknownReason)) {
    clean.unknownReason = r.unknownReason as UnknownReason;
  }
  if (typeof r.rerunOf === 'string' && UUID_RE.test(r.rerunOf)) {
    clean.rerunOf = r.rerunOf;
  }
  return clean;
}

export class ExecutionLedger {
  private records: ExecutionLedgerRecord[] = [];
  private activeRecordIds = new Set<string>();
  // In-memory-only metadata enabling exact SPA scope promotion within the same worker session.
  // Never persisted to chrome.storage.local (preserves privacy boundary).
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
        const res = await storage.get(EXECUTION_LEDGER_KEY);
        const envelope = res?.[EXECUTION_LEDGER_KEY] as { version?: unknown; records?: unknown } | undefined;
        const rows = Array.isArray(envelope?.records) ? envelope.records : [];
        if (envelope && !Array.isArray(envelope.records)) dirty = true;
        for (const row of rows) {
          const valid = validateRecord(row);
          if (!valid) {
            dirty = true;
            continue;
          }
          if (!this.activeRecordIds.has(valid.recordId)) {
            if (valid.status === 'claimed') {
              valid.status = 'failed_before_dispatch';
              valid.updatedAt = now;
              dirty = true;
            } else if (valid.status === 'dispatched') {
              valid.status = 'unknown';
              valid.unknownReason = 'worker_restarted';
              valid.updatedAt = now;
              dirty = true;
            }
          }
          loaded.push(valid);
        }
      } catch {
        this.setStorageUnavailable();
      }
    } else {
      this.setStorageUnavailable();
    }

    // Merge records created in memory before load resolved (in-memory wins).
    const byId = new Map<string, ExecutionLedgerRecord>();
    for (const r of loaded) byId.set(r.recordId, r);
    for (const r of this.records) byId.set(r.recordId, r);
    this.records = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);

    if (this.prune(now)) dirty = true;
    if (dirty) {
      await this.persist();
    }
  }

  private evictionRank(record: ExecutionLedgerRecord, now: number): number {
    if (this.activeRecordIds.has(record.recordId)) return 4;
    if (record.status === 'dispatched' || record.status === 'claimed') return 3;
    if (record.status === 'unknown') {
      return now - record.updatedAt <= UNKNOWN_RECENT_MS ? 2 : 1;
    }
    return 0;
  }

  private prune(now = Date.now()): boolean {
    const beforeLen = this.records.length;
    const cutoff = now - TTL_MS;
    this.records = this.records.filter(r => this.activeRecordIds.has(r.recordId) || r.updatedAt >= cutoff);
    let changed = this.records.length !== beforeLen;

    const serializeSize = () => JSON.stringify({ version: LEDGER_VERSION, records: this.records }).length;
    if (this.records.length > MAX_RECORDS || serializeSize() > MAX_BYTES) {
      const sorted = this.records
        .map((record, idx) => ({ record, idx, rank: this.evictionRank(record, now) }))
        .sort((a, b) => a.rank - b.rank || a.record.updatedAt - b.record.updatedAt || a.idx - b.idx);
      const drop = new Set<string>();
      const remaining = [...sorted];
      let currentCount = this.records.length;
      while (remaining.length > 0 && currentCount > MAX_RECORDS) {
        const victim = remaining.shift()!;
        drop.add(victim.record.recordId);
        this.ephemeralMeta.delete(victim.record.recordId);
        currentCount--;
        changed = true;
      }
      if (drop.size > 0) {
        this.records = this.records.filter(r => !drop.has(r.recordId));
      }
      while (remaining.length > 0 && serializeSize() > MAX_BYTES) {
        const victim = remaining.shift()!;
        this.ephemeralMeta.delete(victim.record.recordId);
        this.records = this.records.filter(r => r.recordId !== victim.record.recordId);
        changed = true;
      }
    }
    return changed;
  }

  private persist(): Promise<boolean> {
    let ok = false;
    const task = this.writeChain.then(async () => {
      const storage = this.getStorage();
      if (!storage?.set) {
        this.setStorageUnavailable();
        ok = false;
        return;
      }
      this.prune();
      const snapshot = this.records.map(r => ({ ...r }));
      try {
        await storage.set({
          [EXECUTION_LEDGER_KEY]: {
            version: LEDGER_VERSION,
            records: snapshot,
          },
        });
        this.notice = '';
        ok = true;
      } catch {
        this.setStorageUnavailable();
        ok = false;
      }
    });
    this.writeChain = task;
    return task.then(() => ok);
  }

  getRecord(recordId: string): ExecutionLedgerRecord | undefined {
    const found = this.records.find(r => r.recordId === recordId);
    return found ? { ...found } : undefined;
  }

  findLatestByCallKey(callKey: string): ExecutionLedgerRecord | undefined {
    let best: ExecutionLedgerRecord | undefined;
    for (const r of this.records) {
      if (r.callKey !== callKey || !EFFECTIVE_STATUSES.has(r.status)) continue;
      if (!best || r.updatedAt > best.updatedAt || (r.updatedAt === best.updatedAt && r.createdAt >= best.createdAt)) {
        best = r;
      }
    }
    return best ? { ...best } : undefined;
  }

  findRecentBySemanticKey(semanticKey: string, windowMs = REPEAT_WINDOW_MS): ExecutionLedgerRecord | undefined {
    const cutoff = Date.now() - windowMs;
    let best: ExecutionLedgerRecord | undefined;
    for (const r of this.records) {
      if (r.semanticKey !== semanticKey || !REPEAT_STATUSES.has(r.status)) continue;
      if (r.updatedAt < cutoff && r.createdAt < cutoff) continue;
      if (!best || r.updatedAt > best.updatedAt || (r.updatedAt === best.updatedAt && r.createdAt >= best.createdAt)) {
        best = r;
      }
    }
    return best ? { ...best } : undefined;
  }

  claim(
    input: ExecutionKeys & {
      mutating: boolean;
      mode: ExecutionMode;
      rerunOf?: string;
      tabId?: number;
      callId?: string;
    },
  ): ExecutionLedgerRecord {
    const now = Date.now();
    const record: ExecutionLedgerRecord = {
      version: LEDGER_VERSION,
      recordId: globalThis.crypto.randomUUID(),
      scopeHash: input.scopeHash,
      callKey: input.callKey,
      fingerprint: input.fingerprint,
      semanticKey: input.semanticKey,
      status: 'claimed',
      mutating: input.mutating,
      mode: input.mode,
      ...(input.rerunOf ? { rerunOf: input.rerunOf } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.records.push(record);
    this.activeRecordIds.add(record.recordId);
    if (input.callId) {
      this.ephemeralMeta.set(record.recordId, {
        tabId: input.tabId,
        callId: input.callId,
        fingerprint: input.fingerprint,
        scopeHash: input.scopeHash,
        createdAt: now,
      });
      while (this.ephemeralMeta.size > MAX_EPHEMERAL_META) {
        const oldestKey = this.ephemeralMeta.keys().next().value;
        if (oldestKey === undefined) break;
        this.ephemeralMeta.delete(oldestKey);
      }
    }
    return { ...record };
  }

  async markDispatched(recordId: string): Promise<{ persisted: boolean }> {
    const record = this.records.find(r => r.recordId === recordId);
    if (!record) return { persisted: false };
    record.status = 'dispatched';
    record.updatedAt = Date.now();
    const persisted = await this.persist();
    return { persisted };
  }

  async markSettled(recordId: string, outcome: 'succeeded' | 'tool_error'): Promise<void> {
    const record = this.records.find(r => r.recordId === recordId);
    if (!record) return;
    record.status = outcome;
    delete record.unknownReason;
    record.updatedAt = Date.now();
    this.activeRecordIds.delete(recordId);
    await this.persist();
  }

  async markUnknown(recordId: string, reason: UnknownReason): Promise<void> {
    const record = this.records.find(r => r.recordId === recordId);
    if (!record) return;
    // Do not downgrade an already settled record back to unknown.
    if (record.status === 'succeeded' || record.status === 'tool_error' || record.status === 'failed_before_dispatch') {
      return;
    }
    record.status = 'unknown';
    record.unknownReason = reason;
    record.updatedAt = Date.now();
    this.activeRecordIds.delete(recordId);
    await this.persist();
  }

  async markFailedBeforeDispatch(recordId: string): Promise<void> {
    const record = this.records.find(r => r.recordId === recordId);
    if (!record) return;
    record.status = 'failed_before_dispatch';
    delete record.unknownReason;
    record.updatedAt = Date.now();
    this.activeRecordIds.delete(recordId);
    await this.persist();
  }

  async promoteScope(oldUrl: string, newUrl: string, tabId?: number): Promise<number> {
    await this.ready;
    if (!canPromoteConversation(oldUrl, newUrl)) return 0;
    const [oldScopeHash, newScopeHash] = await Promise.all([
      sha256Hex(normalizeExecutionScope(oldUrl)),
      sha256Hex(normalizeExecutionScope(newUrl)),
    ]);
    if (oldScopeHash === newScopeHash) return 0;

    const now = Date.now();
    const cutoff = now - PROMOTE_WINDOW_MS;
    const sources = this.records.filter(r => {
      if (r.scopeHash !== oldScopeHash || r.createdAt < cutoff || r.status === 'failed_before_dispatch') {
        return false;
      }
      const meta = this.ephemeralMeta.get(r.recordId);
      if (tabId !== undefined) {
        if (!meta || meta.tabId !== tabId) return false;
      }
      return true;
    });

    let promoted = 0;
    for (const src of sources) {
      const meta = this.ephemeralMeta.get(src.recordId);
      const newSemanticKey = await sha256Hex(`${newScopeHash}\0${src.fingerprint}`);
      const newCallKey = meta
        ? await sha256Hex(`${newScopeHash}\0${meta.callId}\0${src.fingerprint}`)
        : await sha256Hex(`${newScopeHash}\0${src.callKey}`);
      const duplicate = this.records.some(
        r =>
          r.scopeHash === newScopeHash &&
          r.callKey === newCallKey &&
          r.status === src.status &&
          r.createdAt === src.createdAt,
      );
      if (duplicate) continue;
      const copy: ExecutionLedgerRecord = {
        ...src,
        recordId: globalThis.crypto.randomUUID(),
        scopeHash: newScopeHash,
        callKey: newCallKey,
        semanticKey: newSemanticKey,
        updatedAt: now,
      };
      this.records.push(copy);
      if (meta) {
        this.ephemeralMeta.set(copy.recordId, {
          ...meta,
          scopeHash: newScopeHash,
        });
      }
      promoted++;
    }

    if (promoted > 0) {
      await this.persist();
    }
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
      } catch {
        this.setStorageUnavailable();
      }
    });
    this.writeChain = task;
    await task;
  }
}

export const executionLedger = new ExecutionLedger();
