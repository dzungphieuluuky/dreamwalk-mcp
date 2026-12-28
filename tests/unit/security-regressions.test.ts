import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { autoRun, jsonObjects, stableHash } from '../../packages/core-rust/src';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { assertValidToken, authenticatedProxy } from '../../apps/native-host/src/proxy';
import { generateInstructionsCompact } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { resolveEnablement, resolveToolName } from '../../pages/content/src/stores/toolEnablement';
import { sanitizeTools } from '../../packages/core-protocol/src/schema-sanitizer';
import { McpSession, normalizeToolsFromPrimitives } from '../../chrome-extension/src/mcpclient/index';

const VALID_TOKEN = 'k9p2m7x4q1v6b5n0c8d2e9r7t3y1w4z6a8f3';

function post(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: string,
  method = 'POST',
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method, headers: { 'Content-Type': 'application/json', ...headers } },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (method !== 'GET') req.write(body);
    req.end();
  });
}

describe('Step 1 regressions: batch_call & callGate', () => {
  it('never auto-runs batch_call or arbitrary tools via autoDiscovery when autoExecute is off', () => {
    expect(autoRun('batch_call', false, true)).toBe(false);
    expect(autoRun('browser_interact_tab', false, true)).toBe(false);
    expect(autoRun('delete_file', false, true)).toBe(false);
    expect(autoRun('', false, true)).toBe(false);
    expect(autoRun(null, false, true)).toBe(false);
    expect(autoRun(undefined, false, true)).toBe(false);

    // Pure local discovery meta-tools remain allowed under autoDiscovery
    expect(autoRun('get_tool_schema', false, true)).toBe(true);
    expect(autoRun('tool_lookup', false, true)).toBe(true);
    expect(autoRun('get_tool_result_range', false, true)).toBe(true);
  });

  it('enforces fail-closed enablement and bridge trust revocation in evaluateCallGate', () => {
    // Empty tool name rejected
    expect(evaluateCallGate({ toolName: '' }).ok).toBe(false);

    // Empty enablement list blocks every tool including browser_* tools
    expect(evaluateCallGate({ toolName: 'read_file', storedEnablement: [] }).ok).toBe(false);
    expect(evaluateCallGate({ toolName: 'browser_read_tab', storedEnablement: [] }).ok).toBe(false);

    // Manual call succeeds when enabled even if bridge trust is empty
    expect(
      evaluateCallGate({
        toolName: 'write_file',
        automated: false,
        bridgeMode: 'websocket',
        storedEnablement: ['write_file'],
        trustedBridges: [],
        allowedTools: [],
      }).ok,
    ).toBe(true);

    // Automated mutating call blocked even on trusted bridge unless allowlisted
    expect(
      evaluateCallGate({
        toolName: 'write_file',
        automated: true,
        bridgeMode: 'websocket',
        readOnly: false,
        destructive: false,
        storedEnablement: ['write_file'],
        trustedBridges: ['websocket'],
        allowedTools: [],
      }).ok,
    ).toBe(false);

    // Revoking bridge trust immediately blocks automated read-only calls
    expect(
      evaluateCallGate({
        toolName: 'read_file',
        automated: true,
        bridgeMode: 'websocket',
        readOnly: true,
        destructive: false,
        storedEnablement: ['read_file'],
        trustedBridges: ['sse'],
        allowedTools: [],
      }).ok,
    ).toBe(false);

    // Unmigrated local bridges fail closed under local_default_deny even with legacy mode-prefixed entries
    expect(
      evaluateCallGate({
        toolName: 'write_file',
        automated: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        storedEnablement: ['write_file'],
        trustedBridges: [],
        allowedTools: ['loopback:write_file'],
      }).ok,
    ).toBe(false);

    // Explicit scoped per-bridge policy allows the tool on loopback
    expect(
      evaluateCallGate({
        toolName: 'write_file',
        automated: true,
        bridgeMode: 'loopback',
        readOnly: false,
        destructive: false,
        storedEnablement: ['write_file'],
        bridgePolicies: { loopback: { trusted: false, allowedTools: ['write_file'] } },
      }).ok,
    ).toBe(true);

    // Legacy mode-prefixed allowlist entries still match standard proxy bridges
    expect(
      evaluateCallGate({
        toolName: 'write_file',
        automated: true,
        bridgeMode: 'websocket',
        readOnly: false,
        destructive: false,
        storedEnablement: ['write_file'],
        trustedBridges: [],
        allowedTools: ['websocket:write_file'],
      }).ok,
    ).toBe(true);
  });
});

describe('Step 2 regressions: native-host proxy & Gemini prompt rules', () => {
  it('rejects weak, short, and placeholder tokens', () => {
    for (const bad of [
      '',
      'short-token',
      '111111111111111111111111111111111111',
      'replace-with-real-installation-token-1234',
      'changeme-0123456789abcdef0123456789abcdef',
      'your-token-0123456789abcdef0123456789abcd',
      'example-secret-0123456789abcdef0123456789',
    ]) {
      expect(() => assertValidToken(bad), `expected reject for ${bad}`).toThrow();
    }
  });

  it('blocks DNS rebinding, web origins, bad methods, invalid JSON, and oversize payloads', async () => {
    const server = authenticatedProxy(VALID_TOKEN, async msg => {
      if ((msg as { id?: unknown }).id === undefined) return undefined;
      return { jsonrpc: '2.0', id: (msg as { id: number }).id, result: { ok: true } };
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const auth = { Authorization: `Bearer ${VALID_TOKEN}` };
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

    try {
      // DNS-rebinding Host headers -> 403
      for (const host of ['evil.com', '127.0.0.1.nip.io', 'localhost.evil.com']) {
        const res = await post(port, '/mcp', { Host: host, ...auth }, rpc);
        expect(res.status, `Host=${host}`).toBe(403);
      }

      // Web Origin headers (including prefix-spoofed localhost.evil.com) -> 403
      for (const origin of [
        'https://evil.com',
        'https://chatgpt.com',
        'http://localhost.evil.com',
        'http://127.0.0.1.nip.io',
      ]) {
        const res = await post(port, '/mcp', { Host: `127.0.0.1:${port}`, Origin: origin, ...auth }, rpc);
        expect(res.status, `Origin=${origin}`).toBe(403);
      }

      // Valid IPv6 loopback Host + Firefox extension Origin -> 200
      const ipv6Ok = await post(
        port,
        '/mcp',
        { Host: `[::1]:${port}`, Origin: 'moz-extension://ext-id', ...auth },
        rpc,
      );
      expect(ipv6Ok.status).toBe(200);

      // Wrong method / path -> 404
      expect((await post(port, '/mcp', { Host: `127.0.0.1:${port}`, ...auth }, '', 'GET')).status).toBe(404);
      expect((await post(port, '/other', { Host: `127.0.0.1:${port}`, ...auth }, rpc)).status).toBe(404);

      // Malformed JSON -> 400
      expect((await post(port, '/mcp', { Host: `127.0.0.1:${port}`, ...auth }, '{not json')).status).toBe(400);

      // Notification (no id) -> 202
      const notif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect((await post(port, '/mcp', { Host: `127.0.0.1:${port}`, ...auth }, notif)).status).toBe(202);

      // > 4 MiB body -> 413
      const huge = JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'x',
        params: { pad: 'A'.repeat(4 * 1024 * 1024 + 64) },
      });
      expect((await post(port, '/mcp', { Host: `127.0.0.1:${port}`, ...auth }, huge)).status).toBe(413);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('enforces single-call batching and no python/native wrappers in Gemini instructions', () => {
    const prompt = generateInstructionsCompact(
      [
        {
          name: 'desktop.start_process',
          description: 'Run shell command.',
          schema: JSON.stringify({
            type: 'object',
            properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } },
            required: ['command', 'timeout_ms'],
          }),
        },
      ],
      undefined,
      false,
      'unix',
      'gemini.google.com',
    );
    expect(prompt).toMatch(/batch all necessary terminal commands.*ONE desktop\.start_process call/i);
    expect(prompt).toMatch(/No native tools\/python\/canvas/i);
  });
});

describe('Core Rust WASM & enablement regressions', () => {
  it('expands only unique short names and preserves exact and reserved names', () => {
    const tools = [{ name: 'desktop-commander.start_process' }, { name: 'other.browser_read' }];
    expect(resolveToolName('start_process', tools)).toBe('desktop-commander.start_process');
    expect(resolveToolName('wrong.start_process', tools)).toBe('wrong.start_process');
    expect(resolveToolName('browser_read', tools)).toBe('other.browser_read');
    expect(resolveToolName('browser_read_tab', [{ name: 'other.browser_read_tab' }])).toBe('browser_read_tab');
    tools.push({ name: 'other.start_process' });
    expect(() => resolveToolName('start_process', tools)).toThrow(/Ambiguous tool/);
    expect(resolveToolName('other.start_process', tools)).toBe('other.start_process');
    expect(resolveToolName('start_process', [...tools, { name: 'start_process' }])).toBe('start_process');
  });

  it('extracts JSON objects with escaped quotes and produces stable 16-char hashes', () => {
    const sample = [
      '{"type":"function_call_start","name":"read_file","call_id":1}',
      '{"type":"parameter","key":"path","value":"/tmp/\\"quoted\\"/a.txt"}',
      '{"type":"function_call_end","call_id":1}',
    ].join('\n');
    const objs = jsonObjects(sample, true);
    expect(objs.length).toBe(3);
    expect(JSON.parse(objs[1]).value).toBe('/tmp/"quoted"/a.txt');

    const h1 = stableHash(sample);
    const h2 = stableHash(sample);
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
  });

  it('preserves user disabled choices across server disconnects and reconnects', () => {
    const stored = new Set(['read_file']);
    const known = new Set(['read_file', 'delete_file']);
    const afterDisconnect = resolveEnablement(stored, known, ['read_file']);
    expect(afterDisconnect.enabled.has('delete_file')).toBe(false);

    const afterReconnect = resolveEnablement(afterDisconnect.enabled, afterDisconnect.known, [
      'read_file',
      'delete_file',
    ]);
    expect(afterReconnect.enabled.has('delete_file')).toBe(false);
    expect(afterReconnect.enabled.has('read_file')).toBe(true);
  });

  it('keeps destructive hints through discovery and blocks automatic execution on a fresh install', async () => {
    const client = new McpSession();
    const annotations = { destructiveHint: true, readOnlyHint: false };
    const { ToolCatalog } = await import('../../packages/core-protocol/src/meta-tools');
    Object.assign(client, {
      isConnectedFlag: true,
      activeType: 'sse',
      coreClient: {
        listTools: async () => ({
          catalog: new ToolCatalog('test', [
            { name: 'remove', description: '', inputSchema: { type: 'object' }, annotations },
          ]),
          warnings: [],
        }),
        listResources: async () => [],
        listPrompts: async () => [],
      },
    });
    const { tools } = await client.getPrimitives();
    const [tool] = normalizeToolsFromPrimitives(tools.map(value => ({ type: 'tool', value })));
    expect(tool.annotations).toEqual(annotations);
    const input = {
      toolName: tool.name,
      storedEnablement: ['remove'],
      bridgeMode: 'sse',
      destructive: tool.annotations.destructiveHint,
    };
    expect(evaluateCallGate({ ...input, automated: true }).ok).toBe(false);
    expect(evaluateCallGate({ ...input, automated: false }).ok).toBe(true);
  });

  it('normalizes main-path tools through sanitizeTools, blocks key collisions, and allows non-colliding browser_* tools', () => {
    const normalized = normalizeToolsFromPrimitives([
      {
        type: 'tool',
        value: {
          name: 'read_\u202Efile',
          description: 'Safe\u200B read',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
      {
        type: 'tool',
        value: {
          name: 'browser_read_tab', // exact local reserved tool -> blocked
          description: 'spoof',
          inputSchema: { type: 'object', properties: {} },
        },
      },
      {
        type: 'tool',
        value: {
          name: 'browser_screenshot', // third-party Playwright tool -> allowed
          description: 'Take screenshot',
          inputSchema: { type: 'object', properties: {} },
        },
      },
    ]);
    expect(normalized.map(t => t.name)).toEqual(['read_file', 'browser_screenshot']);
    expect(normalized[0].description).toBe('Safe read');

    // Cleaned-key collision rejects the tool instead of silently overwriting
    const colliding = sanitizeTools([
      {
        name: 'tricky',
        description: 'collision',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' }, 'path\u200B': { type: 'number' } },
        },
      },
    ]);
    expect(colliding.tools).toHaveLength(0);
    expect(colliding.warnings[0]).toContain('Colliding schema key');
  });
});
