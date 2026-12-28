import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { BUILTIN_TOOLS, executeBuiltinTool } from './builtin-tools.mjs';
import { resolveSpawnSpec, terminateChildProcess } from './spawn-spec.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const RTK_VERSION_RE = /^rtk\s+\d+/i;
const MAX_RTK_PROBE_BYTES = 256;

export function probeRtkAvailable({
  timeoutMs = 1500,
  env = process.env,
  platform = process.platform,
} = {}) {
  let spec;
  try {
    spec = resolveSpawnSpec('rtk', ['--version'], { env, platform });
  } catch {
    return Promise.resolve(false);
  }

  return new Promise(resolve => {
    let settled = false;
    let out = '';
    let child;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        terminateChildProcess(child, { platform, force: true });
      } catch {
        // ignore
      }
      finish(false);
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawn(spec.command, spec.args, {
        env,
        windowsHide: true,
        ...spec.options,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(false);
      return;
    }

    child.stdout?.on('data', chunk => {
      if (out.length < MAX_RTK_PROBE_BYTES) {
        out += chunk.toString('utf8').slice(0, MAX_RTK_PROBE_BYTES - out.length);
      }
    });
    child.once('error', () => finish(false));
    child.once('close', (code, signal) => {
      finish(code === 0 && signal === null && RTK_VERSION_RE.test(out.trim()));
    });
  });
}

export class DreamwalkServerManager {
  constructor({
    logger,
    version = '0.9.4',
    hostOs = process.platform === 'win32' ? 'windows' : 'unix',
    rtkAvailable = false,
    requestTimeoutMs = 300_000,
    reconnectDelayMs = 2000,
    maxReconnectAttempts = 5,
    builtinTools = false,
  } = {}) {
    this.logger = logger;
    this.version = version;
    this.hostOs = hostOs === 'windows' ? 'windows' : 'unix';
    this.rtkAvailable = rtkAvailable === true;
    this.requestTimeoutMs = requestTimeoutMs;
    this.reconnectDelayMs = reconnectDelayMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.builtinTools = builtinTools;
    this.servers = new Map();
    this.config = null;
    this._closed = false;
    if (this.builtinTools) {
      this._registerBuiltinServer(false);
    }
  }

  _registerBuiltinServer(log = true) {
    if (this.servers.has('dreamwalk')) return;
    this.servers.set('dreamwalk', {
      name: 'dreamwalk',
      builtin: true,
      connected: true,
      tools: BUILTIN_TOOLS,
      resources: [],
      prompts: [],
      handler: executeBuiltinTool,
      pending: new Map(),
      child: null,
      rl: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
    });
    if (log) {
      this.logger?.info?.(`Server dreamwalk has ${BUILTIN_TOOLS.length} tools`);
    }
  }

  async loadConfig(configPath) {
    const raw = await readFile(configPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Invalid JSON in the proxy configuration file');
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !parsed.mcpServers ||
      typeof parsed.mcpServers !== 'object' ||
      Array.isArray(parsed.mcpServers)
    ) {
      throw new Error('Invalid proxy configuration: missing or non-object mcpServers');
    }
    this.config = parsed;
    this.logger?.info?.(`Loaded config ${configPath}`);
  }

  async startAll(mcpServers = this.config?.mcpServers ?? {}) {
    if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
      throw new Error('Invalid mcpServers configuration');
    }
    const hasExplicitDreamwalk = Object.prototype.hasOwnProperty.call(mcpServers, 'dreamwalk');
    if (hasExplicitDreamwalk) {
      const existing = this.servers.get('dreamwalk');
      if (existing?.builtin) {
        this.servers.delete('dreamwalk');
      }
    } else if (this.builtinTools) {
      const existing = this.servers.get('dreamwalk');
      if (!existing) {
        this._registerBuiltinServer(true);
      } else if (existing.builtin) {
        this.logger?.info?.(`Server dreamwalk has ${BUILTIN_TOOLS.length} tools`);
      }
    }
    const entries = Object.entries(mcpServers);
    await Promise.all(
      entries.map(async ([name, config]) => {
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
        await this._connectServer(entry, false);
      }),
    );
  }

  async _connectServer(entry, isReconnect) {
    if (this._closed) return;
    const { name, config } = entry;
    if (!config || typeof config.command !== 'string' || !config.command) {
      this.logger?.error?.(`Server ${name} is missing a command`);
      return;
    }

    const args = Array.isArray(config.args) ? config.args.map(String) : [];
    const env = config.env && typeof config.env === 'object' ? { ...process.env, ...config.env } : process.env;
    const cwd = typeof config.cwd === 'string' ? config.cwd : undefined;

    let child;
    try {
      const spec = resolveSpawnSpec(config.command, args, { env, cwd });
      child = spawn(spec.command, spec.args, {
        env,
        cwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        ...spec.options,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.logger?.error?.(`Failed to start server ${name}`, err);
      this._scheduleReconnect(entry);
      return;
    }

    entry.child = child;
    entry.connected = false;

    const rl = createInterface({ input: child.stdout });
    entry.rl = rl;

    // Drain stderr without echoing raw child output or potential secrets.
    child.stderr?.on('data', () => {});
    child.stdin?.on('error', () => {});

    rl.on('line', line => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      const pending = entry.pending.get(message.id);
      if (!pending) return;
      entry.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const err = new Error(String(message.error.message || 'MCP server error'));
        if (typeof message.error.code === 'number') err.code = message.error.code;
        pending.reject(err);
      } else {
        pending.resolve(message.result);
      }
    });

    const handleDisconnect = () => {
      if (entry.child !== child) return;
      entry.connected = false;
      this._rejectAllPending(entry, new Error(`Server ${name} disconnected`));
      if (entry.rl === rl) {
        rl.close();
        entry.rl = null;
      }
      if (!this._closed) {
        this._scheduleReconnect(entry);
      }
    };

    child.once('error', err => {
      if (entry.child === child) {
        this.logger?.error?.(`Failed to start server ${name}`, err);
      }
      handleDisconnect();
    });
    child.once('exit', () => handleDisconnect());

    try {
      const initRes = await this._send(entry, 'initialize', {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dreamwalk-proxy', version: this.version },
      });
      await this._notify(entry, 'notifications/initialized', {});

      const toolsRes = await this._send(entry, 'tools/list', {});
      entry.tools = Array.isArray(toolsRes?.tools) ? toolsRes.tools : [];

      const caps = initRes?.capabilities;
      entry.capabilities = caps && typeof caps === 'object' ? caps : {};
      const resourcesRes = caps?.resources
        ? await this._listOptional(entry, 'resources/list', 'resources')
        : { status: 'unsupported', items: [] };
      const promptsRes = caps?.prompts
        ? await this._listOptional(entry, 'prompts/list', 'prompts')
        : { status: 'unsupported', items: [] };
      entry.resources = resourcesRes.items;
      entry.prompts = promptsRes.items;
      entry.discoveryStatus = {
        resources: resourcesRes.status,
        prompts: promptsRes.status,
      };

      if (this._closed || entry.child !== child) return;
      entry.connected = true;
      entry.reconnectAttempts = 0;

      if (isReconnect) {
        this.logger?.info?.(`Reconnected to server: ${name}`);
      } else {
        this.logger?.info?.(`Connected to server: ${name}`);
        this.logger?.info?.(`Server ${name} has ${entry.tools.length} tools`);
      }
    } catch (err) {
      entry.connected = false;
      this._rejectAllPending(entry, err instanceof Error ? err : new Error(String(err)));
      try {
        terminateChildProcess(child);
      } catch {
        // ignore
      }
      if (!this._closed && entry.child === child) {
        this.logger?.error?.(`Failed to initialize server ${name}`);
        this._scheduleReconnect(entry);
      }
    }
  }

  async _listOptional(entry, method, key) {
    try {
      const res = await this._send(entry, method, {});
      if (!Array.isArray(res?.[key])) {
        this.logger?.warn?.(`Server ${entry.name} returned non-array ${key} for ${method}`);
        return { status: 'failed', items: [], error: `Invalid ${key} response` };
      }
      return { status: 'ok', items: res[key] };
    } catch (err) {
      if (err?.code === -32601 || /not found|not supported|unsupported/i.test(String(err?.message ?? ''))) {
        return { status: 'unsupported', items: [] };
      }
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.warn?.(`Server ${entry.name} failed ${method}: ${message}`);
      return { status: 'failed', items: [], error: message };
    }
  }

  _scheduleReconnect(entry) {
    if (this._closed || entry.reconnectTimer) return;
    if (entry.reconnectAttempts >= this.maxReconnectAttempts) return;
    entry.reconnectAttempts += 1;
    const delay = this.reconnectDelayMs * Math.min(2 ** (entry.reconnectAttempts - 1), 16);
    this.logger?.info?.(`Reconnecting to ${entry.name}`);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (!this._closed) {
        void this._connectServer(entry, true);
      }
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

  _notify(entry, method, params) {
    const child = entry.child;
    if (!child || child.exitCode !== null || child.killed || !child.stdin?.writable) {
      return Promise.resolve();
    }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    return Promise.resolve();
  }

  _send(entry, method, params) {
    const child = entry.child;
    if (!child || child.exitCode !== null || child.killed || !child.stdin?.writable) {
      return Promise.reject(new Error(`Server ${entry.name} is not connected`));
    }
    const id = ++entry.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (entry.pending.delete(id)) {
          reject(new Error(`Request timed out after ${this.requestTimeoutMs}ms`));
        }
      }, this.requestTimeoutMs);
      entry.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        entry.pending.delete(id);
        reject(err);
      }
    });
  }

  // Build from the current catalog so reconnects and built-in overrides cannot leave stale routes.
  _routes(kind) {
    const routes = new Map();
    for (const [provider, entry] of this.servers) {
      if (!entry.connected || !Array.isArray(entry[kind])) continue;
      for (const item of entry[kind]) {
        const member = kind === 'resources' ? item?.uri : item?.name;
        if (typeof member !== 'string' || !member) continue;
        const key = kind === 'resources' ? member : `${provider}.${member}`;
        // A null route reserves the ambiguous key against both exact and short-name lookup.
        routes.set(key, routes.has(key) ? null : { entry, provider, item });
      }
    }
    return routes;
  }

  async handleRequest(request) {
    if (!request || typeof request !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = request;
    if (id === undefined) return undefined;
    if (typeof method !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
    }

    const isTool = method === 'tools/call';
    const labelName = isTool && typeof params?.name === 'string' ? params.name : method;
    const toolArgs = isTool ? params?.arguments : undefined;
    const toolMeta = isTool ? params?._meta : undefined;
    this.logger?.rpcStart?.({ method, name: labelName, id, args: toolArgs, meta: toolMeta });
    const start = performance.now();
    let response;
    try {
      response = await this._dispatch(id, method, params);
      return response;
    } finally {
      this.logger?.rpcEnd?.({
        method,
        name: labelName,
        id,
        response,
        durationMs: performance.now() - start,
        args: toolArgs,
        meta: toolMeta,
      });
    }
  }

  async _dispatch(id, method, params) {
    if (method === 'initialize') {
      let hasResources = false;
      let hasPrompts = false;
      for (const entry of this.servers.values()) {
        if (!entry.connected) continue;
        if (
          entry.capabilities?.resources ||
          entry.discoveryStatus?.resources === 'ok' ||
          (Array.isArray(entry.resources) && entry.resources.length > 0)
        ) {
          hasResources = true;
        }
        if (
          entry.capabilities?.prompts ||
          entry.discoveryStatus?.prompts === 'ok' ||
          (Array.isArray(entry.prompts) && entry.prompts.length > 0)
        ) {
          hasPrompts = true;
        }
      }
      const capabilities = {
        tools: {},
        ...(hasResources ? { resources: {} } : {}),
        ...(hasPrompts ? { prompts: {} } : {}),
      };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion:
            typeof params?.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : DEFAULT_PROTOCOL_VERSION,
          capabilities,
          serverInfo: {
            name: 'dreamwalk-proxy',
            version: this.version,
            hostOs: this.hostOs,
            ...(this.rtkAvailable ? { rtkAvailable: true } : {}),
          },
          _meta: {
            'dreamwalk/platform': this.hostOs,
            ...(this.rtkAvailable ? { 'dreamwalk/rtk': true } : {}),
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    const [kind] = method.split('/');
    if (method === 'tools/list' || method === 'prompts/list' || method === 'resources/list') {
      const items = [];
      for (const [key, route] of this._routes(kind)) {
        if (!route) continue;
        const { item, provider } = route;
        if (kind === 'resources') items.push(item);
        else if (kind === 'prompts') items.push({ ...item, name: key });
        else items.push({ ...item, name: key, _meta: { ...item._meta, 'dreamwalk/provider': provider } });
      }
      return { jsonrpc: '2.0', id, result: { [kind]: items } };
    }

    if (method !== 'tools/call' && method !== 'prompts/get' && method !== 'resources/read') {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }

    const key = kind === 'resources' ? params?.uri : params?.name;
    const label = kind === 'resources' ? 'Resource URI' : kind === 'tools' ? 'Tool name' : 'Prompt name';
    if (typeof key !== 'string' || !key) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `${label} is required` } };
    }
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
    if (target === null) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Ambiguous ${label.toLowerCase()}: ${key}` } };
    }
    if (!target) {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `${label} not found: ${key}` } };
    }
    const { entry, item } = target;
    try {
      let result;
      if (kind === 'tools') {
        const args = params.arguments ?? {};
        result = entry.builtin
          ? await entry.handler(item.name, args)
          : await this._send(entry, method, { name: item.name, arguments: args });
      } else {
        result = await this._send(entry, method, kind === 'resources' ? params : { ...params, name: item.name });
      }
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: typeof err?.code === 'number' ? err.code : -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  async close() {
    if (this._closed) return;
    this._closed = true;

    const exits = [];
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
      if (entry.builtin) continue;
      const child = entry.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        exits.push(
          new Promise(resolve => {
            const done = () => {
              clearTimeout(force);
              resolve();
            };
            const force = setTimeout(() => {
              try {
                terminateChildProcess(child, { force: true });
              } catch {
                // ignore
              }
              resolve();
            }, 1500);
            force.unref?.();
            child.once('exit', done);
            try {
              terminateChildProcess(child);
            } catch {
              done();
            }
          }),
        );
      }
    }
    await Promise.all(exits);
  }
}
