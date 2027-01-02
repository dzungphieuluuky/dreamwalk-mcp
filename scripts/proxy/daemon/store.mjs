import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../canonical-json.mjs';

export const SCHEMA_VERSION = 1;
export const DEFAULT_LEDGER_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_LEDGER_RECORDS = 5000;
export const DEFAULT_UNKNOWN_RECENT_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_REPEAT_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_ARTIFACTS_PER_CONVERSATION = 50;
export const DEFAULT_MAX_ARTIFACT_TOTAL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PRUNE_EVERY_CLAIMS = 100;

const MAX_SYMLINK_HOPS = 40;
const VALID_MODES = new Set(['automatic', 'manual', 'rerun']);
const VALID_SETTLED = new Set(['succeeded', 'tool_error']);
const VALID_UNKNOWN_REASONS = new Set(['daemon_restarted', 'worker_restarted', 'timeout', 'transport_lost', 'other']);
const VALID_SANDBOX_MODES = new Set(['strict', 'readonly', 'unsandboxed']);
const EFFECTIVE_STATUSES_SQL = `'claimed','dispatched','succeeded','tool_error','unknown'`;
const REPEAT_STATUSES_SQL = `'claimed','dispatched','succeeded','unknown'`;

export class RootAccessError extends Error {
  constructor(message, targetPath) {
    super(message);
    this.name = 'RootAccessError';
    this.code = 'root_denied';
    this.targetPath = targetPath;
  }
}

export function normalizeConversationKey(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    const base = `${parsed.origin}${parsed.pathname}`;
    if (parsed.hostname === 'www.google.com' && parsed.pathname === '/search') {
      const kept = new URLSearchParams();
      for (const key of ['q', 'udm']) {
        const val = parsed.searchParams.get(key);
        if (val !== null) kept.set(key, val);
      }
      const query = kept.toString();
      return query ? `${base}?${query}` : base;
    }
    return base;
  } catch {
    return String(url || '')
      .split('#')[0]
      .split('?')[0];
  }
}

const sha256Hex = input => createHash('sha256').update(input, 'utf8').digest('hex');
const scopedHash = (scope, hash) => sha256Hex(`${scope}\0${hash}`);

/** @param {{ scopeUrl: string; callId: string; toolName: string; args?: unknown; providerKey?: string }} input */
export function computeExecutionKeys({ scopeUrl, callId, toolName, args = {}, providerKey = undefined }) {
  const fpInput = providerKey
    ? `${providerKey}\0${toolName}\0${canonicalJson(args ?? {})}`
    : `${toolName}\0${canonicalJson(args ?? {})}`;
  const scopeHash = sha256Hex(normalizeConversationKey(scopeUrl));
  const fingerprint = sha256Hex(fpInput);
  const callHash = sha256Hex(`${callId}\0${fingerprint}`);
  return {
    scopeHash,
    fingerprint,
    callKey: scopedHash(scopeHash, callHash),
    semanticKey: scopedHash(scopeHash, fingerprint),
  };
}

function assertValidConvId(convId) {
  if (typeof convId !== 'string' || !convId.trim() || convId.includes('\0')) {
    throw new Error('conversationId must be a non-empty string without NUL bytes');
  }
  return /^https?:\/\//i.test(convId) ? normalizeConversationKey(convId) : convId;
}

function assertValidPathString(rawPath, ErrCtor = Error) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new ErrCtor('path must be a non-empty string without NUL bytes', rawPath);
  }
  return resolve(rawPath);
}

export function canonicalizeRootDir(dirPath) {
  const abs = assertValidPathString(dirPath);
  const real = realpathSync(abs);
  if (!statSync(real).isDirectory()) {
    throw new Error(`Mounted root must be a directory: ${dirPath}`);
  }
  return real;
}

function isWithinRoot(candidate, root) {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.startsWith(prefix);
}

function resolveCanonicalTarget(absPath, hops = 0) {
  if (hops > MAX_SYMLINK_HOPS) {
    throw new RootAccessError(`Too many symlink levels resolving path: ${absPath}`, absPath);
  }
  try {
    return realpathSync(absPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw new RootAccessError(`Cannot resolve path: ${absPath}`, absPath);
  }

  // Walk up until we find an existing ancestor or dangling symlink.
  const tail = [];
  let cur = absPath;
  while (true) {
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) {
        const linkTarget = resolve(dirname(cur), readlinkSync(cur));
        const resolvedLink = resolveCanonicalTarget(linkTarget, hops + 1);
        return tail.length ? join(resolvedLink, ...tail.reverse()) : resolvedLink;
      }
      const realBase = realpathSync(cur);
      return tail.length ? join(realBase, ...tail.reverse()) : realBase;
    } catch (err) {
      if (err instanceof RootAccessError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new RootAccessError(`Cannot inspect path ancestor: ${cur}`, absPath);
      }
      const parent = dirname(cur);
      if (parent === cur) return absPath;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

function parseJsonArray(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function mapSessionRow(row) {
  if (!row) return null;
  return {
    conversationId: row.conversation_id,
    mountedRoots: parseJsonArray(row.mounted_roots_json, []),
    tainted: Boolean(row.tainted),
    taintReason: row.taint_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapLedgerRow(row) {
  if (!row) return null;
  return {
    recordId: row.record_id,
    scopeHash: row.scope_hash,
    callKey: row.call_key,
    fingerprint: row.fingerprint,
    semanticKey: row.semantic_key,
    status: row.status,
    ...(row.unknown_reason ? { unknownReason: row.unknown_reason } : {}),
    mutating: Boolean(row.mutating),
    mode: row.mode,
    ...(row.rerun_of ? { rerunOf: row.rerun_of } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPolicyRow(row) {
  if (!row) return null;
  return {
    scopeKey: row.scope_key,
    enabledTools: parseJsonArray(row.enabled_tools_json, null),
    sandboxMode: row.sandbox_mode ?? null,
    allowNetHosts: parseJsonArray(row.allow_net_hosts_json, null),
    updatedAt: row.updated_at,
  };
}

function countLines(body) {
  if (!body) return 0;
  let count = 1;
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function truncateUtf8Bytes(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes (10xxxxxx) so we never split a code point.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

export class DaemonStore {
  constructor(
    dbPath = ':memory:',
    {
      ttlMs = DEFAULT_LEDGER_TTL_MS,
      maxLedgerRecords = DEFAULT_MAX_LEDGER_RECORDS,
      unknownRecentMs = DEFAULT_UNKNOWN_RECENT_MS,
      repeatWindowMs = DEFAULT_REPEAT_WINDOW_MS,
      maxArtifactsPerConversation = DEFAULT_MAX_ARTIFACTS_PER_CONVERSATION,
      maxArtifactTotalBytes = DEFAULT_MAX_ARTIFACT_TOTAL_BYTES,
      pruneEveryClaims = DEFAULT_PRUNE_EVERY_CLAIMS,
    } = {},
  ) {
    this.dbPath = dbPath;
    this.ttlMs = ttlMs;
    this.maxLedgerRecords = maxLedgerRecords;
    this.unknownRecentMs = unknownRecentMs;
    this.repeatWindowMs = repeatWindowMs;
    this.maxArtifactsPerConversation = maxArtifactsPerConversation;
    this.maxArtifactTotalBytes = maxArtifactTotalBytes;
    this.pruneEveryClaims = Math.max(1, Math.floor(pruneEveryClaims));
    this._claimsSincePrune = 0;
    this._closed = false;

    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this._initSchema();
    this.recoveryStats = this._recoverInFlight();
    this.pruneLedger();
  }

  _inTransaction(fn, immediate = false) {
    this.db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if connection already rolled back.
      }
      throw err;
    }
  }

  _initSchema() {
    this._inTransaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          conversation_id TEXT PRIMARY KEY,
          mounted_roots_json TEXT NOT NULL DEFAULT '[]',
          tainted INTEGER NOT NULL DEFAULT 0,
          taint_reason TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS execution_ledger (
          record_id TEXT PRIMARY KEY,
          scope_hash TEXT NOT NULL,
          call_key TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          semantic_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('claimed','dispatched','succeeded','tool_error','failed_before_dispatch','unknown')),
          unknown_reason TEXT,
          mutating INTEGER NOT NULL DEFAULT 0,
          mode TEXT NOT NULL CHECK (mode IN ('automatic','manual','rerun')),
          rerun_of TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_ledger_call_key ON execution_ledger(call_key, updated_at);
        CREATE INDEX IF NOT EXISTS idx_ledger_semantic_key ON execution_ledger(semantic_key, updated_at);
        CREATE INDEX IF NOT EXISTS idx_ledger_status ON execution_ledger(status, updated_at);

        CREATE TABLE IF NOT EXISTS artifacts (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          file_name TEXT NOT NULL,
          body TEXT NOT NULL,
          total_lines INTEGER NOT NULL,
          source_chars INTEGER NOT NULL,
          truncated_at_store_cap INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_artifacts_conv ON artifacts(conversation_id, created_at);

        CREATE TABLE IF NOT EXISTS policies (
          scope_key TEXT PRIMARY KEY,
          enabled_tools_json TEXT,
          sandbox_mode TEXT,
          allow_net_hosts_json TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS checkpoints (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          run_id TEXT,
          files_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_checkpoints_conv ON checkpoints(conversation_id, created_at);
      `);
      this.db
        .prepare(
          `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(String(SCHEMA_VERSION));
    }, true);
  }

  _recoverInFlight(now = Date.now()) {
    return this._inTransaction(() => {
      const failedRes = this.db
        .prepare(`UPDATE execution_ledger SET status = 'failed_before_dispatch', updated_at = ? WHERE status = 'claimed'`)
        .run(now);
      const unknownRes = this.db
        .prepare(
          `UPDATE execution_ledger SET status = 'unknown', unknown_reason = 'daemon_restarted', updated_at = ? WHERE status = 'dispatched'`,
        )
        .run(now);
      return {
        failedBeforeDispatch: Number(failedRes.changes ?? 0),
        markedUnknown: Number(unknownRes.changes ?? 0),
      };
    }, true);
  }

  // ── Sessions & Multi-Root Confinement ──────────────────────────────────

  getSession(convId) {
    const id = assertValidConvId(convId);
    const row = this.db.prepare('SELECT * FROM sessions WHERE conversation_id = ?').get(id);
    return mapSessionRow(row);
  }

  _upsertSessionRoots(convId, roots, now = Date.now()) {
    const json = JSON.stringify(roots);
    this.db
      .prepare(
        `INSERT INTO sessions (conversation_id, mounted_roots_json, tainted, taint_reason, created_at, updated_at)
         VALUES (?, ?, 0, NULL, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET mounted_roots_json = excluded.mounted_roots_json, updated_at = excluded.updated_at`,
      )
      .run(convId, json, now, now);
    return this.getSession(convId);
  }

  setMountedRoots(convId, paths, now = Date.now()) {
    const id = assertValidConvId(convId);
    if (!Array.isArray(paths)) throw new Error('paths must be an array of directory paths');
    const canonical = [];
    const seen = new Set();
    for (const raw of paths) {
      const real = canonicalizeRootDir(raw);
      if (!seen.has(real)) {
        seen.add(real);
        canonical.push(real);
      }
    }
    return this._upsertSessionRoots(id, canonical, now);
  }

  addMountedRoot(convId, dirPath, now = Date.now()) {
    const id = assertValidConvId(convId);
    const real = canonicalizeRootDir(dirPath);
    const current = this.getSession(id)?.mountedRoots ?? [];
    if (!current.includes(real)) current.push(real);
    return this._upsertSessionRoots(id, current, now);
  }

  removeMountedRoot(convId, dirPath, now = Date.now()) {
    const id = assertValidConvId(convId);
    const abs = assertValidPathString(dirPath);
    let canonical = abs;
    try {
      canonical = realpathSync(abs);
    } catch {
      // Directory may have been deleted; fall back to normalized absolute path.
    }
    const current = this.getSession(id)?.mountedRoots ?? [];
    const next = current.filter(root => root !== canonical && root !== abs);
    return this._upsertSessionRoots(id, next, now);
  }

  markTainted(convId, reason = 'untrusted_input', now = Date.now()) {
    const id = assertValidConvId(convId);
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : 'untrusted_input';
    this.db
      .prepare(
        `INSERT INTO sessions (conversation_id, mounted_roots_json, tainted, taint_reason, created_at, updated_at)
         VALUES (?, '[]', 1, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET tainted = 1, taint_reason = excluded.taint_reason, updated_at = excluded.updated_at`,
      )
      .run(id, cleanReason, now, now);
    return this.getSession(id);
  }

  clearTaint(convId, now = Date.now()) {
    const id = assertValidConvId(convId);
    this.db
      .prepare(
        `INSERT INTO sessions (conversation_id, mounted_roots_json, tainted, taint_reason, created_at, updated_at)
         VALUES (?, '[]', 0, NULL, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET tainted = 0, taint_reason = NULL, updated_at = excluded.updated_at`,
      )
      .run(id, now, now);
    return this.getSession(id);
  }

  assertPathInMountedRoots(convId, targetPath, opts = {}) {
    if (!convId && !Array.isArray(opts?.roots)) return assertValidPathString(targetPath, RootAccessError);
    const roots = Array.isArray(opts?.roots)
      ? opts.roots
      : convId
        ? (this.getSession(convId)?.mountedRoots ?? [])
        : [];
    const abs = assertValidPathString(targetPath, RootAccessError);
    if (roots.length === 0) {
      if (opts?.denyWhenEmpty) {
        throw new RootAccessError(
          `No workspace roots are mounted for this session; access to "${abs}" is denied.`,
          abs,
        );
      }
      return abs;
    }

    // Resolve symlinks and walk up past missing leaf segments so missing files
    // inside a mounted root pass confinement (allowing ENOENT / write), while
    // outside paths and dangling symlink escapes are always denied.
    let canonical;
    try {
      canonical = realpathSync(abs);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw new RootAccessError(`Path is not accessible within mounted roots: ${abs}`, abs);
      }
      canonical = resolveCanonicalTarget(abs);
    }

    if (!roots.some(root => isWithinRoot(canonical, root))) {
      throw new RootAccessError(`Path "${abs}" resolves outside the mounted roots for this session.`, abs);
    }
    return canonical;
  }

  // ── Execution Ledger ───────────────────────────────────────────────────

  computeExecutionKeys(input) {
    return computeExecutionKeys(input);
  }

  getRecord(recordId) {
    const row = this.db.prepare('SELECT * FROM execution_ledger WHERE record_id = ?').get(recordId);
    return mapLedgerRow(row);
  }

  _findLatestEffectiveRowByCallKey(callKey) {
    return (
      this.db
        .prepare(
          `SELECT * FROM execution_ledger
           WHERE call_key = ? AND status IN (${EFFECTIVE_STATUSES_SQL})
           ORDER BY updated_at DESC, created_at DESC
           LIMIT 1`,
        )
        .get(callKey) ?? null
    );
  }

  findLatestByCallKey(callKey) {
    return mapLedgerRow(this._findLatestEffectiveRowByCallKey(callKey));
  }

  _findRecentSemanticRow(semanticKey, windowMs = this.repeatWindowMs, now = Date.now()) {
    const cutoff = now - windowMs;
    return (
      this.db
        .prepare(
          `SELECT * FROM execution_ledger
           WHERE semantic_key = ? AND status IN (${REPEAT_STATUSES_SQL}) AND (updated_at >= ? OR created_at >= ?)
           ORDER BY updated_at DESC, created_at DESC
           LIMIT 1`,
        )
        .get(semanticKey, cutoff, cutoff) ?? null
    );
  }

  findRecentBySemanticKey(semanticKey, windowMs = this.repeatWindowMs, now = Date.now()) {
    return mapLedgerRow(this._findRecentSemanticRow(semanticKey, windowMs, now));
  }

  _evaluateDuplicateRow(keys, opts = {}, now = Date.now()) {
    const mutating = Boolean(opts.mutating);
    const mode = opts.mode ?? 'automatic';
    const checkExact = opts.hasExact ?? Boolean(keys.callKey);
    const checkSemantic = (opts.includeSemantic ?? true) && mutating;
    const priorExact = checkExact ? this._findLatestEffectiveRowByCallKey(keys.callKey) : null;
    const priorSemantic = checkSemantic ? this._findRecentSemanticRow(keys.semanticKey, opts.windowMs, now) : null;

    if (mode === 'automatic') {
      if (priorExact?.status === 'succeeded' || priorExact?.status === 'tool_error') {
        return { verdict: 'duplicate_completed', priorRecord: priorExact };
      }
      if (priorExact?.status === 'unknown' || priorExact?.status === 'dispatched' || priorExact?.status === 'claimed') {
        return { verdict: 'duplicate_unknown', priorRecord: priorExact };
      }
      if (priorSemantic) {
        return {
          verdict: priorSemantic.status === 'unknown' ? 'duplicate_unknown' : 'duplicate_repeat',
          priorRecord: priorSemantic,
        };
      }
      return { verdict: 'allow', priorRecord: null };
    }

    if ((priorExact?.status === 'unknown' || priorSemantic?.status === 'unknown') && !opts.confirmUnknown) {
      return {
        verdict: 'duplicate_unknown',
        priorRecord: priorExact?.status === 'unknown' ? priorExact : priorSemantic,
      };
    }
    return { verdict: 'allow', priorRecord: priorExact ?? priorSemantic };
  }

  checkDuplicate(keys, opts = {}, now = Date.now()) {
    const { verdict } = this._evaluateDuplicateRow(keys, opts, now);
    return verdict;
  }

  claimExecution(input) {
    const now = input.now ?? Date.now();
    const mode = VALID_MODES.has(input.mode) ? input.mode : 'automatic';
    const mutating = Boolean(input.mutating);
    const hasExplicitCallKey = Boolean(input.callKey) || Boolean(input.callId);
    const keys =
      input.scopeHash && input.callKey && input.fingerprint && input.semanticKey
        ? {
            scopeHash: input.scopeHash,
            callKey: input.callKey,
            fingerprint: input.fingerprint,
            semanticKey: input.semanticKey,
          }
        : computeExecutionKeys({
            scopeUrl: input.scopeUrl,
            callId: input.callId || randomUUID(),
            toolName: input.toolName,
            args: input.args ?? {},
            providerKey: input.providerKey,
          });

    const result = this._inTransaction(() => {
      const check = this._evaluateDuplicateRow(
        keys,
        {
          mutating,
          mode,
          confirmUnknown: input.confirmUnknown,
          hasExact: input.hasExact ?? hasExplicitCallKey,
          includeSemantic: input.includeSemantic,
          windowMs: input.windowMs,
        },
        now,
      );
      if (check.verdict !== 'allow') {
        return {
          allowed: false,
          verdict: check.verdict,
          priorRecord: mapLedgerRow(check.priorRecord),
        };
      }
      const recordId = randomUUID();
      const rerunOf =
        input.rerunOf ??
        (mode !== 'automatic' && check.priorRecord ? check.priorRecord.record_id : null);
      this.db
        .prepare(
          `INSERT INTO execution_ledger (
            record_id, scope_hash, call_key, fingerprint, semantic_key,
            status, unknown_reason, mutating, mode, rerun_of, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'claimed', NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          recordId,
          keys.scopeHash,
          keys.callKey,
          keys.fingerprint,
          keys.semanticKey,
          mutating ? 1 : 0,
          mode,
          rerunOf,
          now,
          now,
        );
      return {
        allowed: true,
        verdict: 'allow',
        record: this.getRecord(recordId),
      };
    }, true);
    if (result.allowed && ++this._claimsSincePrune >= this.pruneEveryClaims) {
      this._claimsSincePrune = 0;
      this.pruneLedger(now);
    }
    return result;
  }

  markDispatched(recordId, now = Date.now()) {
    const res = this.db
      .prepare(`UPDATE execution_ledger SET status = 'dispatched', unknown_reason = NULL, updated_at = ? WHERE record_id = ?`)
      .run(now, recordId);
    return Number(res.changes ?? 0) > 0;
  }

  markSettled(recordId, outcome, now = Date.now()) {
    if (!VALID_SETTLED.has(outcome)) throw new Error(`Invalid settled outcome: ${outcome}`);
    const res = this.db
      .prepare(`UPDATE execution_ledger SET status = ?, unknown_reason = NULL, updated_at = ? WHERE record_id = ?`)
      .run(outcome, now, recordId);
    return Number(res.changes ?? 0) > 0;
  }

  markUnknown(recordId, reason = 'other', now = Date.now()) {
    const safeReason = VALID_UNKNOWN_REASONS.has(reason) ? reason : 'other';
    const res = this.db
      .prepare(
        `UPDATE execution_ledger
         SET status = 'unknown', unknown_reason = ?, updated_at = ?
         WHERE record_id = ? AND status NOT IN ('succeeded','tool_error','failed_before_dispatch')`,
      )
      .run(safeReason, now, recordId);
    return Number(res.changes ?? 0) > 0;
  }

  markFailedBeforeDispatch(recordId, now = Date.now()) {
    const res = this.db
      .prepare(
        `UPDATE execution_ledger SET status = 'failed_before_dispatch', unknown_reason = NULL, updated_at = ? WHERE record_id = ?`,
      )
      .run(now, recordId);
    return Number(res.changes ?? 0) > 0;
  }

  /** @param {{ scopeUrl: string; calls?: Array<{ callId: string; toolName: string; args?: Record<string, unknown>; providerKey?: string; mutating?: boolean }>; defaultProviderKey?: string; now?: number }} input */
  getExecutionStatusBatch({ scopeUrl, calls = [], defaultProviderKey = 'loopback', now = Date.now() }) {
    const entries = [];
    for (const item of Array.isArray(calls) ? calls.slice(0, 50) : []) {
      if (!item || typeof item.callId !== 'string' || typeof item.toolName !== 'string') continue;
      const keys = computeExecutionKeys({
        scopeUrl,
        callId: item.callId,
        toolName: item.toolName,
        args: item.args ?? {},
        providerKey: item.providerKey ?? defaultProviderKey,
      });
      const priorExact = this._findLatestEffectiveRowByCallKey(keys.callKey);
      const checkSemantic = item.mutating !== false;
      const priorSemantic = checkSemantic ? this._findRecentSemanticRow(keys.semanticKey, this.repeatWindowMs, now) : null;
      const status =
        priorExact && priorExact.status !== 'claimed' && priorExact.status !== 'failed_before_dispatch'
          ? priorExact.status
          : 'none';
      entries.push({
        callId: item.callId,
        status,
        ...(priorExact?.unknown_reason ? { unknownReason: priorExact.unknown_reason } : {}),
        mutatingRepeat: Boolean(priorSemantic),
        mutatingUnknown: priorSemantic?.status === 'unknown',
      });
    }
    return entries;
  }

  clearLedger() {
    this.db.prepare('DELETE FROM execution_ledger').run();
  }

  pruneLedger(now = Date.now()) {
    const cutoff = now - this.ttlMs;
    return this._inTransaction(() => {
      const ttlRes = this.db
        .prepare(`DELETE FROM execution_ledger WHERE updated_at < ? AND status NOT IN ('claimed','dispatched')`)
        .run(cutoff);
      let deleted = Number(ttlRes.changes ?? 0);

      const { cnt } = this.db.prepare('SELECT COUNT(*) AS cnt FROM execution_ledger').get();
      if (cnt > this.maxLedgerRecords) {
        const overflow = cnt - this.maxLedgerRecords;
        const unknownCutoff = now - this.unknownRecentMs;
        const capRes = this.db
          .prepare(
            `DELETE FROM execution_ledger WHERE record_id IN (
               SELECT record_id FROM execution_ledger
               ORDER BY
                 CASE
                   WHEN status IN ('claimed','dispatched') THEN 3
                   WHEN status = 'unknown' AND updated_at >= ? THEN 2
                   WHEN status = 'unknown' THEN 1
                   ELSE 0
                 END ASC,
                 updated_at ASC
               LIMIT ?
             )`,
          )
          .run(unknownCutoff, overflow);
        deleted += Number(capRes.changes ?? 0);
      }
      return deleted;
    }, true);
  }

  // ── Artifacts ──────────────────────────────────────────────────────────

  /** @param {{ id?: string; conversationId: string; fileName: string; body: string; sourceChars?: number; truncatedAtStoreCap?: boolean; now?: number }} input */
  putArtifact({
    id = randomUUID(),
    conversationId,
    fileName,
    body,
    sourceChars = undefined,
    truncatedAtStoreCap = false,
    now = Date.now(),
  }) {
    const convId = assertValidConvId(conversationId);
    if (typeof fileName !== 'string' || !fileName.trim()) throw new Error('fileName must be a non-empty string');
    if (typeof body !== 'string') throw new Error('body must be a string');
    const actualSourceChars = typeof sourceChars === 'number' && Number.isFinite(sourceChars) ? sourceChars : body.length;
    let storedBody = body;
    let wasTruncated = Boolean(truncatedAtStoreCap);
    if (Buffer.byteLength(storedBody, 'utf8') > this.maxArtifactTotalBytes) {
      storedBody = truncateUtf8Bytes(storedBody, this.maxArtifactTotalBytes);
      wasTruncated = true;
    }
    const totalLines = countLines(storedBody);

    return this._inTransaction(() => {
      const existingOwner = this.db.prepare('SELECT conversation_id FROM artifacts WHERE id = ?').get(id);
      if (existingOwner && existingOwner.conversation_id !== convId) {
        throw Object.assign(new Error(`Artifact "${id}" belongs to another conversation.`), { code: 'policy_denied' });
      }
      this.db
        .prepare(
          `INSERT INTO artifacts (
            id, conversation_id, file_name, body, total_lines, source_chars, truncated_at_store_cap, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            body = excluded.body,
            total_lines = excluded.total_lines,
            source_chars = excluded.source_chars,
            truncated_at_store_cap = excluded.truncated_at_store_cap,
            updated_at = excluded.updated_at`,
        )
        .run(id, convId, fileName, storedBody, totalLines, actualSourceChars, wasTruncated ? 1 : 0, now, now);

      // Evict oldest per-conversation artifacts over cap.
      const convRows = this.db
        .prepare('SELECT id FROM artifacts WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC')
        .all(convId);
      if (convRows.length > this.maxArtifactsPerConversation) {
        const del = this.db.prepare('DELETE FROM artifacts WHERE id = ?');
        for (const r of convRows.slice(this.maxArtifactsPerConversation)) del.run(r.id);
      }

      // Evict globally oldest artifacts if total byte cap is exceeded (never delete the just-stored artifact).
      const totalRow = this.db
        .prepare('SELECT COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) AS total_bytes FROM artifacts')
        .get();
      let totalBytes = Number(totalRow.total_bytes ?? 0);
      if (totalBytes > this.maxArtifactTotalBytes) {
        const oldest = this.db
          .prepare('SELECT id, LENGTH(CAST(body AS BLOB)) AS sz FROM artifacts ORDER BY created_at ASC, rowid ASC')
          .all();
        const del = this.db.prepare('DELETE FROM artifacts WHERE id = ?');
        for (const row of oldest) {
          if (totalBytes <= this.maxArtifactTotalBytes) break;
          if (row.id === id) continue;
          del.run(row.id);
          totalBytes -= Number(row.sz ?? 0);
        }
      }

      return {
        id,
        conversationId: convId,
        fileName,
        totalLines,
        sourceChars: actualSourceChars,
        truncatedAtStoreCap: wasTruncated,
        createdAt: now,
        updatedAt: now,
      };
    }, true);
  }

  getArtifactRange(id, startLine = 1, endLine) {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id);
    if (!row) return null;
    const allLines = row.body === '' ? [] : row.body.split(/\r?\n/);
    const totalLines = allLines.length;
    const start = Math.max(1, Number.isFinite(Number(startLine)) ? Math.floor(Number(startLine)) : 1);
    const rawEnd = endLine === undefined || endLine === null ? totalLines : Math.floor(Number(endLine));
    const end = Math.min(totalLines, Number.isFinite(rawEnd) ? Math.max(start - 1, rawEnd) : totalLines);
    const lines = totalLines === 0 || start > totalLines ? [] : allLines.slice(start - 1, end);
    return {
      id: row.id,
      conversationId: row.conversation_id,
      fileName: row.file_name,
      startLine: start,
      endLine: end,
      totalLines,
      sourceChars: row.source_chars,
      truncatedAtStoreCap: Boolean(row.truncated_at_store_cap),
      lines,
      text: lines.join('\n'),
    };
  }

  listArtifacts(conversationId) {
    const convId = assertValidConvId(conversationId);
    return this.db
      .prepare(
        `SELECT id, conversation_id, file_name, total_lines, source_chars, truncated_at_store_cap, created_at, updated_at
         FROM artifacts WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(convId)
      .map(row => ({
        id: row.id,
        conversationId: row.conversation_id,
        fileName: row.file_name,
        totalLines: row.total_lines,
        sourceChars: row.source_chars,
        truncatedAtStoreCap: Boolean(row.truncated_at_store_cap),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
  }

  clearArtifacts(conversationId) {
    const convId = assertValidConvId(conversationId);
    this.db.prepare('DELETE FROM artifacts WHERE conversation_id = ?').run(convId);
  }

  // ── Policies ───────────────────────────────────────────────────────────

  getPolicy(scopeKey) {
    if (typeof scopeKey !== 'string' || !scopeKey.trim()) throw new Error('scopeKey must be a non-empty string');
    const row = this.db.prepare('SELECT * FROM policies WHERE scope_key = ?').get(scopeKey);
    return mapPolicyRow(row);
  }

  setPolicy(scopeKey, patch = {}, now = Date.now()) {
    if (typeof scopeKey !== 'string' || !scopeKey.trim()) throw new Error('scopeKey must be a non-empty string');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('policy patch must be a plain object');
    }
    const existing = this.getPolicy(scopeKey);
    const enabledTools =
      'enabledTools' in patch
        ? patch.enabledTools === null
          ? null
          : Array.isArray(patch.enabledTools)
            ? patch.enabledTools.map(String)
            : (() => {
                throw new Error('enabledTools must be an array of strings or null');
              })()
        : (existing?.enabledTools ?? null);
    const sandboxMode =
      'sandboxMode' in patch
        ? patch.sandboxMode === null
          ? null
          : typeof patch.sandboxMode === 'string' && VALID_SANDBOX_MODES.has(patch.sandboxMode)
            ? patch.sandboxMode
            : (() => {
                throw new Error(
                  `Invalid sandboxMode "${String(patch.sandboxMode)}". Expected one of: strict, readonly, unsandboxed, or null.`,
                );
              })()
        : (existing?.sandboxMode ?? null);
    const allowNetHosts =
      'allowNetHosts' in patch
        ? patch.allowNetHosts === null
          ? null
          : Array.isArray(patch.allowNetHosts)
            ? patch.allowNetHosts.map(String)
            : (() => {
                throw new Error('allowNetHosts must be an array of strings or null');
              })()
        : (existing?.allowNetHosts ?? null);

    this.db
      .prepare(
        `INSERT INTO policies (scope_key, enabled_tools_json, sandbox_mode, allow_net_hosts_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           enabled_tools_json = excluded.enabled_tools_json,
           sandbox_mode = excluded.sandbox_mode,
           allow_net_hosts_json = excluded.allow_net_hosts_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        scopeKey,
        enabledTools === null ? null : JSON.stringify(enabledTools),
        sandboxMode,
        allowNetHosts === null ? null : JSON.stringify(allowNetHosts),
        now,
      );
    return this.getPolicy(scopeKey);
  }

  // ── Checkpoints ────────────────────────────────────────────────────────

  /** @param {{ id?: string; conversationId: string; runId?: string | null; files?: Array<{ path: string; existed: boolean; contentBase64?: string; mode?: number }>; now?: number }} input */
  putCheckpoint({ id = randomUUID(), conversationId, runId = null, files = [], now = Date.now() }) {
    const convId = assertValidConvId(conversationId);
    if (!Array.isArray(files)) throw new Error('files must be an array');
    const maxPerConv = 20;
    this._inTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO checkpoints (id, conversation_id, run_id, files_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, convId, runId, JSON.stringify(files), now);
      const stale = this.db
        .prepare(
          `SELECT id FROM checkpoints WHERE conversation_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?`,
        )
        .all(convId, maxPerConv);
      if (stale.length > 0) {
        const del = this.db.prepare('DELETE FROM checkpoints WHERE id = ?');
        for (const row of stale) del.run(row.id);
      }
    }, true);
    return {
      id,
      conversationId: convId,
      runId,
      fileCount: files.length,
      paths: files.map(f => f.path),
      createdAt: now,
    };
  }

  getCheckpoint(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const row = this.db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id);
    if (!row) return null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      runId: row.run_id ?? null,
      files: parseJsonArray(row.files_json, []),
      createdAt: row.created_at,
    };
  }

  listCheckpoints(conversationId) {
    const convId = assertValidConvId(conversationId);
    const rows = this.db
      .prepare(
        `SELECT id, conversation_id, run_id, files_json, created_at
         FROM checkpoints WHERE conversation_id = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(convId);
    return rows.map(row => {
      const files = parseJsonArray(row.files_json, []);
      return {
        id: row.id,
        conversationId: row.conversation_id,
        runId: row.run_id ?? null,
        fileCount: files.length,
        paths: files.map(f => f.path),
        createdAt: row.created_at,
      };
    });
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this.db.close();
  }
}

export function openDaemonStore(options = {}) {
  return new DaemonStore(options.dbPath ?? ':memory:', options);
}
