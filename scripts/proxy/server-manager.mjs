import { readFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { BUILTIN_TOOLS, executeBuiltinTool } from './builtin-tools.mjs';
import { DaemonApiError, handleDaemonOp } from './daemon/api.mjs';
import { runCodeMode as executeCodeMode } from './daemon/code-mode-runner.mjs';
import { DaemonEventHub } from './daemon/events.mjs';
import { DaemonStore, canonicalizeRootDir, normalizeConversationKey } from './daemon/store.mjs';
import { createJobRegistry } from './job-registry.mjs';
import { createMetricsCollector } from './metrics.mjs';
import { coerceToolArgs, formatValidationError, validateToolArgs } from './tool-args-gate.mjs';
import {
  errMsg,
  isPlainObject,
  jsonRpcError,
  runChildWithTimeout,
  safeTerminate,
  spawnManaged,
  textResult,
  unwrapMcpResultValue,
} from './tool-utils.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const RTK_VERSION_RE = /^rtk\s+\d+/i;
const MAX_RTK_PROBE_BYTES = 256;
const MAX_DISCOVERY_PAGES = 100;
const MAX_UPSTREAM_LINE_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_UPSTREAM_REQUESTS = 512;

export function probeRtkAvailable({ timeoutMs = 1500, env = process.env, platform = process.platform } = {}) {
  let child;
  try {
    child = spawnManaged('rtk', ['--version'], { env, platform, stdio: ['ignore', 'pipe', 'ignore'] }).spawn();
  } catch {
    return Promise.resolve(false);
  }
  let out = '';
  return runChildWithTimeout(child, timeoutMs, {
    platform,
    onStdout: chunk => {
      if (out.length < MAX_RTK_PROBE_BYTES) out += chunk.toString('utf8').slice(0, MAX_RTK_PROBE_BYTES - out.length);
    },
    onTimeout: () => false,
    onError: () => false,
    onClose: (code, signal) => code === 0 && signal === null && RTK_VERSION_RE.test(out.trim()),
  });
}

export class DreamwalkServerManager {
  /** @param {{ logger?: any; version?: string; hostOs?: string; rtkAvailable?: boolean; requestTimeoutMs?: number; reconnectDelayMs?: number; maxReconnectAttempts?: number; builtinTools?: boolean; enableCodeMode?: boolean; metrics?: any; store?: DaemonStore; eventHub?: DaemonEventHub; sandboxBinary?: string; defaultMountedRoots?: string[]; defaultSandboxMode?: 'strict' | 'readonly' | 'unsandboxed' }} [options] */
  constructor({
    logger = undefined,
    version = '0.9.4',
    hostOs = process.platform === 'win32' ? 'windows' : 'unix',
    rtkAvailable = false,
    requestTimeoutMs = 300_000,
    reconnectDelayMs = 2000,
    maxReconnectAttempts = 5,
    builtinTools = false,
    enableCodeMode = true,
    metrics = undefined,
    store = undefined,
    eventHub = undefined,
    sandboxBinary = undefined,
    defaultMountedRoots = [],
    defaultSandboxMode = undefined,
  } = {}) {
    Object.assign(this, {
      logger,
      version,
      hostOs: hostOs === 'windows' ? 'windows' : 'unix',
      rtkAvailable: rtkAvailable === true,
      requestTimeoutMs,
      reconnectDelayMs,
      maxReconnectAttempts,
      builtinTools,
      enableCodeMode: Boolean(enableCodeMode),
      sandboxBinary,
    });
    this.metrics =
      metrics === false ? null : metrics && typeof metrics === 'object' ? metrics : createMetricsCollector();
    this.store = store instanceof DaemonStore ? store : new DaemonStore(':memory:');
    this.eventHub = eventHub instanceof DaemonEventHub ? eventHub : new DaemonEventHub();
    this.defaultMountedRoots = [];
    this.defaultSandboxMode = undefined;
    if (Array.isArray(defaultMountedRoots) && defaultMountedRoots.length > 0) {
      this.setDefaultMountedRoots(defaultMountedRoots);
    }
    if (defaultSandboxMode !== undefined) {
      this.setDefaultSandboxMode(defaultSandboxMode);
    }
    this.servers = new Map();
    this.config = null;
    this._closed = false;
    this.jobRegistry = createJobRegistry();
    if (this.builtinTools) this._registerBuiltinServer(false);
  }

  _reportUpstream(entry, status) {
    this.metrics?.onUpstreamState?.(entry.name, {
      connected: Boolean(entry.connected),
      tools: Array.isArray(entry.tools) ? entry.tools.length : 0,
      pending: entry.pending?.size ?? 0,
      reconnectAttempts: entry.reconnectAttempts ?? 0,
      builtin: Boolean(entry.builtin),
      status: status ?? (entry.connected ? 'connected' : 'disconnected'),
    });
  }

  _registerBuiltinServer(log = true) {
    if (this.servers.has('dreamwalk')) return;
    const tools = this.enableCodeMode ? BUILTIN_TOOLS : BUILTIN_TOOLS.filter(t => t.name !== 'run');
    const entry = {
      name: 'dreamwalk',
      builtin: true,
      connected: true,
      tools,
      resources: [],
      prompts: [],
      handler: executeBuiltinTool,
      pending: new Map(),
      child: null,
      rl: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
    };
    this.servers.set('dreamwalk', entry);
    this._reportUpstream(entry, 'connected');
    if (log) this.logger?.info?.(`Server dreamwalk has ${tools.length} tools`);
  }

  getCodeModeToolCatalog() {
    const out = [];
    for (const [provider, entry] of this.servers) {
      if (!entry.connected || !Array.isArray(entry.tools)) continue;
      for (const item of entry.tools) {
        if (!item?.name) continue;
        if (entry.builtin && item.name === 'run') continue;
        out.push({
          name: `${provider}.${item.name}`,
          description: item.description ?? '',
          inputSchema: item.inputSchema ?? { type: 'object', properties: {} },
          annotations: item.annotations ?? {},
        });
      }
    }
    return out;
  }

  async executeCodeModeSubcall(toolName, args = {}, ctx = {}) {
    const routes = this._routes('tools');
    let target = routes.get(toolName);
    if (target === undefined) {
      for (const route of routes.values()) {
        if (route?.item.name !== toolName) continue;
        if (target) {
          target = null;
          break;
        }
        target = route;
      }
    }
    if (target === null) throw new Error(`Ambiguous tool name: ${toolName}`);
    if (!target) throw new Error(`Tool not found: ${toolName}`);
    const { entry, provider, item } = target;
    if (entry.builtin) {
      if (item.name === 'run') throw new Error('Recursive dreamwalk.run calls are not allowed.');
      const builtinTool = { name: `${provider}.${item.name}`, inputSchema: item.inputSchema };
      const coercedArgs = coerceToolArgs(builtinTool, args ?? {});
      const issues = validateToolArgs(builtinTool, coercedArgs);
      if (issues.length > 0) throw new Error(formatValidationError(builtinTool, issues));
      return entry.handler(item.name, coercedArgs, {
        loopScope: ctx.conversationId,
        manual: ctx.manual === true,
        jobRegistry: this.jobRegistry,
        jobScope: { clientId: 'code-mode:' + (ctx.runId ?? 'anon'), conversationScope: ctx.conversationId },
        assertPathAllowed: ctx.assertPathAllowed,
        sandbox: ctx.sandbox,
      });
    }
    const upstreamTool = { name: `${provider}.${item.name}`, inputSchema: item.inputSchema };
    const coercedArgs = coerceToolArgs(upstreamTool, args ?? {});
    const issues = validateToolArgs(upstreamTool, coercedArgs);
    if (issues.length > 0) throw new Error(formatValidationError(upstreamTool, issues));
    return this._send(entry, 'tools/call', { name: item.name, arguments: coercedArgs });
  }

  setDefaultMountedRoots(paths = []) {
    if (!Array.isArray(paths)) throw new Error('mountedRoots must be an array of directory paths');
    const canonical = [];
    const seen = new Set();
    for (const raw of paths) {
      const real = canonicalizeRootDir(raw);
      if (!seen.has(real)) {
        seen.add(real);
        canonical.push(real);
      }
    }
    this.defaultMountedRoots = canonical;
    return this.defaultMountedRoots;
  }

  setDefaultSandboxMode(mode) {
    if (!['strict', 'readonly', 'unsandboxed'].includes(mode)) {
      throw new Error(`Invalid sandboxMode "${String(mode)}". Expected strict, readonly, or unsandboxed.`);
    }
    this.defaultSandboxMode = mode;
    return this.defaultSandboxMode;
  }

  runCodeMode(options) {
    return executeCodeMode({
      ...options,
      store: this.store,
      eventHub: this.eventHub,
      tools: this.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) =>
        this.executeCodeModeSubcall(tool, args, { ...ctx, manual: options.manual === true }),
      sandboxBinary: options.sandboxBinary ?? this.sandboxBinary,
      defaultSandboxMode: options.defaultSandboxMode ?? this.defaultSandboxMode,
      defaultMountedRoots: options.defaultMountedRoots ?? this.defaultMountedRoots,
    });
  }

  async loadConfig(configPath) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(configPath, 'utf8'));
    } catch {
      throw new Error('Invalid JSON in the proxy configuration file');
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
      throw new Error('Invalid proxy configuration: missing or non-object mcpServers');
    }
    if (
      parsed.eagerTools !== undefined &&
      (!Array.isArray(parsed.eagerTools) || parsed.eagerTools.some(name => typeof name !== 'string' || !name.trim()))
    ) {
      throw new Error('Invalid proxy configuration: eagerTools must be an array of non-empty tool names');
    }
    if (
      parsed.mountedRoots !== undefined &&
      (!Array.isArray(parsed.mountedRoots) ||
        parsed.mountedRoots.some(dir => typeof dir !== 'string' || !dir.trim()))
    ) {
      throw new Error('Invalid proxy configuration: mountedRoots must be an array of directory paths');
    }
    if (
      parsed.sandboxMode !== undefined &&
      !['strict', 'readonly', 'unsandboxed'].includes(parsed.sandboxMode)
    ) {
      throw new Error('Invalid proxy configuration: sandboxMode must be strict, readonly, or unsandboxed');
    }
    this.config = parsed;
    this.logger?.info?.(`Loaded config ${configPath}`);
  }

  async startAll(mcpServers = this.config?.mcpServers ?? {}) {
    if (!isPlainObject(mcpServers)) throw new Error('Invalid mcpServers configuration');
    const existing = this.servers.get('dreamwalk');
    if (Object.prototype.hasOwnProperty.call(mcpServers, 'dreamwalk')) {
      if (existing?.builtin) this.servers.delete('dreamwalk');
    } else if (this.builtinTools) {
      if (!existing) this._registerBuiltinServer(true);
      else if (existing.builtin) {
        this._reportUpstream(existing, 'connected');
        this.logger?.info?.(`Server dreamwalk has ${BUILTIN_TOOLS.length} tools`);
      }
    }
    await Promise.all(
      Object.entries(mcpServers).map(([name, config]) => {
        const entry = {
          name,
          config,
          connected: false,
          tools: [],
          resources: [],
          prompts: [],
          child: null,
          rl: null,
          pending: new Map(),
          nextId: 0,
          reconnectTimer: null,
          reconnectAttempts: 0,
        };
        this.servers.set(name, entry);
        this._reportUpstream(entry, 'connecting');
        return this._connectServer(entry, false);
      }),
    );
  }

  async _connectServer(entry, isReconnect) {
    if (this._closed) return;
    const { name, config } = entry;
    if (!config || typeof config.command !== 'string' || !config.command) {
      this._reportUpstream(entry, 'error');
      this.logger?.error?.(`Server ${name} is missing a command`);
      return;
    }
    const args = Array.isArray(config.args) ? config.args.map(String) : [];
    const env = config.env && typeof config.env === 'object' ? { ...process.env, ...config.env } : process.env;
    const cwd = typeof config.cwd === 'string' ? config.cwd : undefined;

    let child;
    try {
      child = spawnManaged(config.command, args, {
        env,
        cwd,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      }).spawn();
    } catch (err) {
      this._reportUpstream(entry, 'error');
      this.logger?.error?.(`Failed to start server ${name}`, err);
      this._scheduleReconnect(entry);
      return;
    }

    entry.child = child;
    entry.connected = false;
    let stdoutDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let droppingLine = false;
    const handleLine = rawLine => {
      const line = rawLine.trim();
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const pending = msg && typeof msg === 'object' ? entry.pending.get(msg.id) : undefined;
      if (!pending) return;
      entry.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(String(msg.error.message || 'MCP server error'));
        if (typeof msg.error.code === 'number') err.code = msg.error.code;
        pending.reject(err);
      } else pending.resolve(msg.result);
    };
    const onStdoutData = chunk => {
      if (entry.child !== child) return;
      stdoutBuf += stdoutDecoder.write(chunk);
      let offset = 0;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n', offset)) !== -1) {
        const rawLine = stdoutBuf.slice(offset, nl);
        offset = nl + 1;
        if (droppingLine) {
          droppingLine = false;
          continue;
        }
        if (Buffer.byteLength(rawLine, 'utf8') > MAX_UPSTREAM_LINE_BYTES) {
          this.logger?.warn?.(`Dropped oversized JSON-RPC line from server ${name}`);
          continue;
        }
        handleLine(rawLine);
      }
      if (offset > 0) stdoutBuf = stdoutBuf.slice(offset);
      if (!droppingLine && Buffer.byteLength(stdoutBuf, 'utf8') > MAX_UPSTREAM_LINE_BYTES) {
        this.logger?.warn?.(`Dropped oversized JSON-RPC line from server ${name}`);
        stdoutBuf = '';
        droppingLine = true;
      }
    };
    const rl = {
      close: () => {
        child.stdout?.off?.('data', onStdoutData);
        stdoutBuf = '';
      },
    };
    entry.rl = rl;
    child.stdout?.on('data', onStdoutData);
    // Drain stderr; log sanitized summary on verbose without leaking raw multi-line secrets.
    let stderrSnippet = '';
    child.stderr?.on('data', chunk => {
      if (stderrSnippet.length < 240) {
        stderrSnippet += chunk.toString('utf8').slice(0, 240 - stderrSnippet.length);
      }
    });
    child.stdin?.on('error', () => {});

    const handleDisconnect = () => {
      if (entry.child !== child) return;
      entry.connected = false;
      this._rejectAllPending(entry, new Error(`Server ${name} disconnected`));
      if (entry.rl === rl) {
        rl.close();
        entry.rl = null;
      }
      this._reportUpstream(entry, 'disconnected');
      if (!this._closed) this._scheduleReconnect(entry);
    };

    child.once('error', err => {
      if (entry.child === child) this.logger?.error?.(`Failed to start server ${name}`, err);
      handleDisconnect();
    });
    child.once('exit', handleDisconnect);

    try {
      const initRes = await this._send(entry, 'initialize', {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dreamwalk-proxy', version: this.version },
      });
      await this._notify(entry, 'notifications/initialized', {});
      entry.tools = await this._listPages(entry, 'tools/list', 'tools');
      const caps = initRes?.capabilities && typeof initRes.capabilities === 'object' ? initRes.capabilities : {};
      entry.capabilities = caps;
      const listCap = (cap, method, key) =>
        cap ? this._listOptional(entry, method, key) : { status: 'unsupported', items: [] };
      const resourcesRes = await listCap(caps.resources, 'resources/list', 'resources');
      const promptsRes = await listCap(caps.prompts, 'prompts/list', 'prompts');
      entry.resources = resourcesRes.items;
      entry.prompts = promptsRes.items;
      entry.discoveryStatus = { resources: resourcesRes.status, prompts: promptsRes.status };
      if (this._closed || entry.child !== child) return;
      entry.connected = true;
      entry.reconnectAttempts = 0;
      this._reportUpstream(entry, 'connected');
      if (isReconnect) this.logger?.info?.(`Reconnected to server: ${name}`);
      else {
        this.logger?.info?.(`Connected to server: ${name}`);
        this.logger?.info?.(`Server ${name} has ${entry.tools.length} tools`);
      }
    } catch (err) {
      entry.connected = false;
      this._rejectAllPending(entry, err instanceof Error ? err : new Error(String(err)));
      // Escalate SIGTERM -> SIGKILL if hung child ignores graceful termination.
      if (safeTerminate(child)) {
        const killTimer = setTimeout(() => safeTerminate(child, { force: true }), 1500);
        killTimer.unref?.();
        child.once('exit', () => clearTimeout(killTimer));
      }
      if (!this._closed && entry.child === child) {
        this._reportUpstream(entry, 'error');
        const detail = stderrSnippet.trim().split(/\r?\n/)[0];
        this.logger?.error?.(
          detail ? `Failed to initialize server ${name}: ${detail}` : `Failed to initialize server ${name}`,
        );
        this._scheduleReconnect(entry);
      }
    }
  }

  async _listPages(entry, method, key) {
    const items = [];
    const cursors = new Set();
    let cursor;
    while (true) {
      const page = await this._send(entry, method, cursor ? { cursor } : {});
      if (!Array.isArray(page?.[key])) throw new Error(`Invalid upstream ${method} response`);
      for (const item of page[key]) items.push(item);
      cursor = page.nextCursor;
      if (cursor === undefined || cursor === '') return items;
      if (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size + 1 >= MAX_DISCOVERY_PAGES) {
        throw new Error(`Invalid or excessive upstream ${method} pagination`);
      }
      cursors.add(cursor);
    }
  }

  async _listOptional(entry, method, key) {
    try {
      return { status: 'ok', items: await this._listPages(entry, method, key) };
    } catch (err) {
      const message = errMsg(err);
      if (err?.code === -32601 || /not found|not supported|unsupported/i.test(message)) {
        return { status: 'unsupported', items: [] };
      }
      this.logger?.warn?.(`Server ${entry.name} failed ${method}: ${message}`);
      return { status: 'failed', items: [], error: message };
    }
  }

  _scheduleReconnect(entry) {
    if (this._closed || entry.reconnectTimer || entry.reconnectAttempts >= this.maxReconnectAttempts) return;
    entry.reconnectAttempts += 1;
    const delay = this.reconnectDelayMs * Math.min(2 ** (entry.reconnectAttempts - 1), 16);
    this._reportUpstream(entry, 'reconnecting');
    this.logger?.info?.(`Reconnecting to ${entry.name}`);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (!this._closed) void this._connectServer(entry, true);
    }, delay);
    entry.reconnectTimer.unref?.();
  }

  _rejectAllPending(entry, error) {
    for (const [id, pending] of entry.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      entry.pending.delete(id);
    }
  }

  _isWritable(entry) {
    const c = entry.child;
    return Boolean(c && c.exitCode === null && !c.killed && c.stdin?.writable);
  }

  _notify(entry, method, params) {
    if (this._isWritable(entry)) entry.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    return Promise.resolve();
  }

  _send(entry, method, params) {
    if (!this._isWritable(entry)) return Promise.reject(new Error(`Server ${entry.name} is not connected`));
    if (entry.pending.size >= MAX_PENDING_UPSTREAM_REQUESTS) {
      return Promise.reject(new Error(`Server ${entry.name} has too many pending requests`));
    }
    const id = ++entry.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (entry.pending.delete(id)) reject(new Error(`Request timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      timer.unref?.();
      entry.pending.set(id, { resolve, reject, timer });
      try {
        entry.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        entry.pending.delete(id);
        reject(err);
      }
    });
  }

  _routes(kind) {
    const routes = new Map();
    for (const [provider, entry] of this.servers) {
      if (!entry.connected || !Array.isArray(entry[kind])) continue;
      for (const item of entry[kind]) {
        const member = kind === 'resources' ? item?.uri : item?.name;
        if (typeof member !== 'string' || !member) continue;
        const key = kind === 'resources' ? member : `${provider}.${member}`;
        // Reserve ambiguous keys as null against exact and short-name lookup.
        routes.set(key, routes.has(key) ? null : { entry, provider, item });
      }
    }
    return routes;
  }

  /** @returns {Promise<{ jsonrpc: string; id: any; result?: any; error?: { code: number; message: string; data?: any } } | undefined>} */
  async handleRequest(request, transportContext = {}) {
    if (!request || typeof request !== 'object') return jsonRpcError(null, -32600, 'Invalid Request');
    const { id, method, params } = request;
    if (method === 'notifications/dreamwalk/metrics') {
      this.metrics?.onClientMetrics?.(params);
      return undefined;
    }
    if (id === undefined) return undefined;
    if (typeof method !== 'string') return jsonRpcError(id, -32600, 'Invalid Request');

    const isTool = method === 'tools/call';
    const meta = { method, name: isTool && typeof params?.name === 'string' ? params.name : method, id };
    const extra = isTool ? { args: params?.arguments, meta: params?._meta } : {};
    this.logger?.rpcStart?.({ ...meta, ...extra });
    const start = performance.now();
    const callToken = this.metrics?.onRpcStart?.({
      id,
      method,
      name: meta.name,
      args: isTool ? params?.arguments : undefined,
      meta: isTool ? params?._meta : undefined,
    });
    const callCtx = { provider: null, builtin: false, ttfbMs: null, start };
    let response;
    try {
      return (response = await this._dispatch(id, method, params, callCtx, transportContext));
    } finally {
      const durationMs = performance.now() - start;
      this.metrics?.onRpcEnd?.({
        callToken,
        id,
        method,
        name: meta.name,
        provider: callCtx.provider,
        builtin: callCtx.builtin,
        args: isTool ? params?.arguments : undefined,
        meta: isTool ? params?._meta : undefined,
        response,
        durationMs,
        ttfbMs: callCtx.ttfbMs,
      });
      this.logger?.rpcEnd?.({ ...meta, response, durationMs, ...extra });
    }
  }

  async _dispatch(id, method, params, callCtx, transportContext = {}) {
    if (method === 'initialize') {
      const hasCap = key => {
        for (const e of this.servers.values()) {
          if (e.connected && (e.capabilities?.[key] || e.discoveryStatus?.[key] === 'ok' || e[key]?.length > 0))
            return true;
        }
        return false;
      };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion:
            typeof params?.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : DEFAULT_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            ...(hasCap('resources') ? { resources: {} } : {}),
            ...(hasCap('prompts') ? { prompts: {} } : {}),
          },
          serverInfo: {
            name: 'dreamwalk-proxy',
            version: this.version,
            hostOs: this.hostOs,
            ...(this.rtkAvailable ? { rtkAvailable: true } : {}),
          },
          _meta: {
            'dreamwalk/platform': this.hostOs,
            ...(this.rtkAvailable ? { 'dreamwalk/rtk': true } : {}),
            ...(this.metrics ? { 'dreamwalk/metrics': true } : {}),
          },
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'dreamwalk/daemon') {
      try {
        const result = await handleDaemonOp(this.store, params ?? {}, {
          version: this.version,
          eventHub: this.eventHub,
          runCodeMode: opts => this.runCodeMode(opts),
          defaultMountedRoots: this.defaultMountedRoots,
          defaultSandboxMode: this.defaultSandboxMode,
        });
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        const code =
          err instanceof DaemonApiError
            ? err.rpcCode
            : err?.code === 'policy_denied'
              ? -32003
              : err?.code === 'sandbox_unavailable'
                ? -32020
                : -32603;
        return jsonRpcError(id, code, errMsg(err));
      }
    }

    const [kind] = method.split('/');
    if (method === 'tools/list' || method === 'prompts/list' || method === 'resources/list') {
      const items = [];
      const split =
        kind === 'tools' && (this.servers.get('dreamwalk')?.builtin || this.config?.eagerTools !== undefined);
      const pins = split ? new Set(this.config?.eagerTools) : null;
      const deferred = params?.cursor === 'deferred';
      if (split && params?.cursor !== undefined && !deferred) return jsonRpcError(id, -32602, 'Invalid tools cursor');
      let hasDeferred = false;
      for (const [key, route] of this._routes(kind)) {
        if (!route) continue;
        const { item, provider } = route;
        if (kind === 'resources') items.push(item);
        else if (kind === 'prompts') items.push({ ...item, name: key });
        else {
          const meta = { ...item._meta, 'dreamwalk/provider': provider };
          delete meta['dreamwalk/eager'];
          if (pins) {
            const eager =
              (Boolean(route.entry.builtin) &&
                (this.enableCodeMode ? item.name === 'run' : item.name !== 'job')) ||
              pins.has(key);
            if (!eager) hasDeferred = true;
            if (eager === deferred) continue;
            meta['dreamwalk/eager'] = eager;
          }
          const advertised = route.entry.builtin ? { ...item } : item;
          if (route.entry.builtin) {
            delete advertised.outputSchema;
            delete advertised.output_schema;
          }
          items.push({ ...advertised, name: key, _meta: meta });
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        result: { [kind]: items, ...(hasDeferred && !deferred && { nextCursor: 'deferred' }) },
      };
    }
    if (method !== 'tools/call' && method !== 'prompts/get' && method !== 'resources/read') {
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }

    const key = kind === 'resources' ? params?.uri : params?.name;
    const label = kind === 'resources' ? 'Resource URI' : kind === 'tools' ? 'Tool name' : 'Prompt name';
    if (typeof key !== 'string' || !key) return jsonRpcError(id, -32602, `${label} is required`);
    const routes = this._routes(kind);
    let target = routes.get(key);
    if (target === undefined && kind !== 'resources') {
      for (const route of routes.values()) {
        if (route?.item.name !== key) continue;
        if (target) {
          target = null;
          break;
        }
        target = route;
      }
    }
    if (target === null) return jsonRpcError(id, -32602, `Ambiguous ${label.toLowerCase()}: ${key}`);
    if (!target) return jsonRpcError(id, -32601, `${label} not found: ${key}`);

    const { entry, provider, item } = target;
    if (callCtx) {
      callCtx.provider = provider;
      callCtx.builtin = Boolean(entry.builtin);
    }
    let ledgerRecordId = null;
    try {
      let result;
      if (kind === 'tools') {
        if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
          return jsonRpcError(id, -32602, 'Tool arguments must be a JSON object');
        }
        const metaObj = isPlainObject(params._meta) ? params._meta : {};
        const coercedArgs = entry.builtin
          ? coerceToolArgs({ name: `${provider}.${item.name}`, inputSchema: item.inputSchema }, params.arguments ?? {})
          : (params.arguments ?? {});
        if (entry.builtin) {
          const builtinTool = { name: `${provider}.${item.name}`, inputSchema: item.inputSchema };
          const issues = validateToolArgs(builtinTool, coercedArgs);
          if (issues.length > 0) {
            return jsonRpcError(id, -32602, formatValidationError(builtinTool, issues));
          }
        }

        // Durable SQLite ledger gating when execution identity metadata is supplied.
        const rawScopeUrl = metaObj['dreamwalk/scopeUrl'];
        const normalizedScopeUrl =
          typeof rawScopeUrl === 'string' && rawScopeUrl.length > 0 ? normalizeConversationKey(rawScopeUrl) : undefined;
        if (typeof rawScopeUrl === 'string' && rawScopeUrl.length > 0) {
          const idempotencyKey =
            typeof metaObj['dreamwalk/idempotencyKey'] === 'string' && metaObj['dreamwalk/idempotencyKey']
              ? metaObj['dreamwalk/idempotencyKey']
              : undefined;
          const rawMode = metaObj['dreamwalk/executionMode'];
          const mode = rawMode === 'manual' || rawMode === 'rerun' ? rawMode : 'automatic';
          const confirmUnknown = metaObj['dreamwalk/confirmUnknown'] === true;
          const providerKey =
            typeof metaObj['dreamwalk/providerKey'] === 'string' && metaObj['dreamwalk/providerKey']
              ? metaObj['dreamwalk/providerKey']
              : provider;
          const isReadOnlyJobPoll = entry.builtin && item.name === 'job' && coercedArgs?.action === 'read';
          const readOnlyHint =
            item.annotations?.readOnlyHint === true && item.annotations?.destructiveHint !== true;
          const mutating = isReadOnlyJobPoll ? false : !readOnlyHint || metaObj['dreamwalk/mutating'] === true;
          const canonicalToolName = `${provider}.${item.name}`;
          const claim = this.store.claimExecution({
            scopeUrl: rawScopeUrl,
            callId: idempotencyKey,
            hasExact: Boolean(idempotencyKey),
            toolName: canonicalToolName,
            args: params.arguments ?? {},
            providerKey,
            mutating,
            mode,
            confirmUnknown,
          });
          if (!claim.allowed) {
            const codeMap = {
              duplicate_completed: -32010,
              duplicate_unknown: -32011,
              duplicate_repeat: -32012,
            };
            const msgMap = {
              duplicate_completed: 'Already executed: this call already completed. Use Run again to execute intentionally.',
              duplicate_unknown:
                'Execution outcome unknown: this call may already have run. Check side effects before rerunning manually.',
              duplicate_repeat: `Repeated model command blocked — identical command already ran (${claim.priorRecord?.status ?? 'unknown'}). This call requires manual approval.`,
            };
            return jsonRpcError(
              id,
              codeMap[claim.verdict] ?? -32012,
              msgMap[claim.verdict] ?? 'Duplicate execution blocked.',
              {
                code: claim.verdict,
                verdict: claim.verdict,
                status: claim.priorRecord?.status,
                ...(claim.priorRecord?.unknownReason ? { unknownReason: claim.priorRecord.unknownReason } : {}),
              },
            );
          }
          ledgerRecordId = claim.record.recordId;
          this.store.markDispatched(ledgerRecordId);
        }

        if (entry.builtin) {
          const owner = metaObj['dreamwalk/jobOwner'];
          const rawConv = metaObj['dreamwalk/conversationScope'];
          const session = typeof transportContext?.clientId === 'string' ? transportContext.clientId.trim() : '';
          const jobClientId = !session
            ? undefined
            : owner === undefined
              ? 'session:' + session
              : typeof owner === 'string' && /^[a-f0-9]{64}$/.test(owner)
                ? 'owner:' + owner
                : undefined;
          const jobConversationScope =
            typeof rawConv === 'string' && rawConv.length > 0 && rawConv.length <= 256 && !/[\x00-\x1f\x7f]/.test(rawConv)
              ? rawConv
              : undefined;
          const rootScopeKeys = [...new Set([jobConversationScope, normalizedScopeUrl].filter(Boolean))];
          if (item.name === 'run') {
            const convId = normalizedScopeUrl ?? jobConversationScope ?? 'default';
            const extraMountedRoots =
              jobConversationScope && jobConversationScope !== convId
                ? (this.store.getSession(jobConversationScope)?.mountedRoots ?? [])
                : [];
            const runRes = await this.runCodeMode({
              conversationId: convId,
              extraMountedRoots,
              code: coercedArgs.code,
              timeoutMs: coercedArgs.timeout_ms,
              cwd: coercedArgs.cwd,
              manual: metaObj['dreamwalk/manual'] === true,
            });
            let baseSummary;
            if (runRes.ok) {
              const parts = [];
              if (runRes.stdout) parts.push(runRes.stdout.trimEnd());
              if (runRes.stderr) parts.push(`[stderr]\n${runRes.stderr.trimEnd()}`);
              const unwrappedValue =
                runRes.valuePreview === undefined ? unwrapMcpResultValue(runRes.value) : { isMcpResult: false, text: '' };
              const valueText =
                runRes.valuePreview !== undefined
                  ? runRes.valuePreview
                  : unwrappedValue.isMcpResult
                    ? unwrappedValue.text
                    : runRes.value !== undefined
                      ? JSON.stringify(runRes.value, null, 2)
                      : '';
              if (valueText) parts.push(parts.length > 0 ? `[value]\n${valueText}` : valueText);
              baseSummary = parts.length > 0 ? parts.join('\n') : 'null';
              if (runRes.truncated && runRes.artifactId) {
                baseSummary += `\n[truncated — full output stored in artifact "${runRes.artifactId}"; read via mcp.artifact("${runRes.artifactId}", startLine, endLine)]`;
              }
            } else {
              baseSummary = runRes.error || 'Code Mode failed';
            }
            const usedFsOrShell =
              coercedArgs.cwd !== undefined ||
              (runRes.calls ?? []).some(
                c =>
                  c.tool === 'dreamwalk.sh' ||
                  c.tool === 'dreamwalk.read' ||
                  c.tool === 'dreamwalk.edit' ||
                  c.tool === 'dreamwalk.search',
              );
            if (runRes.noMountedRoots && (usedFsOrShell || /no such file|enoent/i.test(runRes.stderr || ''))) {
              baseSummary +=
                '\n[sandbox: no workspace roots are mounted (cwd is /tmp). Mount a folder in Dreamwalk Sidebar → Settings → Mounted Roots, pass --root <dir> to dreamwalk, or set "mountedRoots" in ~/.dreamwalk/config.json.]';
            }
            const failedDiags = (runRes.diagnostics ?? []).filter(d => !d.ok);
            const summary =
              failedDiags.length > 0
                ? `${baseSummary}\n[diagnostics]\n${failedDiags.map(d => `${d.path}: ${d.error ?? 'Syntax error'}`).join('\n')}`
                : baseSummary;
            result = textResult(summary, !runRes.ok, runRes);
          } else {
            const sessionRoots = [
              ...new Set(rootScopeKeys.flatMap(scopeKey => this.store.getSession(scopeKey)?.mountedRoots ?? [])),
            ];
            const explicitPolicySandboxMode =
              rootScopeKeys.map(scopeKey => this.store.getPolicy(scopeKey)?.sandboxMode).find(Boolean) ??
              this.store.getPolicy('global')?.sandboxMode ??
              null;
            const explicitSandboxMode = explicitPolicySandboxMode ?? this.defaultSandboxMode ?? null;
            const effectiveDirectSandboxMode = explicitSandboxMode ?? 'strict';
            const effectiveRoots =
              sessionRoots.length > 0
                ? sessionRoots
                : effectiveDirectSandboxMode !== 'unsandboxed'
                  ? [...this.defaultMountedRoots]
                  : [];
            const isDirectMutating =
              item.name === 'edit' ||
              item.name === 'sh' ||
              (item.name === 'job' && coercedArgs?.action !== 'read');
            if (explicitSandboxMode === 'readonly' && isDirectMutating) {
              result = textResult(`Tool "dreamwalk.${item.name}" is blocked in readonly sandbox mode.`, true, {
                errorClass: 'sandbox_readonly',
              });
            } else {
              const directSandbox =
                explicitSandboxMode !== null
                  ? { mode: explicitSandboxMode, mountedRoots: effectiveRoots }
                  : effectiveRoots.length > 0
                    ? { mode: 'unsandboxed', mountedRoots: effectiveRoots }
                    : undefined;
              result = await entry.handler(item.name, coercedArgs, {
                loopScope: metaObj['dreamwalk/loopScope'],
                manual: metaObj['dreamwalk/manual'] === true,
                jobRegistry: this.jobRegistry,
                jobScope: {
                  clientId: jobClientId,
                  conversationScope: jobConversationScope,
                },
                executionKey:
                  typeof metaObj['dreamwalk/executionKey'] === 'string'
                    ? metaObj['dreamwalk/executionKey']
                    : undefined,
                sandbox: directSandbox,
                assertPathAllowed:
                  effectiveRoots.length > 0
                    ? (targetPath, opts) => {
                        this.store.assertPathInMountedRoots(null, targetPath, {
                          ...opts,
                          roots: effectiveRoots,
                        });
                      }
                    : explicitSandboxMode !== null && explicitSandboxMode !== 'unsandboxed'
                      ? (targetPath, opts) => {
                          this.store.assertPathInMountedRoots(null, targetPath, {
                            ...opts,
                            roots: [],
                            denyWhenEmpty: true,
                          });
                        }
                      : undefined,
                onFirstOutput: () => {
                  if (callCtx && callCtx.ttfbMs === null) callCtx.ttfbMs = performance.now() - callCtx.start;
                },
              });
            }
          }
        } else {
          result = await this._send(entry, method, { name: item.name, arguments: params.arguments ?? {} });
        }
        if (ledgerRecordId) {
          this.store.markSettled(ledgerRecordId, result?.isError === true ? 'tool_error' : 'succeeded');
        }
      } else {
        result = await this._send(entry, method, kind === 'resources' ? params : { ...params, name: item.name });
      }
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (ledgerRecordId) {
        const msg = errMsg(err);
        this.store.markUnknown(ledgerRecordId, /timed? ?out/i.test(msg) ? 'timeout' : 'transport_lost');
      }
      return jsonRpcError(id, typeof err?.code === 'number' ? err.code : -32603, errMsg(err));
    }
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    this.metrics?.close?.();
    const exits = [this.jobRegistry.close()];
    for (const entry of this.servers.values()) {
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
      }
      entry.connected = false;
      this._rejectAllPending(entry, new Error('Proxy manager closed'));
      if (entry.rl) {
        entry.rl.close();
        entry.rl = null;
      }
      const child = entry.child;
      if (entry.builtin || !child || child.exitCode !== null || child.signalCode !== null) continue;
      exits.push(
        new Promise(resolve => {
          const done = () => {
            clearTimeout(force);
            resolve();
          };
          const force = setTimeout(() => {
            safeTerminate(child, { force: true });
            resolve();
          }, 1500);
          force.unref?.();
          child.once('exit', done);
          if (!safeTerminate(child)) done();
        }),
      );
    }
    await Promise.all(exits);
    this.eventHub?.close?.();
    this.store?.close?.();
  }
}
