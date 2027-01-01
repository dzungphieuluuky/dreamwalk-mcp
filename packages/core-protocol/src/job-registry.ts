import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

export { formatJobOutput, formatJobStart } from './job-output';

export type JobState = 'running' | 'exited' | 'canceled' | 'failed';
export type JobStream = 'stdout' | 'stderr';

export interface JobOutputRecord {
  seq: number;
  stream: JobStream;
  text: string;
}

export interface JobScopeContext {
  clientId?: string;
  conversationScope?: string;
}

export interface JobExitClassification {
  errorClass?: string;
  hint?: string;
}

export interface JobStartRequest {
  scope: JobScopeContext;
  executionKey?: string;
  argsHash: string;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  spawn: () => ChildProcess;
  terminate: (child: ChildProcess, opts?: { force?: boolean }) => void;
  classifyExit?: (
    exitCode: number | null,
    signal: string | null,
    stderrTail: string,
  ) => JobExitClassification | undefined;
}

export interface JobStartResult {
  job_id: string;
  state: JobState;
  cursor: number;
  deduplicated: boolean;
}

export interface JobReadResult {
  job_id: string;
  state: JobState;
  records: JobOutputRecord[];
  cursor: number;
  nextCursor: number;
  hasMore: boolean;
  truncated: boolean;
  exitCode?: number | null;
  signal?: string | null;
  errorClass?: string;
  hint?: string;
}

export interface JobCancelResult {
  job_id: string;
  state: JobState;
  canceled: boolean;
  exitCode: number | null;
  signal: string | null;
}

export interface JobRegistryLimits {
  maxRunningJobs: number;
  maxRetainedJobs: number;
  maxBytesPerJob: number;
  maxPageBytes: number;
  maxWaitMs: number;
  completedTtlMs: number;
  maxWaitersPerJob: number;
  killGraceMs: number;
}

export const DEFAULT_JOB_LIMITS: Readonly<JobRegistryLimits> = {
  maxRunningJobs: 4,
  maxRetainedJobs: 16,
  maxBytesPerJob: 1024 * 1024,
  maxPageBytes: 64 * 1024,
  maxWaitMs: 5000,
  completedTtlMs: 5 * 60 * 1000,
  maxWaitersPerJob: 8,
  killGraceMs: 2000,
};

export type JobErrorCode =
  | 'job_scope_required'
  | 'job_not_found'
  | 'job_limit_reached'
  | 'job_idempotency_conflict'
  | 'job_too_many_waiters'
  | 'job_invalid_cursor'
  | 'job_spawn_failed'
  | 'job_registry_closed';

export class JobRegistryError extends Error {
  readonly code: JobErrorCode;
  constructor(code: JobErrorCode, message: string) {
    super(message);
    this.name = 'JobRegistryError';
    this.code = code;
  }
}

interface ManagedJob {
  ready: Promise<void>;
  id: string;
  ownerScope: string;
  child: ChildProcess;
  terminate: (child: ChildProcess, opts?: { force?: boolean }) => void;
  state: JobState;
  cancelRequested: boolean;
  records: JobOutputRecord[];
  recordBytes: number[];
  totalBytes: number;
  truncated: boolean;
  nextSeq: number;
  exitCode: number | null;
  signal: string | null;
  errorClass?: string;
  hint?: string;
  stderrTail: string;
  endedAt: number | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  waiters: Set<() => void>;
  donePromise: Promise<void>;
  resolveDone: () => void;
  executionKeyFull?: string;
}

interface IdempotencyEntry {
  jobId: string;
  argsHash: string;
}

function deriveOwnerScope(scope: JobScopeContext | undefined): string {
  const clientId = typeof scope?.clientId === 'string' ? scope.clientId.trim() : '';
  const conv = typeof scope?.conversationScope === 'string' ? scope.conversationScope.trim() : '';
  if (!clientId || !conv) {
    throw new JobRegistryError(
      'job_scope_required',
      'Background jobs require trusted client and conversation context.',
    );
  }
  return createHash('sha256').update(`${clientId}\0${conv}`).digest('hex');
}

function splitUtf8Safe(text: string, maxBytes: number): string[] {
  if (!text) return [];
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const parts: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    const units = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > maxBytes && i > start) {
      parts.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += cpBytes;
    i += units;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

export class JobRegistry {
  private readonly limits: JobRegistryLimits;
  private readonly now: () => number;
  private readonly jobs = new Map<string, ManagedJob>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  private closed = false;

  constructor(options: Partial<JobRegistryLimits> & { now?: () => number } = {}) {
    const { now, ...overrides } = options;
    this.limits = { ...DEFAULT_JOB_LIMITS, ...overrides };
    this.now = now ?? (() => Date.now());
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [id, job] of this.jobs) {
      if (job.endedAt !== null && now - job.endedAt >= this.limits.completedTtlMs) {
        this.deleteJob(id, job);
      }
    }
  }

  private deleteJob(id: string, job: ManagedJob): void {
    if (job.expiryTimer) {
      clearTimeout(job.expiryTimer);
      job.expiryTimer = null;
    }
    if (job.killTimer) {
      clearTimeout(job.killTimer);
      job.killTimer = null;
    }
    this.jobs.delete(id);
    if (job.executionKeyFull && this.idempotency.get(job.executionKeyFull)?.jobId === id) {
      this.idempotency.delete(job.executionKeyFull);
    }
  }

  private countRunning(): number {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (job.state === 'running') n++;
    }
    return n;
  }

  private evictOldestTerminal(): boolean {
    let oldestId: string | null = null;
    let oldestEnd = Infinity;
    for (const [id, job] of this.jobs) {
      if (job.state !== 'running' && job.endedAt !== null && job.endedAt < oldestEnd) {
        oldestEnd = job.endedAt;
        oldestId = id;
      }
    }
    if (!oldestId) return false;
    const job = this.jobs.get(oldestId);
    if (job) this.deleteJob(oldestId, job);
    return true;
  }

  private wakeWaiters(job: ManagedJob): void {
    if (job.waiters.size === 0) return;
    const list = [...job.waiters];
    job.waiters.clear();
    for (const fn of list) fn();
  }

  private appendOutput(job: ManagedJob, stream: JobStream, text: string): void {
    if (!text) return;
    if (stream === 'stderr') {
      job.stderrTail = (job.stderrTail + text).slice(-2048);
    }
    if (job.truncated) return;
    const chunks = splitUtf8Safe(text, this.limits.maxPageBytes);
    let appended = false;
    for (const chunk of chunks) {
      const remaining = this.limits.maxBytesPerJob - job.totalBytes;
      if (remaining <= 0) {
        job.truncated = true;
        break;
      }
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (chunkBytes <= remaining) {
        job.records.push({ seq: job.nextSeq++, stream, text: chunk });
        job.recordBytes.push(chunkBytes);
        job.totalBytes += chunkBytes;
        appended = true;
      } else {
        const fitted = splitUtf8Safe(chunk, remaining)[0] ?? '';
        if (fitted) {
          const fittedBytes = Buffer.byteLength(fitted, 'utf8');
          job.records.push({ seq: job.nextSeq++, stream, text: fitted });
          job.recordBytes.push(fittedBytes);
          job.totalBytes += fittedBytes;
          appended = true;
        }
        job.truncated = true;
        break;
      }
    }
    if (appended || job.truncated) this.wakeWaiters(job);
  }

  async start(req: JobStartRequest): Promise<JobStartResult> {
    if (this.closed) {
      throw new JobRegistryError('job_registry_closed', 'Background job registry is closed.');
    }
    const ownerScope = deriveOwnerScope(req.scope);
    this.pruneExpired();

    const execKey = typeof req.executionKey === 'string' && req.executionKey.trim() ? req.executionKey.trim() : '';
    const executionKeyFull = execKey ? `${ownerScope}\0${execKey}` : undefined;
    if (executionKeyFull) {
      const existing = this.idempotency.get(executionKeyFull);
      if (existing) {
        const existingJob = this.jobs.get(existing.jobId);
        if (existingJob) {
          if (existing.argsHash !== req.argsHash) {
            throw new JobRegistryError(
              'job_idempotency_conflict',
              'Execution key was already used with different command arguments.',
            );
          }
          await existingJob.ready;
          if (this.closed) {
            throw new JobRegistryError('job_registry_closed', 'Background job registry is closed.');
          }
          return { job_id: existingJob.id, state: existingJob.state, cursor: 0, deduplicated: true };
        }
        this.idempotency.delete(executionKeyFull);
      }
    }

    if (this.countRunning() >= this.limits.maxRunningJobs) {
      throw new JobRegistryError(
        'job_limit_reached',
        `Maximum concurrent background jobs (${this.limits.maxRunningJobs}) reached. Read or cancel an active job first.`,
      );
    }

    while (this.jobs.size >= this.limits.maxRetainedJobs) {
      if (!this.evictOldestTerminal()) {
        throw new JobRegistryError(
          'job_limit_reached',
          `Maximum retained background jobs (${this.limits.maxRetainedJobs}) reached.`,
        );
      }
    }

    let child: ChildProcess;
    try {
      child = req.spawn();
    } catch (err) {
      throw new JobRegistryError('job_spawn_failed', err instanceof Error ? err.message : String(err));
    }

    let resolveReady!: () => void;
    let rejectReady!: (err: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const id = `job_${randomBytes(16).toString('hex')}`;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>(resolve => {
      resolveDone = resolve;
    });

    const job: ManagedJob = {
      ready,
      id,
      ownerScope,
      child,
      terminate: req.terminate,
      state: 'running',
      cancelRequested: false,
      records: [],
      recordBytes: [],
      totalBytes: 0,
      truncated: false,
      nextSeq: 0,
      exitCode: null,
      signal: null,
      stderrTail: '',
      endedAt: null,
      expiryTimer: null,
      killTimer: null,
      waiters: new Set(),
      donePromise,
      resolveDone,
      executionKeyFull,
    };

    const attachRuntime = () => {
      const expire = (reason: 'timeout' | 'stall_timeout') => {
        if (job.state !== 'running' || job.cancelRequested || job.errorClass) return;
        job.errorClass = reason;
        job.terminate(child, { force: true });
      };
      const deadline = req.timeoutMs ? setTimeout(() => expire('timeout'), req.timeoutMs) : undefined;
      deadline?.unref?.();
      const idle =
        req.stallTimeoutMs && (!req.timeoutMs || req.stallTimeoutMs < req.timeoutMs)
          ? setTimeout(() => expire('stall_timeout'), req.stallTimeoutMs)
          : undefined;
      idle?.unref?.();
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      child.stdout?.on('data', (chunk: Buffer) => {
        idle?.refresh();
        this.appendOutput(job, 'stdout', stdoutDecoder.write(chunk));
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        idle?.refresh();
        this.appendOutput(job, 'stderr', stderrDecoder.write(chunk));
      });

      const finalize = (exitCode: number | null, signal: NodeJS.Signals | null, failed = false) => {
        if (job.state !== 'running') return;
        clearTimeout(deadline);
        clearTimeout(idle);
        const tailOut = stdoutDecoder.end();
        const tailErr = stderrDecoder.end();
        if (tailOut) this.appendOutput(job, 'stdout', tailOut);
        if (tailErr) this.appendOutput(job, 'stderr', tailErr);
        if (job.killTimer) {
          clearTimeout(job.killTimer);
          job.killTimer = null;
        }
        job.exitCode = exitCode;
        job.signal = signal;
        job.state = job.errorClass || failed ? 'failed' : job.cancelRequested ? 'canceled' : 'exited';
        job.endedAt = this.now();
        if (job.state === 'exited' && req.classifyExit) {
          const cls = req.classifyExit(exitCode, signal, job.stderrTail);
          if (cls) {
            job.errorClass = cls.errorClass;
            job.hint = cls.hint;
          }
        }
        job.expiryTimer = setTimeout(() => {
          this.deleteJob(job.id, job);
        }, this.limits.completedTtlMs);
        job.expiryTimer.unref?.();
        this.wakeWaiters(job);
        job.resolveDone();
      };

      child.once('error', () => finalize(null, null, true));
      child.once('close', (code, sig) => finalize(code, sig, false));
    };

    const onSpawn = () => {
      child.off('error', onError);
      if (this.closed) {
        child.once('error', () => {});
        job.terminate(child, { force: true });
        rejectReady(new JobRegistryError('job_registry_closed', 'Background job registry is closed.'));
        return;
      }
      attachRuntime();
      resolveReady();
    };
    const onError = (err: Error) => {
      child.off('spawn', onSpawn);
      rejectReady(new JobRegistryError('job_spawn_failed', err.message));
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);

    // Reserve the slot and replay key before yielding to another start.
    this.jobs.set(id, job);
    if (executionKeyFull) this.idempotency.set(executionKeyFull, { jobId: id, argsHash: req.argsHash });
    try {
      await ready;
    } catch (error) {
      this.deleteJob(id, job);
      job.resolveDone();
      throw error;
    }

    if (this.closed) {
      job.terminate(child, { force: true });
      this.deleteJob(id, job);
      job.resolveDone();
      throw new JobRegistryError('job_registry_closed', 'Background job registry is closed.');
    }
    return { job_id: id, state: 'running', cursor: 0, deduplicated: false };
  }

  private getOwnedJob(scope: JobScopeContext | undefined, jobId: string): ManagedJob {
    const ownerScope = deriveOwnerScope(scope);
    this.pruneExpired();
    const job = this.jobs.get(jobId);
    if (!job || job.ownerScope !== ownerScope) {
      throw new JobRegistryError('job_not_found', 'Background job not found.');
    }
    return job;
  }

  async read(scope: JobScopeContext, jobId: string, cursor = 0, waitMs = 0): Promise<JobReadResult> {
    const job = this.getOwnedJob(scope, jobId);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > job.nextSeq) {
      throw new JobRegistryError('job_invalid_cursor', 'Cursor is outside the available job output.');
    }
    const safeWait = Math.min(this.limits.maxWaitMs, Math.max(0, Math.trunc(waitMs)));

    if (cursor >= job.nextSeq && job.state === 'running' && safeWait > 0 && !this.closed) {
      if (job.waiters.size >= this.limits.maxWaitersPerJob) {
        throw new JobRegistryError(
          'job_too_many_waiters',
          `Too many concurrent readers waiting on job (limit ${this.limits.maxWaitersPerJob}).`,
        );
      }
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          job.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, safeWait);
        timer.unref?.();
        job.waiters.add(wake);
      });
    }

    const records: JobOutputRecord[] = [];
    let pageBytes = 0;
    for (let i = cursor; i < job.records.length; i++) {
      const rec = job.records[i]!;
      const b = job.recordBytes[i]!;
      if (records.length > 0 && pageBytes + b > this.limits.maxPageBytes) break;
      records.push({ seq: rec.seq, stream: rec.stream, text: rec.text });
      pageBytes += b;
    }

    const nextCursor = records.length > 0 ? records[records.length - 1]!.seq + 1 : cursor;
    const hasMore = nextCursor < job.nextSeq;
    const result: JobReadResult = {
      job_id: job.id,
      state: job.state,
      records,
      cursor,
      nextCursor,
      hasMore,
      truncated: job.truncated,
    };
    if (job.state !== 'running') {
      result.exitCode = job.exitCode;
      result.signal = job.signal;
      if (job.errorClass) result.errorClass = job.errorClass;
      if (job.hint) result.hint = job.hint;
    }
    return result;
  }

  async cancel(scope: JobScopeContext, jobId: string): Promise<JobCancelResult> {
    const job = this.getOwnedJob(scope, jobId);
    if (job.state !== 'running') {
      return {
        job_id: job.id,
        state: job.state,
        canceled: job.state === 'canceled',
        exitCode: job.exitCode,
        signal: job.signal,
      };
    }
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.terminate(job.child, { force: false });
      job.killTimer = setTimeout(() => {
        if (job.state === 'running') job.terminate(job.child, { force: true });
      }, this.limits.killGraceMs);
      job.killTimer.unref?.();
    }
    await Promise.race([
      job.donePromise,
      new Promise<void>(resolve => {
        const t = setTimeout(resolve, this.limits.killGraceMs + 500);
        t.unref?.();
      }),
    ]);
    return {
      job_id: job.id,
      state: job.state,
      canceled: job.cancelRequested && job.endedAt !== null && !job.errorClass,
      exitCode: job.exitCode,
      signal: job.signal,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending: Promise<void>[] = [];
    for (const job of this.jobs.values()) {
      if (job.expiryTimer) {
        clearTimeout(job.expiryTimer);
        job.expiryTimer = null;
      }
      this.wakeWaiters(job);
      if (job.state === 'running') {
        job.cancelRequested = true;
        job.terminate(job.child, { force: false });
        const forceTimer = setTimeout(
          () => {
            if (job.state === 'running') job.terminate(job.child, { force: true });
          },
          Math.min(this.limits.killGraceMs, 1000),
        );
        forceTimer.unref?.();
        pending.push(
          Promise.race([
            job.donePromise,
            new Promise<void>(resolve => {
              const t = setTimeout(resolve, Math.min(this.limits.killGraceMs, 1000) + 300);
              t.unref?.();
            }),
          ]).finally(() => clearTimeout(forceTimer)),
        );
      }
    }
    await Promise.all(pending);
    this.jobs.clear();
    this.idempotency.clear();
  }
}

export function createJobRegistry(options?: Partial<JobRegistryLimits> & { now?: () => number }): JobRegistry {
  return new JobRegistry(options);
}
