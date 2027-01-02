import { errMsg } from '../tool-utils.mjs';
import { diffCheckpoint, rollbackCheckpoint } from './checkpoints.mjs';
import { probeSandbox } from './sandbox.mjs';
import { SCHEMA_VERSION } from './store.mjs';

export class DaemonApiError extends Error {
  constructor(status, rpcCode, message) {
    super(message);
    this.name = 'DaemonApiError';
    this.status = status;
    this.rpcCode = rpcCode;
  }
}

const emptySession = conversationId => ({
  conversationId,
  mountedRoots: [],
  tainted: false,
  taintReason: null,
  createdAt: null,
  updatedAt: null,
});

const emptyPolicy = scopeKey => ({
  scopeKey,
  enabledTools: null,
  sandboxMode: null,
  allowNetHosts: null,
  updatedAt: null,
});

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new DaemonApiError(400, -32602, 'Invalid URL path encoding');
  }
}

function asBadRequest(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DaemonApiError) throw err;
    throw new DaemonApiError(400, -32602, errMsg(err));
  }
}

export function handleDaemonOp(
  store,
  params = {},
  {
    version = '0.0.0',
    eventHub = null,
    runCodeMode = null,
    defaultMountedRoots = [],
    defaultSandboxMode = undefined,
  } = {},
) {
  if (!store) throw new DaemonApiError(503, -32603, 'Daemon store is unavailable');
  const defaults = Array.isArray(defaultMountedRoots) ? defaultMountedRoots : [];
  const op = typeof params?.op === 'string' ? params.op : '';
  switch (op) {
    case 'health':
      return {
        ok: true,
        version,
        schemaVersion: SCHEMA_VERSION,
        dbPath: store.dbPath,
        recoveryStats: store.recoveryStats,
        sandbox: probeSandbox(),
        bridgeConnected: Boolean(eventHub?.hasBridgeClient?.()),
        defaultMountedRoots: defaults,
        defaultSandboxMode: defaultSandboxMode ?? null,
      };
    case 'sandbox.probe':
      return probeSandbox();
    case 'session.get':
      return asBadRequest(() => {
        const session = store.getSession(params.conversationId) ?? emptySession(params.conversationId);
        const effectiveRoots = session.mountedRoots.length > 0 ? session.mountedRoots : [...defaults];
        return { ...session, defaultMountedRoots: defaults, effectiveRoots };
      });
    case 'session.setRoots':
      return asBadRequest(() => store.setMountedRoots(params.conversationId, params.roots));
    case 'session.addRoot':
      return asBadRequest(() => store.addMountedRoot(params.conversationId, params.root));
    case 'session.removeRoot':
      return asBadRequest(() => store.removeMountedRoot(params.conversationId, params.root));
    case 'session.markTainted':
      return asBadRequest(() => store.markTainted(params.conversationId, params.reason));
    case 'session.clearTaint':
      return asBadRequest(() => store.clearTaint(params.conversationId));
    case 'policy.get':
      return asBadRequest(() => store.getPolicy(params.scopeKey) ?? emptyPolicy(params.scopeKey));
    case 'policy.set': {
      const patch =
        params.patch && typeof params.patch === 'object' && !Array.isArray(params.patch)
          ? params.patch
          : {
              ...(Object.prototype.hasOwnProperty.call(params, 'enabledTools')
                ? { enabledTools: params.enabledTools }
                : {}),
              ...(Object.prototype.hasOwnProperty.call(params, 'sandboxMode')
                ? { sandboxMode: params.sandboxMode }
                : {}),
              ...(Object.prototype.hasOwnProperty.call(params, 'allowNetHosts')
                ? { allowNetHosts: params.allowNetHosts }
                : {}),
            };
      return asBadRequest(() => store.setPolicy(params.scopeKey, patch));
    }
    case 'ledger.status': {
      if (typeof params.scopeUrl !== 'string' || !params.scopeUrl) {
        throw new DaemonApiError(400, -32602, 'scopeUrl is required');
      }
      return {
        statuses: store.getExecutionStatusBatch({
          scopeUrl: params.scopeUrl,
          calls: Array.isArray(params.calls) ? params.calls : [],
          defaultProviderKey: params.defaultProviderKey,
        }),
      };
    }
    case 'ledger.clear':
      store.clearLedger();
      return { ok: true };
    case 'artifact.put':
      return asBadRequest(() =>
        store.putArtifact({
          id: params.id,
          conversationId: params.conversationId,
          fileName: params.fileName,
          body: params.body,
          sourceChars: params.sourceChars,
          truncatedAtStoreCap: Boolean(params.truncatedAtStoreCap),
        }),
      );
    case 'artifact.getRange': {
      if (typeof params.id !== 'string' || !params.id) {
        throw new DaemonApiError(400, -32602, 'artifact id is required');
      }
      const start = params.startLine ?? params.start;
      const end = params.endLine ?? params.end;
      return store.getArtifactRange(params.id, start, end);
    }
    case 'artifact.list':
      return asBadRequest(() => ({ artifacts: store.listArtifacts(params.conversationId) }));
    case 'artifact.clear':
      asBadRequest(() => store.clearArtifacts(params.conversationId));
      return { ok: true };
    case 'checkpoint.list':
      return asBadRequest(() => ({ checkpoints: store.listCheckpoints(params.conversationId) }));
    case 'checkpoint.diff': {
      if (typeof params.id !== 'string' || !params.id) {
        throw new DaemonApiError(400, -32602, 'checkpoint id is required');
      }
      const diff = diffCheckpoint(store, params.id);
      if (!diff) throw new DaemonApiError(404, -32004, `Checkpoint not found: ${params.id}`);
      return diff;
    }
    case 'checkpoint.rollback': {
      if (typeof params.id !== 'string' || !params.id) {
        throw new DaemonApiError(400, -32602, 'checkpoint id is required');
      }
      try {
        return rollbackCheckpoint(store, params.id);
      } catch (err) {
        if (err?.code === 'not_found') throw new DaemonApiError(404, -32004, errMsg(err));
        if (err?.code === 'root_denied') throw err;
        throw new DaemonApiError(400, -32602, errMsg(err));
      }
    }
    case 'run': {
      if (typeof runCodeMode !== 'function') {
        throw new DaemonApiError(503, -32603, 'Code Mode runner is unavailable');
      }
      if (typeof params.conversationId !== 'string' || !params.conversationId.trim()) {
        throw new DaemonApiError(400, -32602, 'conversationId is required');
      }
      if (typeof params.code !== 'string' || !params.code.trim()) {
        throw new DaemonApiError(400, -32602, 'code must be a non-empty string');
      }
      return runCodeMode({
        conversationId: params.conversationId,
        code: params.code,
        sandboxMode: params.sandboxMode,
        timeoutMs: params.timeoutMs,
        maxOutputBytes: params.maxOutputBytes,
        maxSubcalls: params.maxSubcalls,
        requireApprovalForMutations: Boolean(params.requireApprovalForMutations),
        cwd: params.cwd,
      });
    }
    case 'approval.list':
      return { approvals: eventHub ? eventHub.listApprovals(params.conversationId) : [] };
    case 'approval.resolve': {
      if (!eventHub) throw new DaemonApiError(503, -32603, 'Event hub is unavailable');
      if (typeof params.id !== 'string' || !params.id) {
        throw new DaemonApiError(400, -32602, 'approval id is required');
      }
      const resolved = eventHub.resolveApproval(params.id, {
        approved: Boolean(params.approved),
        reason: params.reason,
      });
      if (!resolved) throw new DaemonApiError(404, -32004, `Approval not found: ${params.id}`);
      return resolved;
    }
    case 'reverse.resolve': {
      if (!eventHub) throw new DaemonApiError(503, -32603, 'Event hub is unavailable');
      if (typeof params.id !== 'string' || !params.id) {
        throw new DaemonApiError(400, -32602, 'reverse call id is required');
      }
      const resolved = eventHub.resolveReverseCall(params.id, {
        result: params.result,
        error: params.error,
      });
      if (!resolved) throw new DaemonApiError(404, -32004, `Reverse call not found: ${params.id}`);
      return resolved;
    }
    default:
      throw new DaemonApiError(404, -32601, `Unknown daemon op: ${op}`);
  }
}

export async function handleDaemonHttpRequest({
  req,
  res,
  url,
  store,
  eventHub = null,
  runCodeMode = null,
  defaultMountedRoots = [],
  defaultSandboxMode = undefined,
  version,
  readJsonBody,
  sendJson,
  sendError,
}) {
  const ctx = { version, eventHub, runCodeMode, defaultMountedRoots, defaultSandboxMode };
  const { pathname, searchParams } = url;
  if (!pathname.startsWith('/v1/')) return false;

  const method = req.method || 'GET';
  const sendApiError = err => {
    if (err instanceof DaemonApiError) {
      sendError(res, err.status, pathname, { error: errMsg(err) });
      return;
    }
    if (err?.code === 'policy_denied' || err?.code === 'root_denied') {
      sendError(res, 403, pathname, { error: errMsg(err), code: err.code });
      return;
    }
    if (err?.code === 'sandbox_unavailable') {
      sendError(res, 503, pathname, { error: errMsg(err), code: 'sandbox_unavailable' });
      return;
    }
    sendError(res, 500, pathname, { error: errMsg(err) });
  };
  const readBody = async () => {
    const hasLength = req.headers['content-length'] !== undefined && Number(req.headers['content-length']) > 0;
    const isChunked = Boolean(req.headers['transfer-encoding']);
    if (!hasLength && !isChunked) return { value: {} };
    return readJsonBody(req, res);
  };

  try {
    if (pathname === '/v1/health') {
      if (method !== 'GET') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, OPTIONS' });
        return true;
      }
      sendJson(res, 200, await handleDaemonOp(store, { op: 'health' }, ctx));
      return true;
    }

    if (pathname === '/v1/events') {
      if (method !== 'GET') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, OPTIONS' });
        return true;
      }
      if (!eventHub) {
        sendError(res, 503, pathname, { error: 'Event hub unavailable' });
        return true;
      }
      eventHub.attachSseResponse({
        req,
        res,
        conversationId: searchParams.get('conversationId') || undefined,
        role: searchParams.get('role') || 'ui',
      });
      return true;
    }

    const runMatch = /^\/v1\/sessions\/([^/]+)\/run$/.exec(pathname);
    if (runMatch) {
      if (method !== 'POST') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'POST, OPTIONS' });
        return true;
      }
      const conversationId = decodeSegment(runMatch[1]);
      const parsed = await readBody();
      if (parsed.handled) return true;
      const result = await handleDaemonOp(store, { op: 'run', conversationId, ...(parsed.value ?? {}) }, ctx);
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === '/v1/approvals') {
      if (method !== 'GET') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, OPTIONS' });
        return true;
      }
      sendJson(
        res,
        200,
        await handleDaemonOp(
          store,
          { op: 'approval.list', conversationId: searchParams.get('conversationId') || undefined },
          ctx,
        ),
      );
      return true;
    }

    const approvalMatch = /^\/v1\/approvals\/([^/]+)$/.exec(pathname);
    if (approvalMatch) {
      if (method !== 'POST') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'POST, OPTIONS' });
        return true;
      }
      const id = decodeSegment(approvalMatch[1]);
      const parsed = await readBody();
      if (parsed.handled) return true;
      sendJson(res, 200, await handleDaemonOp(store, { op: 'approval.resolve', id, ...(parsed.value ?? {}) }, ctx));
      return true;
    }

    const reverseMatch = /^\/v1\/reverse-calls\/([^/]+)$/.exec(pathname);
    if (reverseMatch) {
      if (method !== 'POST') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'POST, OPTIONS' });
        return true;
      }
      const id = decodeSegment(reverseMatch[1]);
      const parsed = await readBody();
      if (parsed.handled) return true;
      sendJson(res, 200, await handleDaemonOp(store, { op: 'reverse.resolve', id, ...(parsed.value ?? {}) }, ctx));
      return true;
    }

    const rootsMatch = /^\/v1\/sessions\/([^/]+)\/roots$/.exec(pathname);
    if (rootsMatch) {
      const conversationId = decodeSegment(rootsMatch[1]);
      if (method === 'PUT' || method === 'POST') {
        const parsed = await readBody();
        if (parsed.handled) return true;
        const body = parsed.value ?? {};
        const op = method === 'PUT' ? 'session.setRoots' : 'session.addRoot';
        sendJson(res, 200, handleDaemonOp(store, { op, conversationId, ...body }, { version }));
        return true;
      }
      if (method === 'DELETE') {
        const parsed = await readBody();
        if (parsed.handled) return true;
        const root = parsed.value?.root ?? searchParams.get('root');
        sendJson(res, 200, handleDaemonOp(store, { op: 'session.removeRoot', conversationId, root }, { version }));
        return true;
      }
      sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'PUT, POST, DELETE, OPTIONS' });
      return true;
    }

    const convArtMatch = /^\/v1\/sessions\/([^/]+)\/artifacts$/.exec(pathname);
    if (convArtMatch) {
      const conversationId = decodeSegment(convArtMatch[1]);
      if (method === 'GET') {
        sendJson(res, 200, handleDaemonOp(store, { op: 'artifact.list', conversationId }, { version }));
        return true;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, handleDaemonOp(store, { op: 'artifact.clear', conversationId }, { version }));
        return true;
      }
      sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, DELETE, OPTIONS' });
      return true;
    }

    const sessionMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionMatch) {
      const conversationId = decodeSegment(sessionMatch[1]);
      if (method !== 'GET') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, OPTIONS' });
        return true;
      }
      sendJson(res, 200, handleDaemonOp(store, { op: 'session.get', conversationId }, ctx));
      return true;
    }

    const policyMatch = /^\/v1\/policies\/([^/]+)$/.exec(pathname);
    if (policyMatch) {
      const scopeKey = decodeSegment(policyMatch[1]);
      if (method === 'GET') {
        sendJson(res, 200, handleDaemonOp(store, { op: 'policy.get', scopeKey }, { version }));
        return true;
      }
      if (method === 'PUT') {
        const parsed = await readBody();
        if (parsed.handled) return true;
        sendJson(
          res,
          200,
          handleDaemonOp(store, { op: 'policy.set', scopeKey, patch: parsed.value ?? {} }, { version }),
        );
        return true;
      }
      sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, PUT, OPTIONS' });
      return true;
    }

    if (pathname === '/v1/ledger/status') {
      if (method !== 'POST') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'POST, OPTIONS' });
        return true;
      }
      const parsed = await readBody();
      if (parsed.handled) return true;
      sendJson(res, 200, handleDaemonOp(store, { op: 'ledger.status', ...(parsed.value ?? {}) }, { version }));
      return true;
    }

    if (pathname === '/v1/ledger') {
      if (method !== 'DELETE') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'DELETE, OPTIONS' });
        return true;
      }
      sendJson(res, 200, handleDaemonOp(store, { op: 'ledger.clear' }, { version }));
      return true;
    }

    if (pathname === '/v1/artifacts') {
      if (method !== 'POST') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'POST, OPTIONS' });
        return true;
      }
      const parsed = await readBody();
      if (parsed.handled) return true;
      sendJson(res, 201, handleDaemonOp(store, { op: 'artifact.put', ...(parsed.value ?? {}) }, { version }));
      return true;
    }

    const artifactMatch = /^\/v1\/artifacts\/([^/]+)$/.exec(pathname);
    if (artifactMatch) {
      if (method !== 'GET') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, OPTIONS' });
        return true;
      }
      const id = decodeSegment(artifactMatch[1]);
      const startLine = searchParams.has('start') ? Number(searchParams.get('start')) : undefined;
      const endLine = searchParams.has('end') ? Number(searchParams.get('end')) : undefined;
      const found = handleDaemonOp(store, { op: 'artifact.getRange', id, startLine, endLine }, { version });
      if (!found) {
        sendError(res, 404, pathname, { error: 'Artifact not found' });
        return true;
      }
      sendJson(res, 200, found);
      return true;
    }

    const sessionCheckpointsMatch = /^\/v1\/sessions\/([^/]+)\/checkpoints$/.exec(pathname);
    if (sessionCheckpointsMatch) {
      if (method !== 'GET') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, OPTIONS' });
        return true;
      }
      const conversationId = decodeSegment(sessionCheckpointsMatch[1]);
      sendJson(res, 200, handleDaemonOp(store, { op: 'checkpoint.list', conversationId }, { version }));
      return true;
    }

    const checkpointDiffMatch = /^\/v1\/checkpoints\/([^/]+)\/diff$/.exec(pathname);
    if (checkpointDiffMatch) {
      if (method !== 'GET') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'GET, OPTIONS' });
        return true;
      }
      const id = decodeSegment(checkpointDiffMatch[1]);
      sendJson(res, 200, handleDaemonOp(store, { op: 'checkpoint.diff', id }, { version }));
      return true;
    }

    const checkpointRollbackMatch = /^\/v1\/checkpoints\/([^/]+)\/rollback$/.exec(pathname);
    if (checkpointRollbackMatch) {
      if (method !== 'POST') {
        sendError(res, 405, pathname, { error: 'Method Not Allowed' }, { Allow: 'POST, OPTIONS' });
        return true;
      }
      const id = decodeSegment(checkpointRollbackMatch[1]);
      sendJson(res, 200, handleDaemonOp(store, { op: 'checkpoint.rollback', id }, { version }));
      return true;
    }

    sendError(res, 404, pathname, { error: 'Not found' });
    return true;
  } catch (err) {
    sendApiError(err);
    return true;
  }
}
