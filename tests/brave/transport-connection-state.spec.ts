import { chromium, expect, test as baseTest } from '@playwright/test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { call, test, turn, turnAndRun } from './fixture';

test('streamable-http explicit transport executes cleanly with draft preservation and reconnects cleanly', async ({
  lab,
}) => {
  const { page, calls } = lab;
  const settings = page.getByTitle('Server settings', { exact: true });

  // Connect explicitly with streamable-http via Server settings UI.
  const httpEndpoint = await lab.startProxy('streamable-http');
  await settings.click();
  await page.getByLabel('Connection Type').selectOption('streamable-http');
  await page.getByRole('textbox', { name: 'Server URI' }).fill(httpEndpoint);
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();

  // Preserve draft across tool execution.
  const composer = page.locator('#prompt-textarea');
  await composer.fill('Keep this draft safe');

  const first = await turn(page, call('echo', 1, 'http-first'));
  await first.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(first.getByRole('status')).toHaveText('sample.echo finished');
  await expect(composer).toHaveValue('Keep this draft safe');
  expect(calls().map(c => c.name)).toEqual(['echo']);

  // Restart Streamable HTTP proxy and confirm reconnect executes cleanly.
  const secondEndpoint = await lab.startProxy('streamable-http');
  await settings.click();
  await page.getByLabel('Connection Type').selectOption('streamable-http');
  await page.getByRole('textbox', { name: 'Server URI' }).fill(secondEndpoint);
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();

  const second = await turn(page, call('echo', 2, 'http-after-switch'));
  await second.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(second.getByRole('status')).toHaveText('sample.echo finished');
  expect(calls().map(c => c.name)).toEqual(['echo', 'echo']);
});

test('monotonic connection state stays synchronized across sidebar and Options through disconnect and recovery', async ({
  lab,
}, info) => {
  const { page, worker } = lab;
  const optionsPage = await page.context().newPage();
  await optionsPage.goto(new URL('/options/index.html', worker.url()).href);

  await lab.connect('streamable-http');
  await expect(optionsPage.getByText('Connected', { exact: true })).toBeVisible();

  // Stop proxy and verify both sidebar and Options reflect disconnected/error.
  await lab.stopProxy();
  await page.getByRole('button', { name: 'Reconnect to server' }).click();
  await expect(page.getByText(/Disconnected|Error|Reconnecting/i).first()).toBeVisible({ timeout: 15_000 });
  await expect(optionsPage.getByText('Disconnected', { exact: true })).toBeVisible({ timeout: 15_000 });

  // Restart proxy and reconnect; verify both return to Connected with no stale disconnected flicker.
  const nextEndpoint = await lab.startProxy('streamable-http');
  await page.getByTitle('Server settings', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Server URI' }).fill(nextEndpoint);
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();

  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(optionsPage.getByText('Connected', { exact: true })).toBeVisible();

  await optionsPage.screenshot({ path: info.outputPath('options-recovered.png') });
  await page.screenshot({ path: info.outputPath('sidebar-recovered.png') });
  await optionsPage.close();
});

test('instructions tab reflects proxy-reported host OS provenance cleanly', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect('streamable-http');

  await page
    .getByRole('radio', { name: 'Instructions', exact: true })
    .or(page.getByRole('tab', { name: 'Instructions', exact: true }))
    .click();
  const instructionsPanel = page
    .locator('pre, textarea')
    .filter({ hasText: /HOW TO CALL|Bash|PowerShell|catalog:/i })
    .first();
  await expect(instructionsPanel).toBeVisible();

  const text =
    (await instructionsPanel.inputValue().catch(() => null)) ?? (await instructionsPanel.textContent()) ?? '';
  // Running on Linux host: proxy reports unix, so Bash shell syntax should appear cleanly.
  expect(text).toMatch(/Bash|&&/);
  await page.screenshot({ path: info.outputPath('instructions-host-os.png') });
  const panel = page.getByRole('tabpanel', { name: 'Instructions' });
  const edit = panel.getByRole('button', { name: 'Edit', exact: true }).last();
  await edit.click();
  const draft = panel.locator('textarea');
  await draft.fill('Unsaved draft');
  await lab.stopProxy();
  await page.getByRole('button', { name: 'Reconnect to server' }).click();
  await expect(page.getByText(/Disconnected|Error|Reconnecting/i).first()).toBeVisible({ timeout: 15000 });
  await expect(draft).toHaveValue('Unsaved draft');
  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel.locator('pre')).toHaveText('Unsaved draft');
  await edit.click();
  await draft.fill('Discard this edit');
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(panel.locator('pre')).toHaveText('Unsaved draft');
});

test.describe('RTK default instructions & command guardrail', () => {
  test.use({ automation: { autoExecute: true } });

  test('injects default RTK instructions and allows read-only rtk commands while blocking unsafe ones', async ({
    lab,
  }, info) => {
    const { page, calls } = lab;
    await lab.connect('streamable-http');

    // Verify Instructions tab advertises RTK by default when host has rtk installed.
    await page
      .getByRole('radio', { name: 'Instructions', exact: true })
      .or(page.getByRole('tab', { name: 'Instructions', exact: true }))
      .click();
    const instructionsPanel = page
      .locator('pre, textarea')
      .filter({ hasText: /HOW TO CALL|rtk/i })
      .first();
    await expect(instructionsPanel).toBeVisible();
    const text =
      (await instructionsPanel.inputValue().catch(() => null)) ?? (await instructionsPanel.textContent()) ?? '';
    expect(text).toContain('use `rtk` by default');
    expect(text).toContain('* RTK: use `rtk` by default.');
    await page.waitForTimeout(300);
    await page.screenshot({ path: info.outputPath('instructions-rtk.png') });

    // Enable Command Guardrail in popover.
    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    const guardrail = page.locator('#command-guardrail-toggle');
    if (!(await guardrail.isChecked())) {
      await page.getByText('Command Guardrail', { exact: true }).click();
    }
    await expect(guardrail).toBeChecked();
    await page.locator('.mcp-close-button').click();

    const cmdCall = (id: number, command: string) =>
      [
        `@@DW_CALL TCSRTK ${JSON.stringify({ id, tool: 'sample.start_process', timeout_ms: 30000 })}`,
        command,
        `@@DW_END TCSRTK ${id}`,
      ].join('\n');

    // First call arms automation; verify Read-only badge and execution.
    const safeCard = await turnAndRun(page, cmdCall(1, 'rtk git status --short'));
    await expect(safeCard.getByRole('status')).toHaveText('sample.start_process finished');
    await expect(safeCard).toContainText('Read-only');
    expect(calls().map(c => c.args.command)).toEqual(['rtk git status --short']);

    // Subsequent read-only RTK command auto-executes without clicking Run.
    const safeAutoCard = await turn(page, cmdCall(2, 'rtk rg foo src'));
    await expect(safeAutoCard.getByRole('status')).toHaveText('sample.start_process finished');
    await expect(safeAutoCard).toContainText('Read-only');
    expect(calls().map(c => c.args.command)).toEqual(['rtk git status --short', 'rtk rg foo src']);

    // Unsupported/project RTK command requires manual approval and does NOT auto-execute.
    const blockedCard = await turn(page, cmdCall(3, 'rtk npm test'));
    await expect(blockedCard).toContainText('requires manual approval');
    await page.waitForTimeout(400);
    expect(calls().map(c => c.args.command)).toEqual(['rtk git status --short', 'rtk rg foo src']);
    await page.screenshot({ path: info.outputPath('rtk-guardrail.png') });

    await blockedCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(blockedCard.getByRole('status')).toHaveText('sample.start_process finished');
    expect(calls().map(c => c.args.command)).toEqual(['rtk git status --short', 'rtk rg foo src', 'rtk npm test']);
  });

  test('blocks cd and cwd escapes while keeping bare rtk read-only commands auto-runnable', async ({ lab }, info) => {
    const { page, calls } = lab;
    await lab.connect('streamable-http');

    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    const guardrail = page.locator('#command-guardrail-toggle');
    if (!(await guardrail.isChecked())) {
      await page.getByText('Command Guardrail', { exact: true }).click();
    }
    await expect(guardrail).toBeChecked();
    await page.locator('.mcp-close-button').click();

    const cmdCall = (id: number, command: string, cwd?: string) =>
      [
        `@@DW_CALL TCSRTK ${JSON.stringify({ id, tool: 'sample.start_process', timeout_ms: 30000, ...(cwd !== undefined ? { cwd } : {}) })}`,
        command,
        `@@DW_END TCSRTK ${id}`,
      ].join('\n');

    // Bare read-only RTK command (no cd/cwd) arms automation and runs cleanly.
    const safeCard = await turnAndRun(page, cmdCall(1, 'rtk git status --short'));
    await expect(safeCard.getByRole('status')).toHaveText('sample.start_process finished');
    await expect(safeCard).toContainText('Read-only');
    expect(calls().map(c => c.args.command)).toEqual(['rtk git status --short']);

    // `cd /tmp/evil && git status` requires manual approval and must NOT auto-execute.
    const cdCard = await turn(page, cmdCall(2, 'cd /tmp/evil && git status'));
    await expect(cdCard).toContainText('requires manual approval');
    await page.waitForTimeout(400);
    expect(calls().map(c => c.args.command)).toEqual(['rtk git status --short']);

    // `rtk git status` with `cwd: '/tmp/evil'` requires manual approval and must NOT auto-execute.
    const cwdCard = await turn(page, cmdCall(3, 'rtk git status', '/tmp/evil'));
    await expect(cwdCard).toContainText('requires manual approval');
    await page.waitForTimeout(400);
    expect(calls().map(c => c.args.command)).toEqual(['rtk git status --short']);

    await page.screenshot({ path: info.outputPath('pass1-cd-cwd-guardrail.png') });
  });
});

baseTest('connects over real unrouted loopback CORS preflight without context.route', async ({}, info) => {
  baseTest.setTimeout(60_000);
  const { createProxyServer } = (await import(pathToFileURL(resolve('scripts/proxy/transports.mjs')).href)) as {
    createProxyServer: (opts: {
      manager: {
        servers: Map<string, unknown>;
        handleRequest: (msg: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
      };
      host: string;
      port: number;
      dashboard: boolean;
    }) => {
      server: import('node:http').Server;
      start: () => Promise<{ endpoint: string; port: number }>;
      close: () => Promise<void>;
    };
  };

  const requests: Array<{
    method?: string;
    url?: string;
    origin?: string;
    acrh?: string;
    rpcMethod?: string;
  }> = [];
  const manager = {
    servers: new Map(),
    handleRequest: async (msg: Record<string, unknown>) => {
      const id = msg.id;
      const rpcMethod = typeof msg.method === 'string' ? msg.method : undefined;
      requests.push({ method: 'RPC', rpcMethod });
      if (id === undefined) return undefined;
      if (rpcMethod === 'initialize') {
        const params = (msg.params ?? {}) as { protocolVersion?: string };
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params.protocolVersion ?? '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'cors-fixture', version: '1.0.0' },
          },
        };
      }
      if (rpcMethod === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              {
                name: 'sample.echo',
                description: 'Echo message',
                annotations: { readOnlyHint: true, destructiveHint: false },
                inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
              },
            ],
          },
        };
      }
      if (rpcMethod === 'tools/call') {
        const params = (msg.params ?? {}) as { arguments?: { message?: string } };
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: String(params.arguments?.message ?? '') }] },
        };
      }
      return { jsonrpc: '2.0', id, result: {} };
    },
  };

  const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, dashboard: false });
  proxy.server.on('request', req => {
    const rawAcrh = req.headers['access-control-request-headers'];
    requests.push({
      method: req.method,
      url: req.url,
      origin: req.headers.origin,
      acrh: Array.isArray(rawAcrh) ? rawAcrh.join(',') : rawAcrh,
    });
  });

  const { endpoint } = await proxy.start();
  const dist = resolve('dist');
  const context = await chromium.launchPersistentContext('', {
    executablePath: process.env.BRAVE_PATH || '/usr/bin/brave-browser',
    headless: true,
    viewport: { width: 1280, height: 800 },
    args: ['--disable-extensions-except=' + dist, '--load-extension=' + dist, '--disable-brave-update'],
  });

  try {
    const worker =
      context.serviceWorkers().find(w => w.url().endsWith('/background.js')) ??
      (await context.waitForEvent('serviceworker', {
        predicate: w => w.url().endsWith('/background.js'),
        timeout: 10_000,
      }));
    const extensionId = new URL(worker.url()).host;
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/options/index.html`, { waitUntil: 'domcontentloaded' });
    await options.getByPlaceholder('http://localhost:3006/mcp').fill(endpoint);
    await options.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(options.getByText('Connected', { exact: true })).toBeVisible({ timeout: 10_000 });

    const toolsRes = await options.evaluate(async () =>
      chrome.runtime.sendMessage({
        type: 'mcp:get-tools',
        payload: { forceRefresh: true },
        origin: 'options',
        timestamp: Date.now(),
        id: 'cors-tools-1',
      }),
    );
    expect(toolsRes?.success).toBe(true);
    expect(JSON.stringify(toolsRes?.payload)).toContain('sample.echo');

    const enableRes = await options.evaluate(async () =>
      chrome.runtime.sendMessage({
        type: 'mcp:tool-enablement',
        change: { names: ['sample.echo'], enabled: true },
      }),
    );
    expect(enableRes?.enabled).toContain('sample.echo');

    const callRes = await options.evaluate(async () =>
      chrome.runtime.sendMessage({
        type: 'mcp:call-tool',
        payload: { toolName: 'sample.echo', args: { message: 'unrouted-cors-ok' } },
        origin: 'options',
        timestamp: Date.now(),
        id: 'cors-call-1',
      }),
    );
    expect(callRes?.success, JSON.stringify(callRes)).toBe(true);
    expect(JSON.stringify(callRes?.payload)).toContain('unrouted-cors-ok');

    expect(
      requests.some(
        r =>
          r.method === 'OPTIONS' &&
          r.url === '/mcp' &&
          r.origin === `chrome-extension://${extensionId}` &&
          (r.acrh ?? '').toLowerCase().includes('mcp-protocol-version'),
      ),
    ).toBe(true);
    expect(requests.some(r => r.method === 'POST' && r.url === '/mcp')).toBe(true);
    expect(requests.some(r => r.rpcMethod === 'initialize')).toBe(true);
    expect(requests.some(r => r.rpcMethod === 'tools/list')).toBe(true);
    expect(requests.some(r => r.rpcMethod === 'tools/call')).toBe(true);

    await options.screenshot({ path: info.outputPath('unrouted-cors-connected.png') });
  } finally {
    await context.close();
    await proxy.close();
  }
});
