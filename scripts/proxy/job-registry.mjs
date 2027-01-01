// Generated from packages/core-protocol/src/job-registry.ts via pnpm sync:schemas — do not edit directly.


// packages/core-protocol/src/job-registry.ts
import { createHash, randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

// packages/core-protocol/src/job-output.ts
function formatJobStart(id, state, cursor) {
  return `Started background job ${id} (state: ${state}, cursor: ${cursor}). Use dreamwalk.job to read output or cancel.`;
}
function formatJobOutput(job) {
  const state = job.canceled === false && job.state === "running" ? "cancellation pending" : job.state;
  const prefix = `[job ${job.job_id} \xB7 ${state}`;
  const exit = job.exitCode != null ? ` \xB7 exit ${job.exitCode}` : job.signal ? ` \xB7 ${job.signal}` : "";
  const reason = job.errorClass && job.errorClass !== "ok" ? ` \xB7 ${job.errorClass}` : "";
  if (job.canceled !== void 0) return `${prefix}${exit}${reason}]`;
  const header = `${prefix}${exit}${reason} \xB7 cursor ${job.nextCursor}${job.hasMore ? " \xB7 more" : ""}${job.truncated ? " \xB7 truncated" : ""}]`;
  let body = "";
  let prevStream;
  for (const r of job.records ?? []) {
    if (!r.text) continue;
    if (r.stream === "stderr" && prevStream !== "stderr") {
      if (body && !body.endsWith("\n")) body += "\n";
      body += "[stderr] ";
    }
    body += r.text;
    prevStream = r.stream;
  }
  return body ? header + "\n" + body : header;
}

// packages/core-protocol/src/job-registry.ts
var DEFAULT_JOB_LIMITS = {
  maxRunningJobs: 4,
  maxRetainedJobs: 16,
  maxBytesPerJob: 1024 * 1024,
  maxPageBytes: 64 * 1024,
  maxWaitMs: 5e3,
  completedTtlMs: 5 * 60 * 1e3,
  maxWaitersPerJob: 8,
  killGraceMs: 2e3
};
var JobRegistryError = class extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "JobRegistryError";
    this.code = code;
  }
};
function deriveOwnerScope(scope) {
  const clientId = typeof scope?.clientId === "string" ? scope.clientId.trim() : "";
  const conv = typeof scope?.conversationScope === "string" ? scope.conversationScope.trim() : "";
  if (!clientId || !conv) {
    throw new JobRegistryError(
      "job_scope_required",
      "Background jobs require trusted client and conversation context."
    );
  }
  return createHash("sha256").update(`${clientId}\0${conv}`).digest("hex");
}
function splitUtf8Safe(text, maxBytes) {
  if (!text) return [];
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
  const parts = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const units = cp > 65535 ? 2 : 1;
    const cpBytes = cp <= 127 ? 1 : cp <= 2047 ? 2 : cp <= 65535 ? 3 : 4;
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
var JobRegistry = class {
  limits;
  now;
  jobs = /* @__PURE__ */ new Map();
  idempotency = /* @__PURE__ */ new Map();
  closed = false;
  constructor(options = {}) {
    const { now, ...overrides } = options;
    this.limits = { ...DEFAULT_JOB_LIMITS, ...overrides };
    this.now = now ?? (() => Date.now());
  }
  pruneExpired() {
    const now = this.now();
    for (const [id, job] of this.jobs) {
      if (job.endedAt !== null && now - job.endedAt >= this.limits.completedTtlMs) {
        this.deleteJob(id, job);
      }
    }
  }
  deleteJob(id, job) {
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
  countRunning() {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (job.state === "running") n++;
    }
    return n;
  }
  evictOldestTerminal() {
    let oldestId = null;
    let oldestEnd = Infinity;
    for (const [id, job2] of this.jobs) {
      if (job2.state !== "running" && job2.endedAt !== null && job2.endedAt < oldestEnd) {
        oldestEnd = job2.endedAt;
        oldestId = id;
      }
    }
    if (!oldestId) return false;
    const job = this.jobs.get(oldestId);
    if (job) this.deleteJob(oldestId, job);
    return true;
  }
  wakeWaiters(job) {
    if (job.waiters.size === 0) return;
    const list = [...job.waiters];
    job.waiters.clear();
    for (const fn of list) fn();
  }
  appendOutput(job, stream, text) {
    if (!text) return;
    if (stream === "stderr") {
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
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (chunkBytes <= remaining) {
        job.records.push({ seq: job.nextSeq++, stream, text: chunk });
        job.recordBytes.push(chunkBytes);
        job.totalBytes += chunkBytes;
        appended = true;
      } else {
        const fitted = splitUtf8Safe(chunk, remaining)[0] ?? "";
        if (fitted) {
          const fittedBytes = Buffer.byteLength(fitted, "utf8");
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
  async start(req) {
    if (this.closed) {
      throw new JobRegistryError("job_registry_closed", "Background job registry is closed.");
    }
    const ownerScope = deriveOwnerScope(req.scope);
    this.pruneExpired();
    const execKey = typeof req.executionKey === "string" && req.executionKey.trim() ? req.executionKey.trim() : "";
    const executionKeyFull = execKey ? `${ownerScope}\0${execKey}` : void 0;
    if (executionKeyFull) {
      const existing = this.idempotency.get(executionKeyFull);
      if (existing) {
        const existingJob = this.jobs.get(existing.jobId);
        if (existingJob) {
          if (existing.argsHash !== req.argsHash) {
            throw new JobRegistryError(
              "job_idempotency_conflict",
              "Execution key was already used with different command arguments."
            );
          }
          await existingJob.ready;
          if (this.closed) {
            throw new JobRegistryError("job_registry_closed", "Background job registry is closed.");
          }
          return { job_id: existingJob.id, state: existingJob.state, cursor: 0, deduplicated: true };
        }
        this.idempotency.delete(executionKeyFull);
      }
    }
    if (this.countRunning() >= this.limits.maxRunningJobs) {
      throw new JobRegistryError(
        "job_limit_reached",
        `Maximum concurrent background jobs (${this.limits.maxRunningJobs}) reached. Read or cancel an active job first.`
      );
    }
    while (this.jobs.size >= this.limits.maxRetainedJobs) {
      if (!this.evictOldestTerminal()) {
        throw new JobRegistryError(
          "job_limit_reached",
          `Maximum retained background jobs (${this.limits.maxRetainedJobs}) reached.`
        );
      }
    }
    let child;
    try {
      child = req.spawn();
    } catch (err) {
      throw new JobRegistryError("job_spawn_failed", err instanceof Error ? err.message : String(err));
    }
    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const id = `job_${randomBytes(16).toString("hex")}`;
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const job = {
      ready,
      id,
      ownerScope,
      child,
      terminate: req.terminate,
      state: "running",
      cancelRequested: false,
      records: [],
      recordBytes: [],
      totalBytes: 0,
      truncated: false,
      nextSeq: 0,
      exitCode: null,
      signal: null,
      stderrTail: "",
      endedAt: null,
      expiryTimer: null,
      killTimer: null,
      waiters: /* @__PURE__ */ new Set(),
      donePromise,
      resolveDone,
      executionKeyFull
    };
    const attachRuntime = () => {
      const expire = (reason) => {
        if (job.state !== "running" || job.cancelRequested || job.errorClass) return;
        job.errorClass = reason;
        job.terminate(child, { force: true });
      };
      const deadline = req.timeoutMs ? setTimeout(() => expire("timeout"), req.timeoutMs) : void 0;
      deadline?.unref?.();
      const idle = req.stallTimeoutMs && (!req.timeoutMs || req.stallTimeoutMs < req.timeoutMs) ? setTimeout(() => expire("stall_timeout"), req.stallTimeoutMs) : void 0;
      idle?.unref?.();
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      child.stdout?.on("data", (chunk) => {
        idle?.refresh();
        this.appendOutput(job, "stdout", stdoutDecoder.write(chunk));
      });
      child.stderr?.on("data", (chunk) => {
        idle?.refresh();
        this.appendOutput(job, "stderr", stderrDecoder.write(chunk));
      });
      const finalize = (exitCode, signal, failed = false) => {
        if (job.state !== "running") return;
        clearTimeout(deadline);
        clearTimeout(idle);
        const tailOut = stdoutDecoder.end();
        const tailErr = stderrDecoder.end();
        if (tailOut) this.appendOutput(job, "stdout", tailOut);
        if (tailErr) this.appendOutput(job, "stderr", tailErr);
        if (job.killTimer) {
          clearTimeout(job.killTimer);
          job.killTimer = null;
        }
        job.exitCode = exitCode;
        job.signal = signal;
        job.state = job.errorClass || failed ? "failed" : job.cancelRequested ? "canceled" : "exited";
        job.endedAt = this.now();
        if (job.state === "exited" && req.classifyExit) {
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
      child.once("error", () => finalize(null, null, true));
      child.once("close", (code, sig) => finalize(code, sig, false));
    };
    const onSpawn = () => {
      child.off("error", onError);
      if (this.closed) {
        child.once("error", () => {
        });
        job.terminate(child, { force: true });
        rejectReady(new JobRegistryError("job_registry_closed", "Background job registry is closed."));
        return;
      }
      attachRuntime();
      resolveReady();
    };
    const onError = (err) => {
      child.off("spawn", onSpawn);
      rejectReady(new JobRegistryError("job_spawn_failed", err.message));
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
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
      throw new JobRegistryError("job_registry_closed", "Background job registry is closed.");
    }
    return { job_id: id, state: "running", cursor: 0, deduplicated: false };
  }
  getOwnedJob(scope, jobId) {
    const ownerScope = deriveOwnerScope(scope);
    this.pruneExpired();
    const job = this.jobs.get(jobId);
    if (!job || job.ownerScope !== ownerScope) {
      throw new JobRegistryError("job_not_found", "Background job not found.");
    }
    return job;
  }
  async read(scope, jobId, cursor = 0, waitMs = 0) {
    const job = this.getOwnedJob(scope, jobId);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > job.nextSeq) {
      throw new JobRegistryError("job_invalid_cursor", "Cursor is outside the available job output.");
    }
    const safeWait = Math.min(this.limits.maxWaitMs, Math.max(0, Math.trunc(waitMs)));
    if (cursor >= job.nextSeq && job.state === "running" && safeWait > 0 && !this.closed) {
      if (job.waiters.size >= this.limits.maxWaitersPerJob) {
        throw new JobRegistryError(
          "job_too_many_waiters",
          `Too many concurrent readers waiting on job (limit ${this.limits.maxWaitersPerJob}).`
        );
      }
      await new Promise((resolve) => {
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
    const records = [];
    let pageBytes = 0;
    for (let i = cursor; i < job.records.length; i++) {
      const rec = job.records[i];
      const b = job.recordBytes[i];
      if (records.length > 0 && pageBytes + b > this.limits.maxPageBytes) break;
      records.push({ seq: rec.seq, stream: rec.stream, text: rec.text });
      pageBytes += b;
    }
    const nextCursor = records.length > 0 ? records[records.length - 1].seq + 1 : cursor;
    const hasMore = nextCursor < job.nextSeq;
    const result = {
      job_id: job.id,
      state: job.state,
      records,
      cursor,
      nextCursor,
      hasMore,
      truncated: job.truncated
    };
    if (job.state !== "running") {
      result.exitCode = job.exitCode;
      result.signal = job.signal;
      if (job.errorClass) result.errorClass = job.errorClass;
      if (job.hint) result.hint = job.hint;
    }
    return result;
  }
  async cancel(scope, jobId) {
    const job = this.getOwnedJob(scope, jobId);
    if (job.state !== "running") {
      return {
        job_id: job.id,
        state: job.state,
        canceled: job.state === "canceled",
        exitCode: job.exitCode,
        signal: job.signal
      };
    }
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.terminate(job.child, { force: false });
      job.killTimer = setTimeout(() => {
        if (job.state === "running") job.terminate(job.child, { force: true });
      }, this.limits.killGraceMs);
      job.killTimer.unref?.();
    }
    await Promise.race([
      job.donePromise,
      new Promise((resolve) => {
        const t = setTimeout(resolve, this.limits.killGraceMs + 500);
        t.unref?.();
      })
    ]);
    return {
      job_id: job.id,
      state: job.state,
      canceled: job.cancelRequested && job.endedAt !== null && !job.errorClass,
      exitCode: job.exitCode,
      signal: job.signal
    };
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    const pending = [];
    for (const job of this.jobs.values()) {
      if (job.expiryTimer) {
        clearTimeout(job.expiryTimer);
        job.expiryTimer = null;
      }
      this.wakeWaiters(job);
      if (job.state === "running") {
        job.cancelRequested = true;
        job.terminate(job.child, { force: false });
        const forceTimer = setTimeout(
          () => {
            if (job.state === "running") job.terminate(job.child, { force: true });
          },
          Math.min(this.limits.killGraceMs, 1e3)
        );
        forceTimer.unref?.();
        pending.push(
          Promise.race([
            job.donePromise,
            new Promise((resolve) => {
              const t = setTimeout(resolve, Math.min(this.limits.killGraceMs, 1e3) + 300);
              t.unref?.();
            })
          ]).finally(() => clearTimeout(forceTimer))
        );
      }
    }
    await Promise.all(pending);
    this.jobs.clear();
    this.idempotency.clear();
  }
};
function createJobRegistry(options) {
  return new JobRegistry(options);
}
export {
  DEFAULT_JOB_LIMITS,
  JobRegistry,
  JobRegistryError,
  createJobRegistry,
  formatJobOutput,
  formatJobStart
};
