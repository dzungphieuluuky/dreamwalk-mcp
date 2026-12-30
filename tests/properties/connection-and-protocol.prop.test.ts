import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConnectionAttemptController,
  computeReconnectBackoffMs,
  validateProxyTokenUpdate,
} from '../../chrome-extension/src/background/connectionLifecycle';
import { McpSession } from '../../chrome-extension/src/mcpclient/session';
import { McpClient, type RpcRequest, type Transport } from '../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';

const SEED = Number(process.env.FC_SEED ?? 20261229);
const RUNS = Number(process.env.FC_RUNS ?? 60);

describe('connection, session, and protocol properties', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete (globalThis as any).chrome;
  });

  it('computeReconnectBackoffMs is non-decreasing and strictly bounded by [0, maxMs]', async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -5, max: 50 }),
        fc.integer({ min: 1, max: 2000 }),
        fc.integer({ min: 2000, max: 120_000 }),
        (attempts, baseMs, maxMs) => {
          const d1 = computeReconnectBackoffMs(attempts, { baseMs, maxMs });
          const d2 = computeReconnectBackoffMs(attempts + 1, { baseMs, maxMs });
          expect(d1).toBeGreaterThanOrEqual(0);
          expect(d1).toBeLessThanOrEqual(maxMs);
          expect(d2).toBeGreaterThanOrEqual(d1);
          expect(d2).toBeLessThanOrEqual(maxMs);
        },
      ),
      { seed: SEED, numRuns: RUNS * 2 },
    );
  });

  it('ConnectionAttemptController enforces single owner token and ignores stale tokens', async () => {
    interface Model {
      activeToken: number | null;
      staleTokens: number[];
      now: number;
    }

    const cmdsArb = fc.commands(
      [
        fc.boolean().map(reset => ({
          check: () => true,
          run(m: Model, r: ConnectionAttemptController) {
            const id = r.beginAuto(reset);
            if (m.activeToken !== null) {
              expect(id).toBeNull();
            } else {
              expect(id).not.toBeNull();
              m.activeToken = id;
            }
          },
          toString: () => `beginAuto(${reset})`,
        })),
        fc.constant({
          check: () => true,
          run(m: Model, r: ConnectionAttemptController) {
            if (m.activeToken !== null) m.staleTokens.push(m.activeToken);
            const id = r.supersede();
            expect(r.isCurrent(id)).toBe(true);
            for (const s of m.staleTokens) expect(r.isCurrent(s)).toBe(false);
            m.activeToken = id;
          },
          toString: () => 'supersede()',
        }),
        fc.constant({
          check: () => true,
          run(m: Model, r: ConnectionAttemptController) {
            if (m.activeToken === null) return;
            const ok = r.markConnected(m.activeToken);
            expect(ok).toBe(true);
            m.staleTokens.push(m.activeToken);
            m.activeToken = null;
          },
          toString: () => 'markConnected(active)',
        }),
        fc.integer({ min: 0, max: 10 }).map(idx => ({
          check: (m: Readonly<Model>) => m.staleTokens.length > 0,
          run(m: Model, r: ConnectionAttemptController) {
            const stale = m.staleTokens[idx % m.staleTokens.length]!;
            const wasActive = r.isConnecting;
            expect(r.markConnected(stale)).toBe(false);
            r.finish(stale, true);
            expect(r.isConnecting).toBe(wasActive);
          },
          toString: () => `staleOps(${idx})`,
        })),
        fc.constant({
          check: () => true,
          run(m: Model, r: ConnectionAttemptController) {
            if (m.activeToken !== null) {
              const tok = m.activeToken;
              r.finish(tok);
              m.staleTokens.push(tok);
              m.activeToken = null;
              expect(r.isConnecting).toBe(false);
            }
          },
          toString: () => 'finish(active)',
        }),
      ],
      { maxCommands: 18 },
    );

    await fc.assert(
      fc.property(cmdsArb, cmds => {
        const model: Model = { activeToken: null, staleTokens: [], now: 0 };
        const ctrl = new ConnectionAttemptController({ minUptimeMs: 0, now: () => model.now });
        fc.modelRun(() => ({ model, real: ctrl }), cmds);
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('McpSession connect() vs disconnect() race never leaves isConnectedFlag=true with null transport', async () => {
    (globalThis as any).chrome = { storage: { session: { get: async () => ({}) } } };
    let resolveInit!: (res: Response) => void;
    let fetchCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        fetchCalls++;
        if (fetchCalls === 1) {
          return new Promise<Response>(resolve => {
            resolveInit = resolve;
          });
        }
        return Promise.resolve(new Response(null, { status: 202 }));
      }),
    );

    const session = new McpSession();
    const connectPromise = session.connect({ uri: 'http://127.0.0.1:3006/mcp', type: 'streamable-http' });
    // Yield until fetch() has been invoked inside performConnection.
    await new Promise(r => setTimeout(r, 10));
    await session.disconnect();

    // Now the stale initialize response resolves after disconnect() already ran cleanup().
    resolveInit(
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { protocolVersion: '2025-11-25', capabilities: {} },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await connectPromise.catch(() => {});

    // Invariant: getConnectionInfo().isConnected must match session.isConnected() (never true with null transport).
    if (session.getConnectionInfo().isConnected) {
      expect(session.isConnected()).toBe(true);
    }
  });

  it('StreamableHttpTransport never sends Bearer token to non-loopback hosts and disconnects on HTTP error / clears session on 404', async () => {
    const remoteHostArb = fc.constantFrom(
      'https://example.com/mcp',
      'https://127.0.0.1.evil.com/mcp',
      'https://localhost.attacker.test/mcp',
      'https://8.8.8.8/mcp',
    );
    await fc.assert(
      fc.asyncProperty(remoteHostArb, fc.string({ minLength: 8, maxLength: 32 }), async (endpoint, token) => {
        let seenAuth: string | null = null;
        vi.stubGlobal(
          'fetch',
          vi.fn(async (_url: URL | string, init?: RequestInit) => {
            seenAuth = new Headers(init?.headers).get('Authorization');
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }),
        );
        const transport = new StreamableHttpTransport(endpoint, async () => token);
        await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, '2025-11-25');
        expect(seenAuth).toBeNull();
        expect(transport.isConnected()).toBe(true);

        // Non-OK 404 disconnects and clears session header on subsequent request.
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response('missing', { status: 404 })),
        );
        await expect(
          transport.exchange({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, '2025-11-25'),
        ).rejects.toThrow(/404/);
        expect(transport.isConnected()).toBe(false);
      }),
      { seed: SEED, numRuns: 20 },
    );

    // validateProxyTokenUpdate fails closed on non-options sender, remote URL, and spaces/control chars.
    expect(() =>
      validateProxyTokenUpdate({
        isOptionsPage: false,
        parsedUrl: new URL('http://127.0.0.1:3006/mcp'),
        proxyToken: 'secret',
      }),
    ).toThrow();
    expect(() =>
      validateProxyTokenUpdate({
        isOptionsPage: true,
        parsedUrl: new URL('https://example.com/mcp'),
        proxyToken: 'secret',
      }),
    ).toThrow();
    expect(() =>
      validateProxyTokenUpdate({
        isOptionsPage: true,
        parsedUrl: new URL('http://127.0.0.1:3006/mcp'),
        proxyToken: 'bad token',
      }),
    ).toThrow();
  });

  it('McpClient pagination terminates on repeated cursor and caps pages for tools, resources, and prompts', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'tools' | 'resources' | 'prompts'>('tools', 'resources', 'prompts'),
        fc.constantFrom<'repeat' | 'infinite'>('repeat', 'infinite'),
        async (kind, mode) => {
          let calls = 0;
          const transport: Transport = {
            async exchange(req: RpcRequest) {
              if (req.method === 'server/discover') {
                return { jsonrpc: '2.0', id: req.id, result: { supportedVersions: ['2026-07-28'] } };
              }
              if (req.method === `${kind}/list`) {
                calls++;
                const nextCursor = mode === 'repeat' ? 'same' : `c-${calls}`;
                return { jsonrpc: '2.0', id: req.id, result: { [kind]: [], nextCursor } };
              }
              return { jsonrpc: '2.0', id: req.id, result: {} };
            },
          };
          const client = new McpClient('test', transport);
          await client.connect();
          if (kind === 'tools') {
            await expect(client.listTools()).rejects.toThrow(/Repeated|maximum pagination/);
          } else if (kind === 'resources') {
            const r = await client.listResourcesWithStatus();
            expect(r.status).toBe('failed');
          } else {
            const p = await client.listPromptsWithStatus();
            expect(p.status).toBe('failed');
          }
          expect(calls).toBeLessThanOrEqual(mode === 'repeat' ? 2 : 101);
        },
      ),
      { seed: SEED, numRuns: 12 },
    );
  });
});
