import { chromium, expect, test as baseTest, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { call, isFirefox, test, turn, turnAndRun } from './fixture';

type LifecycleSnapshot = {
  turnId: string;
  conversationKey: string;
  generation: number;
  deliveryStage: string;
  outcome?: string;
  reason?: string;
  calls: Array<{ callKey: string; stage: string; outcome?: string; reason?: string }>;
  history: Array<{ stage: string; outcome?: string; reason?: string; at: number; elapsedMs?: number }>;
  attachmentQueueLength: number;
  circuitBreakerBlocked: boolean;
} | null;

const CHAT_URL = 'https://chatgpt.com/c/dreamwalk-local';
const STRESS_MODE = Boolean(process.env.DW_STRESS);

async function getContentContext(page: Page) {
  const session = await page.context().newCDPSession(page);
  let contextId = 0;
  session.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.origin.startsWith('chrome-extension://')) contextId = context.id;
  });
  await session.send('Runtime.enable');
  await expect.poll(() => contextId, { timeout: 5000 }).toBeGreaterThan(0);

  const evalInContent = async <T>(expression: string): Promise<T> => {
    const res = await session.send('Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result.value as T;
  };

  return {
    session,
    readSnapshot: () => evalInContent<LifecycleSnapshot>('window.__mcpAutomationSnapshot ?? null'),
  };
}

const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));
const submissions = (page: Page) => page.evaluate(() => window.submissions);

async function ensureSidebarOpen(page: Page) {
  const expand = page.getByTitle('Expand sidebar', { exact: true });
  const settings = page.getByTitle('Server settings', { exact: true });
  await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
  if (await expand.isVisible()) await expand.click();
  return settings;
}

async function stopChild(child: ReturnType<typeof spawn> | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const stopped = once(child, 'close');
  child.kill();
  const force = setTimeout(() => child.kill('SIGKILL'), 2000);
  await stopped;
  clearTimeout(force);
}

baseTest('1. full browser restart on persistent userDataDir blocks replay and executes new call', async ({}, info) => {
  baseTest.setTimeout(90_000);
  baseTest.skip(isFirefox, 'Standalone chromium.launchPersistentContext + Chromium-only APIs');
  const dist = resolve('dist');
  const homeRoot = mkdtempSync(join(tmpdir(), 'dreamwalk-restart-home-'));
  const userDataDir = mkdtempSync(join(tmpdir(), 'dreamwalk-restart-profile-'));
  const log = info.outputPath('restart-proxy.log');
  const record = join(homeRoot, 'calls.jsonl');
  const socket = createServer(connection => connection.destroy());
  let proxy: ReturnType<typeof spawn> | undefined;
  let context1: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
  let context2: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;

  const readCalls = (): Array<{ name: string; args: Record<string, unknown> }> =>
    existsSync(record)
      ? readFileSync(record, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line))
      : [];

  const launchContext = async (port: number) => {
    const ctx = await chromium.launchPersistentContext(userDataDir, {
      executablePath: process.env.BRAVE_PATH || '/usr/bin/brave-browser',
      headless: true,
      viewport: { width: 1440, height: 950 },
      args: [
        '--disable-extensions-except=' + dist,
        '--load-extension=' + dist,
        '--disable-brave-update',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ],
    });
    await ctx.route('**/*', route => {
      const target = new URL(route.request().url());
      if (target.href === CHAT_URL) return route.fulfill({ path: resolve('tests/brave/chat.html') });
      if (target.host === '127.0.0.1:' + port || target.protocol === 'chrome-extension:') return route.continue();
      return route.abort();
    });
    const worker =
      ctx.serviceWorkers().find(w => w.url().endsWith('/background.js')) ??
      (await ctx.waitForEvent('serviceworker', {
        predicate: w => w.url().endsWith('/background.js'),
        timeout: 10_000,
      }));
    return { ctx, worker };
  };

  try {
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = (socket.address() as AddressInfo).port;
    const origin = 'http://127.0.0.1:' + port;
    await new Promise<void>(done => socket.close(() => done()));

    mkdirSync(join(homeRoot, '.dreamwalk'));
    writeFileSync(
      join(homeRoot, '.dreamwalk/config.json'),
      JSON.stringify({
        mcpServers: {
          sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), homeRoot] },
        },
      }),
    );

    proxy = spawn(process.execPath, ['scripts/dreamwalk.mjs', '--host', '127.0.0.1', '--port', String(port)], {
      env: { HOME: homeRoot, USERPROFILE: homeRoot, PATH: process.env.PATH },
    });
    for (const stream of [proxy.stdout!, proxy.stderr!]) stream.on('data', data => appendFileSync(log, data));
    await expect.poll(() => existsSync(log) && readFileSync(log, 'utf8').includes('Listening on')).toBe(true);

    // Context #1: seed store, connect, auto-execute call_id: 1, then close completely.
    const firstLaunch = await launchContext(port);
    context1 = firstLaunch.ctx;
    await firstLaunch.worker.evaluate(async serverOrigin => {
      const delays = { autoExecuteDelay: 0, autoInsertDelay: 0, autoSubmitDelay: 0 };
      await chrome.storage.local.set({
        mcpServerUrl: serverOrigin + '/mcp',
        'dreamwalk-ui-store': JSON.stringify({
          version: 0,
          state: {
            sidebar: { isVisible: true, isMinimized: false, position: 'left', width: 320 },
            preferences: {
              autoExecute: true,
              autoInsert: false,
              autoSubmit: false,
              ...delays,
            },
          },
        }),
      });
    }, origin);

    const page1 = await context1.newPage();
    await page1.goto(CHAT_URL);
    const settings1 = await ensureSidebarOpen(page1);
    await settings1.click();
    await page1.getByRole('textbox', { name: 'Server URI' }).fill(origin + '/mcp');
    await page1.getByRole('button', { name: 'Save & Reconnect' }).click();
    await expect(page1.getByText('Connected', { exact: true })).toBeVisible();
    await page1.getByPlaceholder('Search tools...').fill('echo');
    await expect(page1.getByRole('checkbox', { name: 'Enable echo' }).first()).toBeChecked();

    const firstCard = await turnAndRun(page1, call('echo', 1, 'persisted-before-restart'));
    await expect(firstCard.getByRole('status')).toHaveText('dreamwalk.run finished');
    expect(readCalls()).toHaveLength(1);

    await context1.close();
    context1 = undefined;

    // Context #2: relaunch on the exact same userDataDir.
    const secondLaunch = await launchContext(port);
    context2 = secondLaunch.ctx;
    const page2 = await context2.newPage();
    await page2.goto(CHAT_URL);
    const settings2 = await ensureSidebarOpen(page2);
    await settings2.click();
    const connected = page2.getByText('Connected', { exact: true });
    if (!(await connected.isVisible())) {
      await page2.getByRole('textbox', { name: 'Server URI' }).fill(origin + '/mcp');
      await page2.getByRole('button', { name: 'Save & Reconnect' }).click();
      await expect(connected).toBeVisible();
    }

    const replayed = await turn(page2, call('echo', 1, 'persisted-before-restart'));
    await expect(replayed).toContainText(/Already executed/i);
    await page2.waitForTimeout(1200);
    expect(readCalls()).toHaveLength(1);

    const fresh = await turnAndRun(page2, call('echo', 2, 'fresh-after-restart'));
    await expect(fresh.getByRole('status')).toHaveText('dreamwalk.run finished');
    await page2.screenshot({ path: info.outputPath('browser-restart.png') });
    expect(readCalls()).toHaveLength(2);
    expect(readCalls().map(c => c.args.message)).toEqual(['persisted-before-restart', 'fresh-after-restart']);
  } finally {
    if (socket.listening) socket.close();
    await stopChild(proxy);
    await context1?.close().catch(() => {});
    await context2?.close().catch(() => {});
    if (existsSync(record)) writeFileSync(info.outputPath('restart-calls.jsonl'), readFileSync(record));
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  }
});

test.describe('Phase 5 reliability and stress', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });

  test('2. network interruption mid-call blocks replay on reconnect and completes fresh turn', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    await turnAndRun(page, call('slow', 1, 'mid-flight-drop'));
    await expect.poll(() => lab.calls().length, { timeout: 10_000 }).toBe(1);
    await lab.stopProxy();

    await lab.startProxy();
    const settings = await ensureSidebarOpen(page);
    await settings.click();
    await page.getByRole('button', { name: 'Save & Reconnect' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    // Reconnecting closes the old SSE transport, rejecting the hanging mid-flight call
    // with one FAILED connection-lost report to the model.
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(1);
    expect((await submissions(page))[0]).toContain('dw-result-001-FAILED-dreamwalk-run.txt');
    await page.waitForTimeout(1200);
    expect(lab.calls()).toHaveLength(1);

    const replayed = await turn(page, call('slow', 1, 'mid-flight-drop'));
    await expect(replayed).toContainText(/Outcome unknown/i);
    // Replay is blocked from re-executing and emits a duplicate_unknown recovery report.
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(2);
    expect((await submissions(page))[1]).toContain('dw-result-001-FAILED-dreamwalk-run.txt');
    expect((await uploads(page))[1]).toContain('Execution outcome unknown');
    expect(lab.calls()).toHaveLength(1);

    await turnAndRun(page, call('echo', 2, 'after-reconnect'));
    await expect.poll(() => submissions(page), { timeout: 12_000 }).toHaveLength(3);
    await page.screenshot({ path: info.outputPath('network-reconnect.png') });
    expect(lab.calls()).toHaveLength(2);
    expect(lab.calls().map(c => c.name)).toEqual(['slow', 'echo']);
    expect(await submissions(page)).toHaveLength(3);
    expect((await uploads(page))[2]).toContain('after-reconnect');
  });

  test('3. background tab focus toggling and alternating conversation routes isolate turns', async ({ lab }) => {
    test.skip(
      isFirefox,
      'Chromium CDP-only: Playwright Firefox does not expose Runtime.enable / Performance.getMetrics',
    );
    await lab.connect();
    const { page } = lab;
    const { session, readSnapshot } = await getContentContext(page);

    try {
      const steps: Array<{ route: string; id: number; marker: string }> = [
        { route: '/c/chat-a', id: 1, marker: 'route-a-turn-1' },
        { route: '/c/chat-b', id: 2, marker: 'route-b-turn-2' },
        { route: '/c/chat-a', id: 3, marker: 'route-a-turn-3' },
      ];
      const conversationKeys: string[] = [];

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        await page.evaluate(route => window.history.pushState({}, '', route), step.route);
        await session.send('Emulation.setFocusEmulationEnabled', { enabled: i % 2 === 0 });
        await turnAndRun(page, call('echo', step.id, step.marker));
        await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });

        await expect.poll(() => submissions(page), { timeout: 12_000 }).toHaveLength(i + 1);
        await expect.poll(async () => (await readSnapshot())?.deliveryStage, { timeout: 10_000 }).toBe('completed');

        const snap = await readSnapshot();
        expect(snap).not.toBeNull();
        conversationKeys.push(snap!.conversationKey);

        const uploaded = await uploads(page);
        expect(uploaded).toHaveLength(i + 1);
        expect(uploaded[i]).toContain(step.marker);
        for (const other of steps) {
          if (other.marker !== step.marker) {
            expect(uploaded[i]).not.toContain(other.marker);
          }
        }
      }

      expect(conversationKeys[1]).not.toBe(conversationKeys[0]);
      expect(conversationKeys[2]).toBe(conversationKeys[0]);
      expect(lab.calls()).toHaveLength(3);
      expect(lab.calls().map(c => c.args.message)).toEqual(steps.map(s => s.marker));
      expect(await submissions(page)).toHaveLength(3);
    } finally {
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
      await session.detach().catch(() => {});
    }
  });

  test(
    STRESS_MODE
      ? '4. long-running 105-turn conversation keeps heap, listeners, and storage bounded'
      : '4. long-running 15-turn conversation keeps heap, listeners, and storage bounded',
    async ({ lab }, info) => {
      test.skip(
        isFirefox,
        'Chromium CDP-only: Playwright Firefox does not expose Runtime.enable / Performance.getMetrics',
      );
      test.setTimeout(STRESS_MODE ? 600_000 : 120_000);
      await lab.connect();
      const { page, worker } = lab;
      const cdp = await page.context().newCDPSession(page);
      const totalTurns = STRESS_MODE ? 105 : 15;
      const sampleTurns = new Set(STRESS_MODE ? [10, 55, 105] : [3, 9, 15]);
      const samples: Array<{
        turn: number;
        totalCalls: number;
        heapBytes: number;
        nodes: number;
        listeners: number;
        sessionTraceBytes: number;
        localLedgerBytes: number;
        at: number;
      }> = [];

      let nextCallId = 1;
      let expectedCalls = 0;

      const collectSample = async (turnNumber: number) => {
        await cdp.send('HeapProfiler.collectGarbage');
        const { metrics } = await cdp.send('Performance.getMetrics');
        const metricMap = new Map(metrics.map(m => [m.name, m.value]));
        const storageSizes = await worker.evaluate(async () => {
          const enc = new TextEncoder();
          const session = await chrome.storage.session.get('automationTrace');
          const local = await chrome.storage.local.get('mcp_execution_ledger_v1');
          return {
            sessionTraceBytes: enc.encode(JSON.stringify(session.automationTrace ?? null)).length,
            localLedgerBytes: enc.encode(JSON.stringify(local.mcp_execution_ledger_v1 ?? null)).length,
          };
        });
        const sample = {
          turn: turnNumber,
          totalCalls: expectedCalls,
          heapBytes: Math.round(metricMap.get('JSHeapUsedSize') ?? 0),
          nodes: Math.round(metricMap.get('Nodes') ?? 0),
          listeners: Math.round(metricMap.get('JSEventListeners') ?? 0),
          sessionTraceBytes: storageSizes.sessionTraceBytes,
          localLedgerBytes: storageSizes.localLedgerBytes,
          at: Date.now(),
        };
        samples.push(sample);
        expect(sample.sessionTraceBytes).toBeLessThanOrEqual(96_000);
        expect(sample.localLedgerBytes).toBeLessThanOrEqual(262_144);
      };

      try {
        await cdp.send('HeapProfiler.enable');
        await cdp.send('Performance.enable');

        for (let t = 1; t <= totalTurns; t++) {
          if (t % 5 === 0) {
            const firstId = nextCallId++;
            const secondId = nextCallId++;
            expectedCalls += 2;
            await turn(page, [call('echo', firstId, `batch-${t}-a`), call('echo', secondId, `batch-${t}-b`)]);
          } else if (t % 12 === 7) {
            const id = nextCallId++;
            expectedCalls += 1;
            await turn(page, call('fail', id, `error-turn-${t}`));
          } else {
            const id = nextCallId++;
            expectedCalls += 1;
            if (t === 1) await turnAndRun(page, call('echo', id, `turn-${t}`));
            else await turn(page, call('echo', id, `turn-${t}`));
          }

          await expect.poll(() => submissions(page), { timeout: 15_000 }).toHaveLength(t);

          if (sampleTurns.has(t)) {
            await collectSample(t);
          }
        }

        writeFileSync(
          info.outputPath('memory-metrics.jsonl'),
          samples.map(entry => JSON.stringify(entry)).join('\n') + '\n',
        );
        await page.screenshot({ path: info.outputPath('long-conversation.png') });

        expect(lab.calls()).toHaveLength(expectedCalls);
        expect(await submissions(page)).toHaveLength(totalTurns);
        expect(samples).toHaveLength(3);

        const baseline = samples[0]!;
        const final = samples[samples.length - 1]!;
        const deltaTurns = final.turn - baseline.turn;

        expect(final.heapBytes).toBeLessThan(150 * 1024 * 1024);
        expect(final.heapBytes).toBeLessThanOrEqual(Math.max(baseline.heapBytes * 4, 45 * 1024 * 1024));
        expect((final.listeners - baseline.listeners) / deltaTurns).toBeLessThanOrEqual(25);
      } finally {
        await cdp.detach().catch(() => {});
      }
    },
  );
});
