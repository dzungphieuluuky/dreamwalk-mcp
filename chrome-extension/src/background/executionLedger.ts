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

export type LedgerStatus = 'claimed' | 'dispatched' | 'succeeded' | 'tool_error' | 'failed_before_dispatch' | 'unknown';
export type UnknownReason = 'worker_restarted' | 'timeout' | 'transport_lost' | 'other';
export type ExecutionMode = 'automatic' | 'manual' | 'rerun';
export type DuplicateCheckVerdict = 'allow' | 'duplicate_completed' | 'duplicate_unknown' | 'duplicate_repeat';
export type GatedDenyReason =
  'duplicateCompleted' | 'duplicateUnknown' | 'duplicateRepeat' | 'approval' | 'disabled' | 'denied';

export interface ExecutionLedgerRecord {
  version: 1;
  recordId: string;
  scopeHash: string;
  callKey: string;
  fingerprint: string;
  semanticKey: string;
  tabHash?: string;
  callHash?: string;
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
  legacyCallKey?: string;
  promotionHash?: string;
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
const EFFECTIVE_STATUSES = new Set<LedgerStatus>(['claimed', 'dispatched', 'succeeded', 'tool_error', 'unknown']);
const REPEAT_STATUSES = new Set<LedgerStatus>(['claimed', 'dispatched', 'succeeded', 'unknown']);
const SETTLED_STATUSES = new Set<LedgerStatus>(['succeeded', 'tool_error', 'failed_before_dispatch']);
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const HEX64_RE = /^[a-f0-9]{64}$/;

const UTF8_ENCODER = new TextEncoder();
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);
const sha256W = new Uint32Array(64);
const SHA256_SYNC_LIMIT = 4096;

function quoteStringFast(s: string): string {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) {
      return JSON.stringify(s);
    }
  }
  return `"${s}"`;
}

const canonicalSeenStack: object[] = [];

function canonicalize(value: unknown, inArray: boolean): string {
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  const type = typeof value;
  if (type === 'string') return quoteStringFast(value as string);
  if (type === 'number') return Number.isFinite(value as number) ? String(value as number) : 'null';
  if (type === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  if (type === 'undefined' || type === 'function' || type === 'symbol') return inArray ? 'null' : '';
  if (type !== 'object') return 'null';
  const obj = value as object;
  for (let i = 0; i < canonicalSeenStack.length; i++) {
    if (canonicalSeenStack[i] === obj) throw new TypeError('Converting circular structure to canonical JSON');
  }
  canonicalSeenStack.push(obj);
  try {
    if (Array.isArray(obj)) {
      let out = '[';
      for (let i = 0; i < obj.length; i++) {
        if (i > 0) out += ',';
        out += canonicalize(obj[i], true);
      }
      return out + ']';
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec);
    const kLen = keys.length;
    if (kLen <= 8) {
      for (let i = 1; i < kLen; i++) {
        const cur = keys[i]!;
        let j = i - 1;
        while (j >= 0 && keys[j]! > cur) {
          keys[j + 1] = keys[j]!;
          j--;
        }
        keys[j + 1] = cur;
      }
    } else {
      keys.sort();
    }
    let out = '{';
    let wrote = false;
    for (let i = 0; i < kLen; i++) {
      const key = keys[i]!;
      const prop = canonicalize(rec[key], false);
      if (prop !== '') {
        if (wrote) out += ',';
        out += quoteStringFast(key) + ':' + prop;
        wrote = true;
      }
    }
    return out + '}';
  } finally {
    canonicalSeenStack.pop();
  }
}

export const canonicalJson = (value: unknown): string => {
  try {
    return canonicalize(value, false) || 'null';
  } finally {
    canonicalSeenStack.length = 0;
  }
};

function sha256HexSync(input: string): string {
  const sLen = input.length;
  let isAscii = true;
  for (let i = 0; i < sLen; i++) {
    if (input.charCodeAt(i) >= 0x80) {
      isAscii = false;
      break;
    }
  }
  const srcBytes = isAscii ? null : UTF8_ENCODER.encode(input);
  const byteLen = srcBytes ? srcBytes.length : sLen;
  const paddedLen = (byteLen + 9 + 63) & ~63;
  const buf = new Uint8Array(paddedLen);
  if (srcBytes) {
    buf.set(srcBytes);
  } else {
    for (let i = 0; i < sLen; i++) buf[i] = input.charCodeAt(i);
  }
  buf[byteLen] = 0x80;
  const bitLenHi = Math.floor((byteLen * 8) / 0x100000000);
  const bitLenLo = (byteLen * 8) >>> 0;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = sha256W;
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  return (
    HEX_TABLE[(h0 >>> 24) & 255]! +
    HEX_TABLE[(h0 >>> 16) & 255]! +
    HEX_TABLE[(h0 >>> 8) & 255]! +
    HEX_TABLE[h0 & 255]! +
    HEX_TABLE[(h1 >>> 24) & 255]! +
    HEX_TABLE[(h1 >>> 16) & 255]! +
    HEX_TABLE[(h1 >>> 8) & 255]! +
    HEX_TABLE[h1 & 255]! +
    HEX_TABLE[(h2 >>> 24) & 255]! +
    HEX_TABLE[(h2 >>> 16) & 255]! +
    HEX_TABLE[(h2 >>> 8) & 255]! +
    HEX_TABLE[h2 & 255]! +
    HEX_TABLE[(h3 >>> 24) & 255]! +
    HEX_TABLE[(h3 >>> 16) & 255]! +
    HEX_TABLE[(h3 >>> 8) & 255]! +
    HEX_TABLE[h3 & 255]! +
    HEX_TABLE[(h4 >>> 24) & 255]! +
    HEX_TABLE[(h4 >>> 16) & 255]! +
    HEX_TABLE[(h4 >>> 8) & 255]! +
    HEX_TABLE[h4 & 255]! +
    HEX_TABLE[(h5 >>> 24) & 255]! +
    HEX_TABLE[(h5 >>> 16) & 255]! +
    HEX_TABLE[(h5 >>> 8) & 255]! +
    HEX_TABLE[h5 & 255]! +
    HEX_TABLE[(h6 >>> 24) & 255]! +
    HEX_TABLE[(h6 >>> 16) & 255]! +
    HEX_TABLE[(h6 >>> 8) & 255]! +
    HEX_TABLE[h6 & 255]! +
    HEX_TABLE[(h7 >>> 24) & 255]! +
    HEX_TABLE[(h7 >>> 16) & 255]! +
    HEX_TABLE[(h7 >>> 8) & 255]! +
    HEX_TABLE[h7 & 255]!
  );
}

export async function sha256Hex(input: string): Promise<string> {
  if (input.length <= SHA256_SYNC_LIMIT) return sha256HexSync(input);
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(input)));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_TABLE[bytes[i]!]!;
  return out;
}

const scopedHash = (scope: string, hash: string) => sha256HexSync(`${scope}\0${hash}`);

export async function computeExecutionKeys(input: {
  scopeUrl: string;
  callId: string;
  toolName: string;
  args?: unknown;
  providerKey?: string;
}): Promise<ExecutionKeys> {
  const fpInput = input.providerKey
    ? `${input.providerKey}\0${input.toolName}\0${canonicalJson(input.args ?? {})}`
    : `${input.toolName}\0${canonicalJson(input.args ?? {})}`;
  const [scopeHash, fingerprint] = await Promise.all([
    sha256Hex(normalizeExecutionScope(input.scopeUrl)),
    sha256Hex(fpInput),
  ]);
  // A call can move to a concrete scope without storing the original call ID.
  const identity = `${input.callId}\0${fingerprint}`;
  const [callHash, legacyCallKey] = await Promise.all([sha256Hex(identity), sha256Hex(`${scopeHash}\0${identity}`)]);
  return {
    scopeHash,
    fingerprint,
    callKey: scopedHash(scopeHash, callHash),
    semanticKey: scopedHash(scopeHash, fingerprint),
    legacyCallKey,
    promotionHash: isEphemeralScope(input.scopeUrl) ? callHash : undefined,
  };
}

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
  const checkSemantic = (opts.includeSemantic ?? true) && opts.mutating;
  const priorExact = checkExact ? ledger.findExact(keys) : undefined;
  const priorSemantic = checkSemantic ? ledger.findRecentBySemanticKey(keys.semanticKey) : undefined;
  if (opts.mode === 'automatic') {
    if (priorExact?.status === 'succeeded' || priorExact?.status === 'tool_error') return 'duplicate_completed';
    if (priorExact?.status === 'unknown' || priorExact?.status === 'dispatched' || priorExact?.status === 'claimed')
      return 'duplicate_unknown';
    return priorSemantic ? (priorSemantic.status === 'unknown' ? 'duplicate_unknown' : 'duplicate_repeat') : 'allow';
  }
  return (priorExact?.status === 'unknown' || priorSemantic?.status === 'unknown') && !opts.confirmUnknown
    ? 'duplicate_unknown'
    : 'allow';
}

function validateRecord(raw: unknown): ExecutionLedgerRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const isHex = (v: unknown): v is string => typeof v === 'string' && HEX64_RE.test(v);
  const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (
    r.version !== LEDGER_VERSION ||
    typeof r.recordId !== 'string' ||
    !UUID_RE.test(r.recordId) ||
    !isHex(r.scopeHash) ||
    !isHex(r.callKey) ||
    !isHex(r.fingerprint) ||
    !isHex(r.semanticKey) ||
    !VALID_STATUSES.has(r.status as LedgerStatus) ||
    typeof r.mutating !== 'boolean' ||
    !VALID_MODES.has(r.mode as ExecutionMode) ||
    !isTime(r.createdAt) ||
    !isTime(r.updatedAt)
  )
    return undefined;
  return {
    version: LEDGER_VERSION,
    recordId: r.recordId,
    scopeHash: r.scopeHash,
    callKey: r.callKey,
    fingerprint: r.fingerprint,
    semanticKey: r.semanticKey,
    ...(isHex(r.tabHash) && isHex(r.callHash) ? { tabHash: r.tabHash, callHash: r.callHash } : {}),
    status: r.status as LedgerStatus,
    mutating: r.mutating,
    mode: r.mode as ExecutionMode,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    ...(typeof r.unknownReason === 'string' && VALID_UNKNOWN_REASONS.has(r.unknownReason as UnknownReason)
      ? { unknownReason: r.unknownReason as UnknownReason }
      : {}),
    ...(typeof r.rerunOf === 'string' && UUID_RE.test(r.rerunOf) ? { rerunOf: r.rerunOf } : {}),
  };
}

const isRecordNewer = (a: ExecutionLedgerRecord, b: ExecutionLedgerRecord): boolean =>
  a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.createdAt >= b.createdAt);

export class ExecutionLedger {
  private records: ExecutionLedgerRecord[] = [];
  private snapshots = new WeakMap<ExecutionLedgerRecord, { copy: ExecutionLedgerRecord; bytes: number }>();
  private byId = new Map<string, ExecutionLedgerRecord>();
  private byCallKey = new Map<string, ExecutionLedgerRecord[]>();
  private latestEffectiveByCallKey = new Map<string, ExecutionLedgerRecord>();
  private bySemanticKey = new Map<string, ExecutionLedgerRecord[]>();
  private activeRecordIds = new Set<string>();
  private sessionNonce: string = crypto.randomUUID();
  private writeChain: Promise<void> = Promise.resolve();
  private storageOverride?: ExecutionLedgerStorage;
  notice = '';
  readonly ready: Promise<void>;

  constructor(storage?: ExecutionLedgerStorage) {
    this.storageOverride = storage;
    this.ready = this.load();
  }

  private indexRecord(record: ExecutionLedgerRecord): void {
    this.byId.set(record.recordId, record);
    let callBucket = this.byCallKey.get(record.callKey);
    if (!callBucket) this.byCallKey.set(record.callKey, (callBucket = []));
    callBucket.push(record);
    if (EFFECTIVE_STATUSES.has(record.status)) {
      const prev = this.latestEffectiveByCallKey.get(record.callKey);
      if (!prev || isRecordNewer(record, prev)) this.latestEffectiveByCallKey.set(record.callKey, record);
    }
    let semBucket = this.bySemanticKey.get(record.semanticKey);
    if (!semBucket) this.bySemanticKey.set(record.semanticKey, (semBucket = []));
    semBucket.push(record);
  }

  private rebuildIndices(): void {
    this.byId.clear();
    this.byCallKey.clear();
    this.latestEffectiveByCallKey.clear();
    this.bySemanticKey.clear();
    for (let i = 0; i < this.records.length; i++) this.indexRecord(this.records[i]!);
  }

  private recomputeLatestCallKey(callKey: string): void {
    const bucket = this.byCallKey.get(callKey);
    if (!bucket) {
      this.latestEffectiveByCallKey.delete(callKey);
      return;
    }
    let best: ExecutionLedgerRecord | undefined;
    for (let i = 0; i < bucket.length; i++) {
      const r = bucket[i]!;
      if (EFFECTIVE_STATUSES.has(r.status) && (!best || isRecordNewer(r, best))) best = r;
    }
    if (best) this.latestEffectiveByCallKey.set(callKey, best);
    else this.latestEffectiveByCallKey.delete(callKey);
  }

  private getStorage(): ExecutionLedgerStorage | undefined {
    return this.storageOverride ?? (globalThis.chrome?.storage?.local as unknown as ExecutionLedgerStorage | undefined);
  }
  private setStorageUnavailable(): void {
    this.notice = 'Execution ledger storage unavailable. Deduplication may not survive a worker restart.';
  }

  private async load(): Promise<void> {
    // Tab numbers can repeat after a browser restart. A failed session read leaves promotion worker-local.
    const session = globalThis.chrome?.storage?.session;
    if (session) {
      try {
        const { ledgerSession } = await session.get('ledgerSession');
        if (typeof ledgerSession === 'string' && UUID_RE.test(ledgerSession)) this.sessionNonce = ledgerSession;
        else await session.set({ ledgerSession: this.sessionNonce });
      } catch {
        // Keep the worker nonce.
      }
    }
    const storage = this.getStorage();
    let dirty = false;
    const now = Date.now();
    const loaded: ExecutionLedgerRecord[] = [];
    if (storage?.get) {
      try {
        const envelope = (await storage.get(EXECUTION_LEDGER_KEY))?.[EXECUTION_LEDGER_KEY] as
          { records?: unknown } | undefined;
        if (envelope && !Array.isArray(envelope.records)) dirty = true;
        for (const row of Array.isArray(envelope?.records) ? envelope.records : []) {
          const valid = validateRecord(row);
          if (!valid) {
            dirty = true;
            continue;
          }
          if (
            !this.activeRecordIds.has(valid.recordId) &&
            (valid.status === 'claimed' || valid.status === 'dispatched')
          ) {
            valid.status = valid.status === 'claimed' ? 'failed_before_dispatch' : 'unknown';
            if (valid.status === 'unknown') valid.unknownReason = 'worker_restarted';
            valid.updatedAt = now;
            dirty = true;
          }
          loaded.push(valid);
        }
      } catch {
        this.setStorageUnavailable();
      }
    } else this.setStorageUnavailable();

    const byId = new Map<string, ExecutionLedgerRecord>();
    for (const r of [...loaded, ...this.records]) byId.set(r.recordId, r);
    this.records = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
    this.rebuildIndices();
    if (this.prune(now) || dirty) await this.persist();
  }

  private evictionRank(r: ExecutionLedgerRecord, now: number): number {
    if (this.activeRecordIds.has(r.recordId)) return 4;
    if (r.status === 'dispatched' || r.status === 'claimed') return 3;
    return r.status === 'unknown' ? (now - r.updatedAt <= UNKNOWN_RECENT_MS ? 2 : 1) : 0;
  }

  private prune(now = Date.now()): boolean {
    const cutoff = now - TTL_MS;
    const kept: ExecutionLedgerRecord[] = [];
    let bytes = 26; // {"version":1,"records":[]}
    for (const record of this.records) {
      if (record.updatedAt < cutoff && !this.activeRecordIds.has(record.recordId)) continue;
      let snapshot = this.snapshots.get(record);
      if (!snapshot) {
        snapshot = { copy: { ...record }, bytes: JSON.stringify(record).length };
        this.snapshots.set(record, snapshot);
      }
      bytes += snapshot.bytes + (kept.length ? 1 : 0);
      kept.push(record);
    }
    if (kept.length > MAX_RECORDS || bytes > MAX_BYTES) {
      const sorted = kept
        .map(record => ({ record, rank: this.evictionRank(record, now) }))
        .sort((a, b) => a.rank - b.rank || a.record.updatedAt - b.record.updatedAt);
      const drop = new Set<ExecutionLedgerRecord>();
      for (const { record } of sorted) {
        const remaining = kept.length - drop.size;
        if (remaining <= MAX_RECORDS && bytes <= MAX_BYTES) break;
        bytes -= this.snapshots.get(record)!.bytes + (remaining > 1 ? 1 : 0);
        drop.add(record);
      }
      this.records = kept.filter(r => !drop.has(r));
    } else {
      if (kept.length === this.records.length) return false;
      this.records = kept;
    }
    this.rebuildIndices();
    return true;
  }

  private persist(): Promise<boolean> {
    let ok = false;
    const task = this.writeChain.then(async () => {
      const storage = this.getStorage();
      if (!storage?.set) {
        this.setStorageUnavailable();
        return;
      }
      this.prune();
      try {
        await storage.set({
          [EXECUTION_LEDGER_KEY]: {
            version: LEDGER_VERSION,
            records: this.records.map(r => this.snapshots.get(r)!.copy),
          },
        });
        this.notice = '';
        ok = true;
      } catch {
        this.setStorageUnavailable();
      }
    });
    this.writeChain = task;
    return task.then(() => ok);
  }

  getRecord(recordId: string): ExecutionLedgerRecord | undefined {
    const found = this.byId.get(recordId);
    return found ? { ...found } : undefined;
  }
  findLatestByCallKey(callKey: string): ExecutionLedgerRecord | undefined {
    const best = this.latestEffectiveByCallKey.get(callKey);
    return best ? { ...best } : undefined;
  }
  findExact({ callKey, legacyCallKey }: ExecutionKeys): ExecutionLedgerRecord | undefined {
    const current = this.findLatestByCallKey(callKey);
    const legacy = legacyCallKey && this.findLatestByCallKey(legacyCallKey);
    return legacy && (!current || isRecordNewer(legacy, current)) ? legacy : current;
  }
  findRecentBySemanticKey(semanticKey: string, windowMs = REPEAT_WINDOW_MS): ExecutionLedgerRecord | undefined {
    const bucket = this.bySemanticKey.get(semanticKey);
    if (!bucket) return undefined;
    const cutoff = Date.now() - windowMs;
    let best: ExecutionLedgerRecord | undefined;
    for (let i = 0; i < bucket.length; i++) {
      const r = bucket[i]!;
      if (
        REPEAT_STATUSES.has(r.status) &&
        (r.updatedAt >= cutoff || r.createdAt >= cutoff) &&
        (!best || isRecordNewer(r, best))
      ) {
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
    if (input.promotionHash && input.tabId !== undefined && Number.isInteger(input.tabId) && input.tabId >= 0) {
      record.tabHash = scopedHash(this.sessionNonce, String(input.tabId));
      record.callHash = input.promotionHash;
    }
    this.records.push(record);
    this.indexRecord(record);
    this.activeRecordIds.add(record.recordId);
    return { ...record };
  }

  private async updateStatus(
    recordId: string,
    status: LedgerStatus,
    opts?: { reason?: UnknownReason; deactivate?: boolean; guardSettled?: boolean },
  ): Promise<boolean> {
    const record = this.byId.get(recordId);
    if (!record || (opts?.guardSettled && SETTLED_STATUSES.has(record.status))) return false;
    this.snapshots.delete(record);
    const prevStatus = record.status;
    record.status = status;
    if (opts?.reason) record.unknownReason = opts.reason;
    else delete record.unknownReason;
    record.updatedAt = Date.now();
    if (opts?.deactivate) this.activeRecordIds.delete(recordId);
    if (EFFECTIVE_STATUSES.has(status)) {
      const prevBest = this.latestEffectiveByCallKey.get(record.callKey);
      if (!prevBest || prevBest === record) {
        this.latestEffectiveByCallKey.set(record.callKey, record);
      } else if (
        record.updatedAt > prevBest.updatedAt ||
        (record.updatedAt === prevBest.updatedAt && record.createdAt > prevBest.createdAt)
      ) {
        this.latestEffectiveByCallKey.set(record.callKey, record);
      } else if (record.updatedAt === prevBest.updatedAt && record.createdAt === prevBest.createdAt) {
        this.recomputeLatestCallKey(record.callKey);
      }
    } else if (EFFECTIVE_STATUSES.has(prevStatus)) {
      this.recomputeLatestCallKey(record.callKey);
    }
    return this.persist();
  }

  async markDispatched(recordId: string) {
    return { persisted: await this.updateStatus(recordId, 'dispatched') };
  }
  async markSettled(recordId: string, outcome: 'succeeded' | 'tool_error') {
    await this.updateStatus(recordId, outcome, { deactivate: true });
  }
  async markUnknown(recordId: string, reason: UnknownReason) {
    await this.updateStatus(recordId, 'unknown', { reason, deactivate: true, guardSettled: true });
  }
  async markFailedBeforeDispatch(recordId: string) {
    await this.updateStatus(recordId, 'failed_before_dispatch', { deactivate: true });
  }

  async promoteScope(oldUrl: string, newUrl: string, tabId: number): Promise<number> {
    await this.ready;
    if (!canPromoteConversation(oldUrl, newUrl)) return 0;
    const [oldScopeHash, newScopeHash] = await Promise.all([
      sha256Hex(normalizeExecutionScope(oldUrl)),
      sha256Hex(normalizeExecutionScope(newUrl)),
    ]);
    if (oldScopeHash === newScopeHash) return 0;
    const now = Date.now();
    const cutoff = now - PROMOTE_WINDOW_MS;
    const tabHash = scopedHash(this.sessionNonce, String(tabId));
    let promoted = 0;
    for (const src of this.records) {
      if (src.scopeHash !== oldScopeHash || src.createdAt < cutoff || src.status === 'failed_before_dispatch') continue;
      if (src.tabHash !== tabHash || !src.callHash) continue;
      const newSemanticKey = scopedHash(newScopeHash, src.fingerprint);
      const newCallKey = scopedHash(newScopeHash, src.callHash);
      const existingBucket = this.byCallKey.get(newCallKey);
      if (
        existingBucket?.some(
          r => r.scopeHash === newScopeHash && r.status === src.status && r.createdAt === src.createdAt,
        )
      )
        continue;
      const copy: ExecutionLedgerRecord = {
        ...src,
        recordId: globalThis.crypto.randomUUID(),
        scopeHash: newScopeHash,
        callKey: newCallKey,
        semanticKey: newSemanticKey,
        updatedAt: now,
      };
      delete copy.tabHash;
      delete copy.callHash;
      this.records.push(copy);
      this.indexRecord(copy);
      promoted++;
    }
    if (promoted > 0) await this.persist();
    return promoted;
  }

  async clear(): Promise<void> {
    await this.ready;
    this.records = [];
    this.byId.clear();
    this.byCallKey.clear();
    this.latestEffectiveByCallKey.clear();
    this.bySemanticKey.clear();
    this.activeRecordIds.clear();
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

export function resolveScopedEnablement(storage: Record<string, unknown>, scopeKey: string): unknown {
  const byScope = storage.mcp_tool_preferences_by_scope;
  const scoped =
    byScope && typeof byScope === 'object' && !Array.isArray(byScope)
      ? (byScope as Record<string, { enabled?: unknown }>)[scopeKey]
      : undefined;
  return scoped && Array.isArray(scoped.enabled) ? scoped.enabled : storage.mcp_tool_enablement;
}

export function classifyUnknownReason(error: unknown): UnknownReason {
  const msg = error instanceof Error ? error.message : '';
  if (/timed? ?out/i.test(msg)) return 'timeout';
  return /connect|closed|network|fetch failed|transport|unavailable|lost/i.test(msg) ? 'transport_lost' : 'other';
}

export interface GatedToolCallOptions<T> {
  toolName: string;
  args: Record<string, unknown> | undefined;
  scopeUrl: string;
  providerKey: string;
  idempotencyKey?: string;
  effectiveMode: ExecutionMode;
  derivedAutomated: boolean;
  isOptionsSender: boolean;
  confirmUnknown?: boolean;
  bridgeMode: string;
  tabId?: number;
  resolveHints: () => Promise<{ hints: ToolHints; gateArgs: Record<string, unknown> | undefined }>;
  commandGuardrail?: () => Promise<boolean>;
  isStale?: () => boolean;
  staleMessage?: string;
  onDeny?: (reason: GatedDenyReason, subReason?: string) => void;
  onAllowed?: () => void;
  dispatch: (recordId: string) => Promise<T>;
  isToolError: (result: T) => boolean;
  onSettled?: (result: T, toolOk: boolean) => void;
  onError?: (error: unknown, unknownReason: UnknownReason) => void;
}

export async function executeGatedToolCall<T>(opts: GatedToolCallOptions<T>): Promise<T> {
  const { toolName, args, scopeUrl, providerKey, idempotencyKey, effectiveMode, derivedAutomated, isOptionsSender } =
    opts;
  const deny = (reason: GatedDenyReason, code: CallErrorCode, msg: string): never => {
    opts.onDeny?.(reason);
    throw new McpCallError(code, msg);
  };
  const keys = await computeExecutionKeys({
    scopeUrl,
    callId: idempotencyKey || crypto.randomUUID(),
    toolName,
    args: args || {},
    providerKey,
  });
  await executionLedger.ready;
  const { hints, gateArgs } = await opts.resolveHints();
  const mutating = callEffect(toolName, args, hints) !== 'readonly';
  const priorExact = idempotencyKey ? executionLedger.findExact(keys) : undefined;
  const priorSemantic = mutating ? executionLedger.findRecentBySemanticKey(keys.semanticKey) : undefined;
  const baseCheck = {
    mutating,
    mode: effectiveMode,
    hasExact: Boolean(idempotencyKey),
    confirmUnknown: opts.confirmUnknown,
  };

  if (derivedAutomated) {
    const v = checkExecutionDuplicate(executionLedger, keys, { ...baseCheck, includeSemantic: false });
    if (v === 'duplicate_completed')
      deny(
        'duplicateCompleted',
        'duplicate_completed',
        'Already executed: this call already completed. Use Run again to execute intentionally.',
      );
    if (v === 'duplicate_unknown')
      deny(
        'duplicateUnknown',
        'duplicate_unknown',
        'Execution outcome unknown: this call may already have run. Check side effects before rerunning manually.',
      );
  } else if (
    !isOptionsSender &&
    checkExecutionDuplicate(executionLedger, keys, { ...baseCheck, includeSemantic: true }) === 'duplicate_unknown'
  ) {
    deny(
      'duplicateUnknown',
      'duplicate_unknown',
      'Previous execution outcome is unknown. Check side effects and confirm rerun.',
    );
  }

  const gateStorage = await chrome.storage.local.get([
    'mcp_tool_enablement',
    'mcp_tool_preferences_by_scope',
    'mcpBridgePolicies',
    'mcpTrustedBridges',
    'mcpAllowedTools',
  ]);
  const decision = evaluateCallGate({
    toolName,
    args: gateArgs,
    automated: derivedAutomated,
    commandGuardrail: opts.commandGuardrail ? await opts.commandGuardrail() : false,
    bridgeMode: opts.bridgeMode,
    ...hints,
    storedEnablement: resolveScopedEnablement(gateStorage, providerKey),
    bridgePolicies: gateStorage.mcpBridgePolicies,
    trustedBridges: gateStorage.mcpTrustedBridges,
    allowedTools: gateStorage.mcpAllowedTools,
  });
  if (!decision.ok) {
    deny(
      decision.code === 'approval_required' ? 'approval' : decision.code === 'tool_disabled' ? 'disabled' : 'denied',
      decision.code ?? 'policy_denied',
      decision.reason || `Tool "${toolName}" is not permitted`,
    );
  }
  // Synchronous final re-check immediately before claim() (zero awaits in between)
  // eliminates TOCTOU double-dispatch across concurrent callers sharing exact or semantic keys.
  if (derivedAutomated) {
    if (idempotencyKey) {
      const exactVerdict = checkExecutionDuplicate(executionLedger, keys, { ...baseCheck, includeSemantic: false });
      if (exactVerdict === 'duplicate_completed')
        deny(
          'duplicateCompleted',
          'duplicate_completed',
          'Already executed: this call already completed. Use Run again to execute intentionally.',
        );
      if (exactVerdict === 'duplicate_unknown')
        deny(
          'duplicateUnknown',
          'duplicate_unknown',
          'Execution outcome unknown: this call may already have run. Check side effects before rerunning manually.',
        );
    }
    if (mutating) {
      const v = checkExecutionDuplicate(executionLedger, keys, {
        mutating,
        mode: effectiveMode,
        hasExact: false,
        includeSemantic: true,
      });
      if (v !== 'allow') {
        const latestSemantic = executionLedger.findRecentBySemanticKey(keys.semanticKey);
        deny(
          v === 'duplicate_unknown' ? 'duplicateUnknown' : 'duplicateRepeat',
          v === 'duplicate_unknown' ? 'duplicate_unknown' : 'duplicate_repeat',
          `Repeated model command blocked — identical command already ran (${latestSemantic?.status ?? priorSemantic?.status ?? 'unknown'}). This call requires manual approval.`,
        );
      }
    }
  } else if (
    !isOptionsSender &&
    checkExecutionDuplicate(executionLedger, keys, { ...baseCheck, includeSemantic: true }) === 'duplicate_unknown'
  ) {
    deny(
      'duplicateUnknown',
      'duplicate_unknown',
      'Previous execution outcome is unknown. Check side effects and confirm rerun.',
    );
  }

  const ledgerRecord = executionLedger.claim({
    ...keys,
    mutating,
    mode: effectiveMode,
    rerunOf: !derivedAutomated ? (priorExact?.recordId ?? (mutating ? priorSemantic?.recordId : undefined)) : undefined,
    tabId: opts.tabId,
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
