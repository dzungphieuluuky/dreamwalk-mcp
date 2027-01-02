import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isLocalBrowserTool } from '../tool-args-gate.mjs';
import { errMsg } from '../tool-utils.mjs';

const UNTRUSTED_BROWSER_READ_TOOLS = new Set([
  'browser_read_tab',
  'browser_snapshot_tab',
  'browser_get_selection',
]);

const READONLY_BROWSER_TOOLS = new Set([
  'browser_list_tabs',
  'browser_read_tab',
  'browser_snapshot_tab',
  'browser_get_selection',
  'browser_wait',
]);

const MAX_IPC_LINE_BYTES = 8 * 1024 * 1024;

const sha256 = val => createHash('sha256').update(String(val ?? ''), 'utf8').digest();

function tokenize(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter(Boolean);
}

function rankTools(tools, query, limit = 10) {
  const max = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 10));
  const terms = tokenize(query);
  if (terms.length === 0) {
    return tools.slice(0, max).map(t => ({ name: t.name, description: t.description ?? '' }));
  }
  const scored = [];
  for (const tool of tools) {
    const nameLower = String(tool.name ?? '').toLowerCase();
    const descLower = String(tool.description ?? '').toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (nameLower === term) score += 12;
      else if (nameLower.includes(term)) score += 6;
      if (descLower.includes(term)) score += 2;
    }
    if (score > 0) scored.push({ score, tool });
  }
  scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  return scored.slice(0, max).map(({ tool, score }) => ({
    name: tool.name,
    description: tool.description ?? '',
    score,
  }));
}

function compactSignature(tool) {
  const props = tool?.inputSchema?.properties ?? {};
  const required = new Set(Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : []);
  const parts = Object.entries(props).map(([k, v]) => {
    const typeStr = Array.isArray(v?.type) ? v.type.join('|') : (v?.type ?? 'any');
    return `${k}${required.has(k) ? '*' : '?'}: ${typeStr}`;
  });
  return `${tool.name}(${parts.join(', ')})`;
}

function isToolMutating(toolName, args, toolMap) {
  if (toolName === 'dreamwalk.read' || toolName === 'dreamwalk.search') return false;
  if (toolName === 'dreamwalk.job') return args?.action !== 'read';
  if (toolName === 'dreamwalk.edit' || toolName === 'dreamwalk.sh') return true;
  if (READONLY_BROWSER_TOOLS.has(toolName)) return false;
  if (isLocalBrowserTool(toolName)) return true;
  const info = toolMap.get(toolName);
  if (info?.annotations?.readOnlyHint === true && info?.annotations?.destructiveHint !== true) return false;
  return true;
}

function isToolAllowedByPolicy(toolName, enabledTools) {
  if (!Array.isArray(enabledTools)) return true;
  return enabledTools.includes(toolName);
}

/**
 * Start an ephemeral authenticated IPC server for a single Code Mode guest run.
 */
export async function createCodeModeIpc({
  runId,
  conversationId,
  store,
  eventHub,
  tools = [],
  executeTool,
  sandboxMode = 'strict',
  mountedRoots = [],
  sandboxBinary = undefined,
  enabledTools = null,
  requireApprovalForMutations = false,
  maxSubcalls = 100,
  onApprovalPause = undefined,
  checkpointRecorder = null,
  signal = undefined,
}) {
  const token = randomBytes(32).toString('hex');
  const tokenHash = sha256(token);
  const calls = [];
  const editedFiles = new Set();
  let guestResult = null;
  let subcallCount = 0;
  let closed = false;

  const toolMap = new Map(tools.map(t => [t.name, t]));
  const visibleTools = tools.filter(t => isToolAllowedByPolicy(t.name, enabledTools));

  const useTcp = process.platform === 'win32';
  const sockDir = useTcp ? null : mkdtempSync(join(tmpdir(), 'dw-ipc-'));
  const socketPath = useTcp ? null : join(sockDir, 'ipc.sock');

  async function handleCall(params) {
    const tool = typeof params?.tool === 'string' ? params.tool.trim() : '';
    const args = params?.args && typeof params.args === 'object' && !Array.isArray(params.args) ? params.args : {};
    if (!tool) throw Object.assign(new Error('Tool name is required'), { code: 'invalid_params' });
    if (tool === 'dreamwalk.run' || tool === 'run') {
      throw Object.assign(new Error('Recursive dreamwalk.run calls are denied.'), { code: 'policy_denied' });
    }
    if (++subcallCount > maxSubcalls) {
      throw Object.assign(new Error(`Exceeded maxSubcalls limit (${maxSubcalls})`), { code: 'max_subcalls' });
    }
    if (!isToolAllowedByPolicy(tool, enabledTools)) {
      throw Object.assign(new Error(`Tool "${tool}" is disabled by policy.`), { code: 'tool_disabled' });
    }

    const isBrowser = isLocalBrowserTool(tool);
    const mutating = isToolMutating(tool, args, toolMap);
    if (sandboxMode === 'readonly' && mutating) {
      throw Object.assign(new Error(`Tool "${tool}" is blocked in readonly sandbox mode.`), {
        code: 'sandbox_readonly',
      });
    }

    const session = store.getSession(conversationId);
    const isTainted = Boolean(session?.tainted);
    if (mutating && (isTainted || requireApprovalForMutations)) {
      onApprovalPause?.(true);
      let approval;
      try {
        approval = await eventHub.requestApproval({
          conversationId,
          runId,
          toolName: tool,
          args,
          reason: isTainted ? 'session_tainted' : 'approval_required',
          tainted: isTainted,
          signal,
        });
      } finally {
        onApprovalPause?.(false);
      }
      if (!approval?.approved) {
        const reason = approval?.reason ? ` (${approval.reason})` : '';
        throw Object.assign(new Error(`Approval denied for "${tool}"${reason}.`), { code: 'approval_denied' });
      }
    }

    const start = performance.now();
    eventHub.emit('subcall_start', { runId, tool, mutating }, conversationId);
    try {
      let result;
      if (isBrowser) {
        result = await eventHub.requestBrowserTool({
          conversationId,
          runId,
          toolName: tool,
          args,
          signal,
        });
        if (UNTRUSTED_BROWSER_READ_TOOLS.has(tool)) {
          store.markTainted(conversationId, `browser_read:${tool}`);
          eventHub.emit('session_tainted', { runId, reason: `browser_read:${tool}` }, conversationId);
        }
      } else {
        if (tool === 'dreamwalk.edit' && checkpointRecorder && typeof args?.path === 'string') {
          checkpointRecorder.captureBeforeEdit(args.path);
        }
        result = await executeTool(tool, args, {
          conversationId,
          runId,
          assertPathAllowed:
            sandboxMode === 'unsandboxed'
              ? undefined
              : (targetPath, opts) =>
                  store.assertPathInMountedRoots(conversationId, targetPath, {
                    ...opts,
                    roots: mountedRoots,
                    denyWhenEmpty: true,
                  }),
          sandbox: { mode: sandboxMode, mountedRoots, binary: sandboxBinary },
        });
      }
      const ms = Math.round(performance.now() - start);
      const ok = result?.isError !== true;
      if (ok && tool === 'dreamwalk.edit') {
        const editedPath =
          typeof result?.structuredContent?.path === 'string'
            ? result.structuredContent.path
            : typeof args?.path === 'string'
              ? args.path
              : null;
        if (editedPath) editedFiles.add(editedPath);
      }
      calls.push({ tool, ms, ok });
      eventHub.emit('subcall_end', { runId, tool, ms, ok }, conversationId);
      return result;
    } catch (err) {
      const ms = Math.round(performance.now() - start);
      const message = errMsg(err);
      calls.push({ tool, ms, ok: false, error: message });
      eventHub.emit('subcall_end', { runId, tool, ms, ok: false, error: message }, conversationId);
      throw err;
    }
  }

  async function dispatch(method, params) {
    if (method === 'find') {
      return rankTools(visibleTools, params?.query ?? '', params?.limit ?? 10);
    }
    if (method === 'schema') {
      const names = Array.isArray(params?.names) ? params.names : [];
      const out = [];
      for (const name of names) {
        const tool = toolMap.get(name);
        if (!tool || !isToolAllowedByPolicy(name, enabledTools)) continue;
        out.push({
          name: tool.name,
          description: tool.description ?? '',
          signature: compactSignature(tool),
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
        });
      }
      return out;
    }
    if (method === 'artifact') {
      if (typeof params?.id !== 'string' || !params.id) {
        throw Object.assign(new Error('artifact id is required'), { code: 'invalid_params' });
      }
      const art = store.getArtifactRange(params.id, params.startLine ?? 1, params.endLine);
      if (!art || art.conversationId !== conversationId) return null;
      return art;
    }
    if (method === 'call') {
      return handleCall(params);
    }
    if (method === '__result') {
      guestResult = params;
      return { ok: true };
    }
    throw Object.assign(new Error(`Unknown IPC method: ${method}`), { code: 'method_not_found' });
  }

  const sockets = new Set();
  const server = net.createServer(conn => {
    sockets.add(conn);
    conn.on('close', () => sockets.delete(conn));
    conn.on('error', () => {});
    const decoder = new StringDecoder('utf8');
    let buf = '';
    conn.on('data', chunk => {
      buf += decoder.write(chunk);
      let offset = 0;
      let nl;
      while ((nl = buf.indexOf('\n', offset)) !== -1) {
        const rawLine = buf.slice(offset, nl);
        offset = nl + 1;
        if (Buffer.byteLength(rawLine, 'utf8') > MAX_IPC_LINE_BYTES) {
          conn.destroy();
          return;
        }
        const line = rawLine.trim();
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          conn.write(JSON.stringify({ id: null, error: { code: 'parse_error', message: 'Invalid JSON' } }) + '\n');
          continue;
        }
        const incomingHash = sha256(msg?.token);
        if (!timingSafeEqual(incomingHash, tokenHash)) {
          conn.write(JSON.stringify({ id: msg?.id ?? null, error: { code: 'unauthorized', message: 'Invalid IPC token' } }) + '\n');
          conn.destroy();
          return;
        }
        const id = msg.id;
        void dispatch(msg.method, msg.params)
          .then(result => {
            if (!conn.destroyed) conn.write(JSON.stringify({ id, result }) + '\n');
          })
          .catch(err => {
            if (!conn.destroyed) {
              conn.write(
                JSON.stringify({
                  id,
                  error: { code: err?.code ?? 'tool_error', message: errMsg(err) },
                }) + '\n',
              );
            }
          });
      }
      if (offset > 0) buf = buf.slice(offset);
      if (Buffer.byteLength(buf, 'utf8') > MAX_IPC_LINE_BYTES) {
        conn.destroy();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    if (useTcp) server.listen(0, '127.0.0.1', resolve);
    else server.listen(socketPath, resolve);
  });

  let ipcSocketAddress;
  if (useTcp) {
    const addr = server.address();
    ipcSocketAddress = `tcp://127.0.0.1:${addr.port}`;
  } else {
    chmodSync(socketPath, 0o600);
    ipcSocketAddress = socketPath;
  }

  return {
    ipcSocketAddress,
    ipcSocketPath: socketPath,
    ipcToken: token,
    calls,
    editedFiles,
    getResult: () => guestResult,
    async close() {
      if (closed) return;
      closed = true;
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise(resolve => server.close(() => resolve()));
      if (sockDir) rmSync(sockDir, { recursive: true, force: true });
    },
  };
}
