import { chromium, expect, test as baseTest, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { call, isFirefox, restartWorker, test, turn, turnAndRun } from './fixture';

const CHAT_URL = 'https://chatgpt.com/c/dreamwalk-local';
const submissions = (page: Page) => page.evaluate(() => window.submissions);

async function stopChild(child: ReturnType<typeof spawn> | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const stopped = once(child, 'close');
  child.kill();
  const force = setTimeout(() => child.kill('SIGKILL'), 2000);
  await stopped;
  clearTimeout(force);
}

async function openHoverItem(page: Page, name: string | RegExp) {
  const item = page.getByRole('button', { name, exact: typeof name === 'string' });
  if (await item.isVisible()) return item;
  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await expect(trigger).toBeVisible({ timeout: 5_000 });
  await trigger.hover({ timeout: 5_000 });
  await expect(item).toBeVisible({ timeout: 5_000 });
  return item;
}

async function clickHoverItem(page: Page, name: string | RegExp) {
  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  for (let attempt = 0; attempt < 3; attempt++) {
    const item = page.getByRole('button', { name, exact: typeof name === 'string' });
    if (!(await item.isVisible())) {
      await expect(trigger).toBeVisible({ timeout: 5_000 });
      await trigger.hover({ timeout: 5_000 });
      await expect(item).toBeVisible({ timeout: 5_000 });
    }
    try {
      await item.click({ timeout: 3_000 });
      return;
    } catch (err) {
      if (attempt === 2) throw err;
    }
  }
}

async function mountedSidebarCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const host = document.getElementById('mcp-sidebar-shadow-host');
    if (!host) return 0;
    const container = host.shadowRoot?.querySelector('#sidebar-container');
    if (!container) return 0;
    return container.querySelectorAll(':scope > *').length;
  });
}

baseTest('1. lazy sidebar mount/unmount and hidden-sidebar MCP execution', async ({}, info) => {
  baseTest.skip(isFirefox, 'Standalone chromium.launchPersistentContext + Chromium-only APIs');
  baseTest.setTimeout(90_000);
  const dist = resolve('dist');
  const homeRoot = mkdtempSync(join(tmpdir(), 'dreamwalk-step3-home-'));
  const userDataDir = mkdtempSync(join(tmpdir(), 'dreamwalk-step3-profile-'));
  const log = info.outputPath('step3-proxy.log');
  const record = join(homeRoot, 'calls.jsonl');
  const socket = createServer(connection => connection.destroy());
  let proxy: ReturnType<typeof spawn> | undefined;
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;

  const readCalls = (): Array<{ name: string; args: Record<string, unknown> }> =>
    existsSync(record)
      ? readFileSync(record, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line))
      : [];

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

    context = await chromium.launchPersistentContext(userDataDir, {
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
    await context.route('**/*', route => {
      const target = new URL(route.request().url());
      if (target.href === CHAT_URL) return route.fulfill({ path: resolve('tests/brave/chat.html') });
      if (target.host === '127.0.0.1:' + port || target.protocol === 'chrome-extension:') return route.continue();
      return route.abort();
    });

    const worker =
      context.serviceWorkers().find(w => w.url().endsWith('/background.js')) ??
      (await context.waitForEvent('serviceworker', {
        predicate: w => w.url().endsWith('/background.js'),
        timeout: 10_000,
      }));

    // Seed only mcpServerUrl; leave sidebar hidden by default (no dreamwalk-ui-store).
    await worker.evaluate(async serverOrigin => {
      await chrome.storage.local.set({ mcpServerUrl: serverOrigin + '/mcp' });
    }, origin);

    const page = await context.newPage();
    await page.goto(CHAT_URL);

    // Restart worker so it boots with the seeded mcpServerUrl (simulating normal startup with sidebar hidden).
    await restartWorker(page, worker);
    await page.reload();

    // Trigger popover visibility and verify default hidden state without mounting React sidebar.
    const showSidebarBtn = await openHoverItem(page, 'Show Sidebar');
    await page.waitForTimeout(700);
    expect(await mountedSidebarCount(page)).toBe(0);

    // Wait for background MCP connection while sidebar remains unmounted, then run a real tool call.
    await expect(page.getByRole('button', { name: /MCP Settings -/ })).toHaveAttribute(
      'title',
      /Connected · \d+ tools?/,
      { timeout: 12_000 },
    );
    expect(await mountedSidebarCount(page)).toBe(0);

    const hiddenCard = await turn(page, call('echo', 1, 'hidden-sidebar-call'));
    await hiddenCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(hiddenCard.getByRole('status')).toHaveText('dreamwalk.run finished');
    expect(readCalls()).toHaveLength(1);
    expect(readCalls()[0]!.args.message).toBe('hidden-sidebar-call');
    expect(await mountedSidebarCount(page)).toBe(0);

    // Open Sidebar -> mounts React root and flips popover label to Hide Sidebar immediately.
    await clickHoverItem(page, 'Show Sidebar');
    await expect.poll(async () => mountedSidebarCount(page), { timeout: 8_000 }).toBeGreaterThan(0);
    await expect(
      page
        .getByTitle('Server settings', { exact: true })
        .or(page.getByTitle('Expand sidebar', { exact: true }))
        .filter({ visible: true }),
    ).toBeVisible({ timeout: 5_000 });
    await openHoverItem(page, 'Hide Sidebar');
    await page.screenshot({ path: info.outputPath('step3-sidebar-open.png'), animations: 'disabled' });

    // Hide Sidebar -> wait >300ms -> React root unmounted and label flips back to Show Sidebar.
    await clickHoverItem(page, 'Hide Sidebar');
    await page.waitForTimeout(350);
    expect(await mountedSidebarCount(page)).toBe(0);
    await expect(page.locator('#mcp-sidebar-shadow-host')).not.toBeVisible();
    await openHoverItem(page, 'Show Sidebar');
    await page.screenshot({ path: info.outputPath('step3-sidebar-hidden.png'), animations: 'disabled' });

    // Rapid Show -> Hide -> Show within 100ms must end visible and populated (no blank unmount race).
    await clickHoverItem(page, 'Show Sidebar');
    await page.waitForTimeout(20);
    await clickHoverItem(page, 'Hide Sidebar');
    await page.waitForTimeout(20);
    await clickHoverItem(page, 'Show Sidebar');
    await page.waitForTimeout(400);

    expect(await mountedSidebarCount(page)).toBeGreaterThan(0);
    await expect(
      page
        .getByTitle('Server settings', { exact: true })
        .or(page.getByTitle('Expand sidebar', { exact: true }))
        .filter({ visible: true }),
    ).toBeVisible({ timeout: 5_000 });
  } finally {
    if (socket.listening) socket.close();
    await stopChild(proxy);
    await context?.close().catch(() => {});
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  }
});

baseTest('1b. insert and attach MCP instructions work before sidebar is ever shown', async ({}, info) => {
  baseTest.skip(isFirefox, 'Standalone chromium.launchPersistentContext + Chromium-only APIs');
  baseTest.setTimeout(90_000);
  const dist = resolve('dist');
  const homeRoot = mkdtempSync(join(tmpdir(), 'dreamwalk-instr-home-'));
  const userDataDir = mkdtempSync(join(tmpdir(), 'dreamwalk-instr-profile-'));
  const log = info.outputPath('hidden-sidebar-instructions-proxy.log');
  const socket = createServer(connection => connection.destroy());
  let proxy: ReturnType<typeof spawn> | undefined;
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;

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

    context = await chromium.launchPersistentContext(userDataDir, {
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
    await context.route('**/*', route => {
      const target = new URL(route.request().url());
      if (target.href === CHAT_URL) return route.fulfill({ path: resolve('tests/brave/chat.html') });
      if (target.host === '127.0.0.1:' + port || target.protocol === 'chrome-extension:') return route.continue();
      return route.abort();
    });

    const worker =
      context.serviceWorkers().find(w => w.url().endsWith('/background.js')) ??
      (await context.waitForEvent('serviceworker', {
        predicate: w => w.url().endsWith('/background.js'),
        timeout: 10_000,
      }));

    await worker.evaluate(async serverOrigin => {
      await chrome.storage.local.set({ mcpServerUrl: serverOrigin + '/mcp' });
    }, origin);

    const page = await context.newPage();
    await page.goto(CHAT_URL);
    await restartWorker(page, worker);
    await page.reload();

    await expect(page.getByRole('button', { name: /MCP Settings -/ })).toHaveAttribute(
      'title',
      /Connected · \d+ tools?/,
      { timeout: 12_000 },
    );
    expect(await mountedSidebarCount(page)).toBe(0);

    // 1. Hover menu -> Insert (without ever showing sidebar)
    // DeclarativeHostAdapter captures `{ source: 'instructions' }` into an input chip above the composer.
    const insertHoverBtn = await openHoverItem(page, 'Insert');
    await insertHoverBtn.click();
    await expect(page.locator('.mcp-hover-overlay .mcp-hover-button').first()).toHaveText('Inserted!', {
      timeout: 5_000,
    });
    const chip = page.locator('.chip').first();
    await expect(chip).toBeVisible({ timeout: 5_000 });
    await expect(chip).toContainText(/Instructions/i);
    // Open chip preview to confirm the real generated MCP instructions were captured
    await chip.locator('.chip-eye').click();
    const preview = page.locator('.preview-body');
    await expect(preview).toContainText('# How to call the tools', { timeout: 5_000 });
    await expect(preview).toContainText('catalog:');
    expect(await mountedSidebarCount(page)).toBe(0);
    await page.screenshot({ path: info.outputPath('hidden-sidebar-inserted.png'), animations: 'disabled' });
    await page.locator('.preview-close').click({ timeout: 5_000 });

    // 2. Hover menu -> Attach (without ever showing sidebar)
    const attachHoverBtn = await openHoverItem(page, 'Attach');
    await attachHoverBtn.click({ timeout: 5_000 });
    await expect
      .poll(() => page.evaluate(() => ((window as unknown as { uploads?: File[] }).uploads ?? []).map(f => f.name)), {
        timeout: 8_000,
      })
      .toContain('dreamwalk_mcp_instructions.txt');
    expect(await mountedSidebarCount(page)).toBe(0);

    // 3. Open Configure popover (still without ever showing sidebar) -> preview, Insert, and Attach work
    await (await openHoverItem(page, 'Configure')).click({ timeout: 5_000 });
    const popover = page.locator('#mcp-popover-portal .mcp-popover');
    await expect(popover).toBeVisible({ timeout: 5_000 });
    await expect(popover).toContainText('Instructions ready', { timeout: 5_000 });
    await popover.getByRole('button', { name: 'Preview', exact: true }).click({ timeout: 5_000 });
    await expect(popover).toContainText('# How to call the tools', { timeout: 5_000 });
    await expect(popover).not.toContainText('Loading instructions...', { timeout: 5_000 });
    await page.screenshot({ path: info.outputPath('hidden-sidebar-popover.png'), animations: 'disabled' });

    const popoverInsert = popover.getByRole('button', { name: 'Insert', exact: true });
    await expect(popoverInsert).toBeVisible({ timeout: 5_000 });
    await popoverInsert.click({ timeout: 5_000 });
    await expect(popoverInsert).toHaveAttribute('data-state', 'success', { timeout: 5_000 });
    await expect(popoverInsert).toContainText('Inserted!', { timeout: 5_000 });

    const popoverAttach = popover.getByRole('button', { name: 'Attach', exact: true });
    await expect(popoverAttach).toBeVisible({ timeout: 5_000 });
    await popoverAttach.click({ timeout: 5_000 });
    await expect
      .poll(() => page.evaluate(() => ((window as unknown as { uploads?: File[] }).uploads ?? []).length), {
        timeout: 8_000,
      })
      .toBeGreaterThanOrEqual(2);
    expect(await mountedSidebarCount(page)).toBe(0);
  } finally {
    if (socket.listening) socket.close();
    await stopChild(proxy);
    await context?.close().catch(() => {});
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  }
});

test.describe('Step 3 delegated listener growth', () => {
  test.skip(isFirefox, 'Chromium CDP-only: Playwright Firefox does not expose Runtime.enable / Performance.getMetrics');
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  test('2. 15-turn CDP JSEventListeners growth stays <= 6/turn with interactive cards', async ({ lab }, info) => {
    test.setTimeout(120_000);
    await lab.connect();
    const { page } = lab;
    const cdp = await page.context().newCDPSession(page);

    const sampleMetrics = async () => {
      await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      const { metrics } = await cdp.send('Performance.getMetrics');
      const map = new Map(metrics.map(m => [m.name, m.value]));
      return {
        listeners: Math.round(map.get('JSEventListeners') ?? 0),
        heapBytes: Math.round(map.get('JSHeapUsedSize') ?? 0),
      };
    };

    try {
      await cdp.send('HeapProfiler.enable').catch(() => {});
      await cdp.send('Performance.enable');

      let sample3: { listeners: number; heapBytes: number } | undefined;
      let sample15: { listeners: number; heapBytes: number } | undefined;

      for (let t = 1; t <= 15; t++) {
        if (t === 1) await turnAndRun(page, call('echo', t, `step3-turn-${t}`));
        else await turn(page, call('echo', t, `step3-turn-${t}`));
        await expect.poll(() => submissions(page), { timeout: 15_000 }).toHaveLength(t);
        if (t === 3) sample3 = await sampleMetrics();
        if (t === 15) sample15 = await sampleMetrics();
      }

      expect(sample3).toBeDefined();
      expect(sample15).toBeDefined();

      const listenersPerTurn = (sample15!.listeners - sample3!.listeners) / 12;
      writeFileSync(
        info.outputPath('step3-cdp-metrics.json'),
        JSON.stringify({ sample3, sample15, listenersPerTurn }, null, 2) + '\n',
      );
      expect(listenersPerTurn).toBeLessThanOrEqual(6);

      // Verify Turn 1 and Turn 15 card controls remain interactive and nested clicks do not collapse/expand header.
      const cards = page.locator('main .function-block:visible');
      for (const idx of [0, 14]) {
        const card = cards.nth(idx);
        const header = card.locator(':scope > .function-name');
        await header.click();
        const expandedAfterHeaderClick = await card.evaluate(el => el.classList.contains('expanded'));

        // Expand if needed so buttons are visible for nested-click check
        if (!expandedAfterHeaderClick) {
          await header.click();
        }
        expect(await card.evaluate(el => el.classList.contains('expanded'))).toBe(true);

        const rawBtn = card.locator('.raw-toggle');
        await rawBtn.click();
        await expect(rawBtn).toHaveAttribute('aria-expanded', 'true');
        expect(await card.evaluate(el => el.classList.contains('expanded'))).toBe(true);
        await rawBtn.click();
        await expect(rawBtn).toHaveAttribute('aria-expanded', 'false');

        const copyBtn = card.locator('.result-copy-button');
        if (await copyBtn.isVisible()) {
          await copyBtn.click();
          expect(await card.evaluate(el => el.classList.contains('expanded'))).toBe(true);
        }

        // Toggle header back to confirm collapse works
        await header.click();
        expect(await card.evaluate(el => el.classList.contains('expanded'))).toBe(false);
      }

      await page.screenshot({ path: info.outputPath('step3-cards-15-turns.png'), animations: 'disabled' });
    } finally {
      await cdp.detach().catch(() => {});
    }
  });
});
