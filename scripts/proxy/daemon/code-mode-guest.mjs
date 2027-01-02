import net from 'node:net';

const endpoint = process.env.DW_IPC_SOCKET || '';
const token = process.env.DW_IPC_TOKEN || '';

if (!endpoint || !token) {
  process.stderr.write('Missing DW_IPC_SOCKET or DW_IPC_TOKEN\n');
  process.exit(1);
}

function connectIpc(target) {
  if (target.startsWith('tcp://')) {
    const parsed = new URL(target);
    return net.connect({ host: parsed.hostname, port: Number(parsed.port) });
  }
  return net.connect(target);
}

const socket = connectIpc(endpoint);
socket.setEncoding('utf8');

let nextId = 0;
let buffer = '';
const pending = new Map();

socket.on('data', chunk => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = pending.get(msg.id);
    if (!entry) continue;
    pending.delete(msg.id);
    if (msg.error) {
      const err = new Error(String(msg.error.message || 'IPC error'));
      if (msg.error.code) err.code = msg.error.code;
      entry.reject(err);
    } else {
      entry.resolve(msg.result);
    }
  }
});

socket.on('close', () => {
  for (const entry of pending.values()) {
    entry.reject(new Error('IPC connection closed'));
  }
  pending.clear();
});

function rpc(method, params) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.write(JSON.stringify({ id, method, params, token }) + '\n');
  });
}

function makeNamespaceProxy(prefix) {
  return new Proxy(Object.create(null), {
    get(_target, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      if (prefix === 'fs') {
        const fsTool = prop === 'read' || prop === 'edit' || prop === 'search' ? `dreamwalk.${prop}` : prop;
        return (args = {}) => rpc('call', { tool: fsTool, args });
      }
      if (prefix === 'browser') {
        const name = prop.startsWith('browser_') ? prop : `browser_${prop}`;
        return (args = {}) => rpc('call', { tool: name, args });
      }
      return (args = {}) => rpc('call', { tool: `${prefix}.${prop}`, args });
    },
  });
}

const mcp = new Proxy(Object.create(null), {
  get(_target, prop) {
    if (typeof prop !== 'string' || prop === 'then') return undefined;
    if (prop === 'find') return (query, limit = 10) => rpc('find', { query, limit });
    if (prop === 'schema') return names => rpc('schema', { names: Array.isArray(names) ? names : [names] });
    if (prop === 'artifact') return (id, startLine = 1, endLine) => rpc('artifact', { id, startLine, endLine });
    if (prop === 'call') return (tool, args = {}) => rpc('call', { tool, args });
    if (prop === 'sh') return (args = {}) => rpc('call', { tool: 'dreamwalk.sh', args });
    if (prop === 'job') return (args = {}) => rpc('call', { tool: 'dreamwalk.job', args });
    return makeNamespaceProxy(prop);
  },
});

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function safeJsonValue(val) {
  if (val === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return String(val);
  }
}

await new Promise((resolve, reject) => {
  socket.once('connect', resolve);
  socket.once('error', reject);
});

let payload;
try {
  const code = await readStdin();
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction('mcp', code);
  const value = await fn(mcp);
  payload = { ok: true, value: safeJsonValue(value) };
} catch (err) {
  payload = {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
    ...(err?.code ? { errorCode: String(err.code) } : {}),
  };
}

try {
  await rpc('__result', payload);
} finally {
  socket.end();
}
