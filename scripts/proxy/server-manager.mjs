import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolveSpawnSpec, terminateChildProcess } from './spawn-spec.mjs';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export class DreamwalkServerManager {
  constructor({
    logger,
    version = '0.8.0',
    requestTimeoutMs = 300_000,
    reconnectDelayMs = 2000,
    maxReconnectAttempts = 5,
  } = {}) {
    this.logger = logger;
    this.version = version;
    this.requestTimeoutMs = requestTimeoutMs;
    this.reconnectDelayMs = reconnectDelayMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.servers = new Map();
    this.config = null;
    this._closed = false;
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
      entry.resources = caps?.resources ? await this._listOptional(entry, 'resources/list', 'resources') : [];
      entry.prompts = caps?.prompts ? await this._listOptional(entry, 'prompts/list', 'prompts') : [];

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
      return Array.isArray(res?.[key]) ? res[key] : [];
    } catch (err) {
      if (err?.code === -32601 || /not found|not supported|unsupported/i.test(String(err?.message ?? ''))) {
        return [];
      }
      return [];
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

  _resolveToolTarget(rawName) {
    if (typeof rawName !== 'string' || !rawName) {
      return { error: { code: -32602, message: 'Tool name is required' } };
    }

    // Prefer exact longest server-name prefix match (`${serverName}.${toolName}`).
    let bestPrefix = null;
    for (const [serverName, entry] of this.servers) {
      const prefix = `${serverName}.`;
      if (rawName.startsWith(prefix)) {
        if (!bestPrefix || serverName.length > bestPrefix.serverName.length) {
          bestPrefix = { serverName, entry, toolName: rawName.slice(prefix.length) };
        }
      }
    }
    if (bestPrefix) {
      if (!bestPrefix.entry.connected) {
        return { error: { code: -32000, message: `Server ${bestPrefix.serverName} is not connected` } };
      }
      return { entry: bestPrefix.entry, toolName: bestPrefix.toolName };
    }

    // Fallback: unique unprefixed match across connected servers.
    const matches = [];
    for (const entry of this.servers.values()) {
      if (!entry.connected) continue;
      if (Array.isArray(entry.tools) && entry.tools.some(t => t.name === rawName)) {
        matches.push(entry);
      }
    }
    if (matches.length === 1) {
      return { entry: matches[0], toolName: rawName };
    }
    if (matches.length > 1) {
      return { error: { code: -32602, message: `Ambiguous tool name: ${rawName}` } };
    }
    return { error: { code: -32601, message: `Tool not found: ${rawName}` } };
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
    this.logger?.rpcStart?.({ method, name: labelName, id });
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
      });
    }
  }

  async _dispatch(id, method, params) {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion:
            typeof params?.protocolVersion === 'string' && params.protocolVersion
              ? params.protocolVersion
              : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'dreamwalk-proxy', version: this.version },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      const tools = [];
      for (const [serverName, entry] of this.servers) {
        if (!entry.connected || !Array.isArray(entry.tools)) continue;
        for (const tool of entry.tools) {
          tools.push({ ...tool, name: `${serverName}.${tool.name}` });
        }
      }
      return { jsonrpc: '2.0', id, result: { tools } };
    }

    if (method === 'tools/call') {
      const target = this._resolveToolTarget(params?.name);
      if (target.error) {
        return { jsonrpc: '2.0', id, error: target.error };
      }
      try {
        const result = await this._send(target.entry, 'tools/call', {
          name: target.toolName,
          arguments: params?.arguments ?? {},
        });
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

    if (method === 'resources/list') {
      const resources = [];
      for (const entry of this.servers.values()) {
        if (!entry.connected || !Array.isArray(entry.resources)) continue;
        for (const resource of entry.resources) {
          resources.push(resource);
        }
      }
      return { jsonrpc: '2.0', id, result: { resources } };
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      const entry = [...this.servers.values()].find(
        s => s.connected && Array.isArray(s.resources) && s.resources.some(r => r.uri === uri),
      );
      if (!entry) {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Resource not found' } };
      }
      try {
        const result = await this._send(entry, 'resources/read', params ?? {});
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: typeof err?.code === 'number' ? err.code : -32603, message: err.message },
        };
      }
    }

    if (method === 'prompts/list') {
      const prompts = [];
      for (const [serverName, entry] of this.servers) {
        if (!entry.connected || !Array.isArray(entry.prompts)) continue;
        for (const prompt of entry.prompts) {
          prompts.push({ ...prompt, name: `${serverName}.${prompt.name}` });
        }
      }
      return { jsonrpc: '2.0', id, result: { prompts } };
    }

    if (method === 'prompts/get') {
      const rawName = params?.name;
      if (typeof rawName !== 'string' || !rawName) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Prompt name is required' } };
      }
      let target = null;
      for (const [serverName, entry] of this.servers) {
        const prefix = `${serverName}.`;
        if (rawName.startsWith(prefix) && entry.connected) {
          target = { entry, name: rawName.slice(prefix.length) };
          break;
        }
      }
      if (!target) {
        const matches = [...this.servers.values()].filter(
          s => s.connected && Array.isArray(s.prompts) && s.prompts.some(p => p.name === rawName),
        );
        if (matches.length === 1) target = { entry: matches[0], name: rawName };
        else if (matches.length > 1) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Ambiguous prompt name: ${rawName}` } };
        }
      }
      if (!target) {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Prompt not found' } };
      }
      try {
        const result = await this._send(target.entry, 'prompts/get', {
          ...(params ?? {}),
          name: target.name,
        });
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: typeof err?.code === 'number' ? err.code : -32603, message: err.message },
        };
      }
    }

    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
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
