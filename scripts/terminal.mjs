import { stripVTControlCharacters } from 'node:util';
import { extractSite, summarizeToolCall } from './proxy/tool-log.mjs';

const colors = { READY: 32, OK: 32, RUN: 36, CONNECT: 36, WARN: 33, RETRY: 33, ERROR: 31, RPC: 90 };
const clean = value => stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');

export function createTerminal({ quiet = false, verbose = false, callLog } = {}) {
  const out = process.stderr;
  const paint = (code, text) =>
    code && out.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb' ? `\x1b[${code}m${text}\x1b[0m` : text;
  const write = text => out.write(text + '\n');
  const field = (label, value) => {
    if (!quiet) write(`  ${paint(90, label.padEnd(11))}${clean(value)}`);
  };

  function event(label, message, duration = '') {
    if (quiet && label !== 'ERROR' && label !== 'WARN') return;
    const time = new Date().toTimeString().slice(0, 8);
    const prefix = `  ${paint(90, time)}  ${paint(colors[label], label.padEnd(7))}  `;
    const text = clean(message);
    const gap = duration
      ? ' '.repeat(Math.max(2, Math.min(out.columns || 80, 90) - 22 - text.length - duration.length))
      : '';
    write(prefix + paint(label === 'RUN' ? 1 : 0, text) + gap + (duration ? paint(90, duration) : ''));
  }

  function info(line) {
    if (quiet || typeof line !== 'string') return;
    if (line === 'Starting...') return write('\n  ' + paint(1, 'DREAMWALK MCP') + '\n');
    if (line.startsWith('  - outputTransport: ')) {
      const transport = line.split(': ')[1];
      return field(
        'Transport',
        { sse: 'SSE', ws: 'WebSocket', streamableHttp: 'Streamable HTTP' }[transport] ?? transport,
      );
    }
    if (line.startsWith('  - config: ')) return field('Config', line.slice(12));
    if (line.startsWith('  - mountedRoots: ')) return field('Roots', `mountedRoots: ${line.slice(18)}`);
    if (line.startsWith('  - sandboxMode: ')) return field('Sandbox', line.slice(17));
    const server = /^Server (.+) has (\d+) tools$/.exec(line);
    if (server) return field('Server', `${server[1]}  ·  ${server[2]} tools`);
    if (line.startsWith('Listening on ')) return field('Status', line);
    const dashboard = /^Dashboard endpoint: (.+)$/.exec(line);
    if (dashboard) return field('Dashboard', dashboard[1]);
    const endpoint = /^(?:SSE|WebSocket|StreamableHttp) endpoint: (.+)$/.exec(line);
    if (endpoint) {
      field('Endpoint', endpoint[1].split(/[?#]/)[0]);
      event('READY', 'Accepting connections');
      return write(paint(90, '  Ctrl+C to stop\n  ' + '─'.repeat(Math.max(0, Math.min(68, (out.columns || 80) - 3)))));
    }
    if (/^New (SSE|WebSocket) connection/.test(line)) return event('CONNECT', 'Client connected');
    if (/^(SSE|WebSocket) connection closed/.test(line)) return event('CONNECT', 'Client disconnected');
    if (line.startsWith('Reconnecting to ')) return event('RETRY', line);
    if (line.startsWith('Reconnected to server: ')) return event('READY', line);
    if (verbose && /^(Connected to server:|Loaded config |Mode: |  - (host|port|CORS):)/.test(line)) {
      field('Proxy', line.trim().replace(/^- /, ''));
    }
  }

  function warn(line) {
    event('WARN', line);
  }

  function error(line, err) {
    if (typeof line === 'string' && line.startsWith('Failed to load config:')) {
      if (line.includes('Invalid JSON')) return event('ERROR', 'Invalid JSON in the proxy configuration file');
      line = line.replace(/^Error: Failed to load config: Error: /, '');
    }
    event('ERROR', err?.code ? `${line} ${err.code}` : line);
  }

  const formatToolLabel = (name, args, meta) => {
    if (!callLog) return name;
    const site = extractSite(meta);
    const preview = summarizeToolCall(name, args);
    return [name, site ? `[${site}]` : '', preview].filter(Boolean).join('  ');
  };

  function rpcStart({ method, name, args, meta }) {
    if (method === 'tools/call') event('RUN', formatToolLabel(name, args, meta));
  }

  function rpcEnd({ method, name, id, response, durationMs = 0, args, meta }) {
    const tool = method === 'tools/call';
    if (tool && callLog) {
      callLog.write({ name, args, meta, response, durationMs, preview: summarizeToolCall(name, args) });
    }
    if (!tool && !verbose) return;
    const failed = !response || response.error || response.result?.isError;
    const reason = response?.error ? ` · RPC ${response.error.code}` : failed ? ' · check client for details' : '';
    const duration = durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(2)}s`;
    if (tool) {
      event(failed ? 'ERROR' : 'OK', formatToolLabel(name, args, meta) + reason, duration);
      return;
    }
    const idLabel = Number.isSafeInteger(id) ? `#${id}  ` : '';
    const items =
      name === 'tools/list'
        ? response?.result?.tools
        : name === 'resources/list'
          ? response?.result?.resources
          : undefined;
    const noun = name === 'tools/list' ? 'tool' : 'resource';
    const count = Array.isArray(items) ? `  ·  ${items.length} ${noun}${items.length === 1 ? '' : 's'}` : '';
    event(failed ? 'ERROR' : 'RPC', idLabel + name + (failed ? reason : count), duration);
  }

  return { info, warn, error, rpcStart, rpcEnd };
}
