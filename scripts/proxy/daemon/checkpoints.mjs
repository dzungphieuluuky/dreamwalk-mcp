import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export const MAX_CHECKPOINT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_CHECKPOINTS_PER_CONVERSATION = 20;

const isInsideRoot = (candidate, root) => {
  if (candidate === root) return false;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.startsWith(prefix);
};

function pruneEmptyParentDirs(filePath, mountedRoots) {
  let dir = dirname(filePath);
  while (mountedRoots.some(root => isInsideRoot(dir, root))) {
    try {
      if (readdirSync(dir).length > 0) break;
      rmdirSync(dir);
      dir = dirname(dir);
    } catch {
      break;
    }
  }
}

/**
 * Tracks pre-edit snapshots for files touched via mcp.fs.edit during a single Code Mode run.
 */
export function createCheckpointRecorder({ conversationId, store }) {
  /** @type {Map<string, { path: string; existed: boolean; contentBase64?: string; mode?: number }>} */
  const captured = new Map();
  const rawToCanonical = new Map();

  function captureBeforeEdit(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
    const safePath = store.assertPathInMountedRoots(conversationId, rawPath);
    rawToCanonical.set(rawPath, safePath);
    if (captured.has(safePath)) return captured.get(safePath);

    let existed = false;
    try {
      const lst = lstatSync(safePath);
      if (!lst.isFile() && !lst.isSymbolicLink()) return null;
      existed = true;
      const st = statSync(safePath);
      if (st.size > MAX_CHECKPOINT_FILE_BYTES) {
        return null;
      }
      const entry = {
        path: safePath,
        existed: true,
        contentBase64: readFileSync(safePath).toString('base64'),
        mode: st.mode & 0o777,
      };
      captured.set(safePath, entry);
      return entry;
    } catch (err) {
      if (err?.code === 'ENOENT' && !existed) {
        const entry = { path: safePath, existed: false };
        captured.set(safePath, entry);
        return entry;
      }
      throw err;
    }
  }

  function commit(runId, editedPaths = null) {
    if (captured.size === 0) return null;
    let files;
    if (editedPaths && editedPaths.size > 0) {
      const allowed = new Set();
      for (const p of editedPaths) {
        allowed.add(rawToCanonical.get(p) ?? resolve(p));
      }
      files = [...captured.values()].filter(entry => allowed.has(entry.path));
    } else {
      files = [...captured.values()];
    }
    if (files.length === 0) return null;
    const saved = store.putCheckpoint({
      id: randomUUID(),
      conversationId,
      runId,
      files,
    });
    return saved;
  }

  return {
    captureBeforeEdit,
    commit,
  };
}

export function diffCheckpoint(store, checkpointId) {
  const cp = store.getCheckpoint(checkpointId);
  if (!cp) return null;
  const files = cp.files.map(entry => {
    const originalBuf =
      entry.existed && typeof entry.contentBase64 === 'string'
        ? Buffer.from(entry.contentBase64, 'base64')
        : null;
    const originalBytes = originalBuf ? originalBuf.length : 0;
    let currentBytes = null;
    let unchanged = false;
    if (existsSync(entry.path)) {
      try {
        const st = statSync(entry.path);
        currentBytes = st.size;
        if (originalBuf && currentBytes === originalBytes && currentBytes <= MAX_CHECKPOINT_FILE_BYTES) {
          unchanged = readFileSync(entry.path).equals(originalBuf);
        }
      } catch {
        currentBytes = null;
      }
    }
    const kind = !entry.existed
      ? currentBytes === null
        ? 'deleted'
        : 'created'
      : currentBytes === null
        ? 'deleted'
        : unchanged
          ? 'unchanged'
          : 'modified';
    return {
      path: entry.path,
      kind,
      originalBytes,
      currentBytes,
    };
  });
  return {
    id: cp.id,
    conversationId: cp.conversationId,
    runId: cp.runId,
    createdAt: cp.createdAt,
    files,
  };
}

export function rollbackCheckpoint(store, checkpointId) {
  const cp = store.getCheckpoint(checkpointId);
  if (!cp) {
    const err = new Error(`Checkpoint not found: ${checkpointId}`);
    err.code = 'not_found';
    throw err;
  }

  const session = store.getSession(cp.conversationId);
  const mountedRoots = session?.mountedRoots ?? [];

  // Pass 1: validate EVERY target path against mounted roots BEFORE mutating disk.
  const targets = [];
  for (const entry of cp.files) {
    const safePath = store.assertPathInMountedRoots(cp.conversationId, entry.path);
    targets.push({ entry, safePath });
  }

  // Pass 2: restore original files atomically and remove newly created files.
  const restored = [];
  const removed = [];
  for (const { entry, safePath } of targets) {
    if (!entry.existed) {
      if (existsSync(safePath)) {
        unlinkSync(safePath);
        pruneEmptyParentDirs(safePath, mountedRoots);
      }
      removed.push(safePath);
      continue;
    }
    mkdirSync(dirname(safePath), { recursive: true });
    const data = Buffer.from(entry.contentBase64 ?? '', 'base64');
    const tmpPath = join(dirname(safePath), `.dw-rb-${randomUUID()}.tmp`);
    try {
      writeFileSync(tmpPath, data, entry.mode !== undefined ? { mode: entry.mode } : undefined);
      renameSync(tmpPath, safePath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup if temp file was never created.
      }
      throw err;
    }
    restored.push(safePath);
  }

  return {
    ok: true,
    id: cp.id,
    conversationId: cp.conversationId,
    restored,
    removed,
  };
}
