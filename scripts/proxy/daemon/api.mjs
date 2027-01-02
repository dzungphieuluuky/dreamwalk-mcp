import { errMsg } from '../tool-utils.mjs';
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

export function handleDaemonOp(store, params = {}, { version = '0.0.0' } = {}) {
  if (!store) throw new DaemonApiError(503, -32603, 'Daemon store is unavailable');
  const op = typeof params?.op === 'string' ? params.op : '';
  switch (op) {
    case 'health':
      return {
        ok: true,
        version,
        schemaVersion: SCHEMA_VERSION,
        dbPath: store.dbPath,
        recoveryStats: store.recoveryStats,
      };
    case 'session.get':
      return asBadRequest(() => store.getSession(params.conversationId) ?? emptySession(params.conversationId));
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
    default:
      throw new DaemonApiError(404, -32601, `Unknown daemon op: ${op}`);
  }
}

export async function handleDaemonHttpRequest({ req, res, url, store, version, readJsonBody, sendJson, sendError }) {
  const { pathname, searchParams } = url;
  if (!pathname.startsWith('/v1/')) return false;

  const method = req.method || 'GET';
  const sendApiError = err => {
    const status = err instanceof DaemonApiError ? err.status : 500;
    sendError(res, status, pathname, { error: errMsg(err) });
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
      sendJson(res, 200, handleDaemonOp(store, { op: 'health' }, { version }));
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
      sendJson(res, 200, handleDaemonOp(store, { op: 'session.get', conversationId }, { version }));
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

    sendError(res, 404, pathname, { error: 'Not found' });
    return true;
  } catch (err) {
    sendApiError(err);
    return true;
  }
}
