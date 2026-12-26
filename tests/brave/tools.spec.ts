import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import { call, test, turn, turnAndRun } from './fixture';

test('delay preferences sync between tabs and survive stale legacy settings and reload', async ({ lab }, info) => {
  const { page, worker } = lab;
  await worker.evaluate(() => chrome.storage.local.set({ mcpDelaySettings: JSON.stringify({ autoSubmitDelay: 99 }) }));
  const second = await page.context().newPage();
  await second.goto(page.url());
  for (const tab of [page, second]) {
    await tab.getByRole('radio', { name: 'Settings', exact: true }).click();
    await expect(tab.locator('#auto-submit-delay')).toHaveValue('0');
  }
  await page.locator('#auto-submit-delay').fill('7');
  await expect(second.locator('#auto-submit-delay')).toHaveValue('7');
  await second.reload();
  await second.getByRole('radio', { name: 'Settings', exact: true }).click();
  await expect(second.locator('#auto-submit-delay')).toHaveValue('7');
  await expect(second.getByRole('radio', { name: 'Settings', exact: true })).toBeChecked();
  await second.waitForTimeout(450); // Let the tab indicator settle before capturing the layout.
  await second.screenshot({ path: info.outputPath('delays.png') });
});

test('setup, copy, connect, manual execution, attachment and persisted disablement', async ({ lab }, info) => {
  const { page, calls } = lab;
  const draft = page.getByPlaceholder('Message');
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await draft.click();
  await page.keyboard.press('Control+v');
  await expect(draft).toHaveValue(/^npx -y dzungphieuluuky\/dreamwalk-mcp( --port \d+)?$/);
  await draft.fill('My unsent draft');
  await lab.connect();
  const card = await turn(page, call('echo', 1, 'Xin chào 🦀'));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await card.getByRole('button', { name: 'Attach File' }).click();
  await expect.poll(() => page.evaluate(() => window.uploads[0]?.text())).toBe('Xin chào 🦀');
  expect(await page.evaluate(() => window.uploads[0].name)).toBe('dw-result-001-sample-echo.txt');
  await expect(draft).toHaveValue('My unsent draft');
  await page.screenshot({ path: info.outputPath('attached.png') });
  const toggle = page.getByRole('checkbox', { name: 'Enable echo' });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await page.getByPlaceholder('Search tools...').fill('echo');
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  expect(calls().map(c => c.name)).toEqual(['echo']);
});

test('a resolved MCP error shows a failure and a later call recovers', async ({ lab }, info) => {
  await lab.connect();
  const card = await turn(lab.page, call('fail', 1, 'invalid'));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('sample.fail failed');
  await expect(card).toContainText('Fixture rejected');
  const next = await turn(lab.page, call('echo', 2, 'back online'));
  await next.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(next.getByRole('status')).toHaveText('sample.echo finished');
  expect(lab.calls().map(c => c.name)).toEqual(['fail', 'echo']);
  const log = readFileSync(info.outputPath('proxy.log'), 'utf8');
  expect(log).toContain('DREAMWALK MCP');
  expect(log).toMatch(/RUN +sample.fail/);
  expect(log).toMatch(/ERROR +sample.fail/);
  expect(log).toMatch(/OK +sample.echo +[\d.]+m?s/);
  expect(log).not.toMatch(/jsonrpc|back online|Fixture rejected|mcp-superassistant-proxy|\x1b/);
});

test('a large result is expandable and the manual attachment contains the entire response', async ({ lab }) => {
  await lab.connect();
  const card = await turn(lab.page, call('large', 1, 'END_MARKER'));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await card.getByRole('button', { name: 'Show details', exact: true }).click();
  await expect(card.locator('.result-pre')).not.toContainText('END_MARKER');
  await card.getByRole('button', { name: /Show all/ }).click();
  await expect(card.locator('.result-pre')).toContainText('END_MARKER');
  await card.getByRole('button', { name: 'Attach File' }).click();
  await expect.poll(() => lab.page.evaluate(() => window.uploads[0]?.text())).toBe('x'.repeat(32000) + 'END_MARKER');
  expect(lab.calls()).toHaveLength(1);
});

test('host-page localStorage cannot seed extension settings or auto-execute', async ({ lab }, info) => {
  const { page, worker, calls } = lab;
  await worker.evaluate(async () => {
    await chrome.storage.local.remove([
      'dreamwalk-ui-store',
      'mcp-super-assistant-ui-store',
      'mcpDelaySettings',
      'mcp_tool_permissions',
    ]);
  });
  await page.evaluate(() => {
    const poisoned = JSON.stringify({
      version: 0,
      state: {
        sidebar: { isVisible: true, isMinimized: false, position: 'left', width: 320 },
        preferences: {
          autoExecute: true,
          autoInsert: true,
          autoSubmit: true,
          autoExecuteDelay: 0,
          autoInsertDelay: 0,
          autoSubmitDelay: 0,
        },
      },
    });
    localStorage.setItem('dreamwalk-ui-store', poisoned);
    localStorage.setItem('mcp-super-assistant-ui-store', poisoned);
    localStorage.setItem(
      'mcpDelaySettings',
      JSON.stringify({ autoExecuteDelay: 0, autoInsertDelay: 0, autoSubmitDelay: 0 }),
    );
    localStorage.setItem(
      'mcp_tool_permissions',
      JSON.stringify([
        {
          serverName: 'sample',
          toolName: 'echo',
          permission: 'always',
          url: location.href,
          timestamp: Date.now(),
        },
      ]),
    );
  });

  await page.reload();
  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await expect(trigger).toBeVisible();
  await expect(page.locator('#mcp-sidebar-shadow-host')).not.toBeVisible();
  await trigger.hover();
  await page.getByRole('button', { name: /Show Sidebar/i }).click();
  const expand = page.getByTitle('Expand sidebar', { exact: true });
  const settings = page.getByTitle('Server settings', { exact: true });
  await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
  if (await expand.isVisible()) await expand.click();

  await lab.connect();
  const card = await turn(page, call('echo', 1, 'should-not-auto-run'));
  await expect(card.getByRole('button', { name: 'Run', exact: true })).toBeVisible();
  await page.waitForTimeout(800);
  expect(calls()).toHaveLength(0);

  const stored = await worker.evaluate(async () =>
    chrome.storage.local.get([
      'dreamwalk-ui-store',
      'mcp-super-assistant-ui-store',
      'mcpDelaySettings',
      'mcp_tool_permissions',
    ]),
  );
  expect(stored['mcp_tool_permissions']).toBeUndefined();
  const rawUi = stored['dreamwalk-ui-store'] ?? stored['mcp-super-assistant-ui-store'];
  const uiStore = typeof rawUi === 'string' ? JSON.parse(rawUi) : undefined;
  expect(uiStore?.state?.preferences?.autoExecute).not.toBe(true);
  expect(uiStore?.state?.preferences?.autoSubmit).not.toBe(true);

  const pageLocal = await page.evaluate(() => ({
    ui: localStorage.getItem('dreamwalk-ui-store'),
    perms: localStorage.getItem('mcp_tool_permissions'),
  }));
  expect(pageLocal.ui).toContain('"autoExecute":true');
  expect(pageLocal.perms).toContain('"permission":"always"');

  await page.screenshot({ path: info.outputPath('localstorage-ignored.png') });
});

test('local bridge policy stays scoped and preserves ambiguous legacy restrictions', async ({ lab }, info) => {
  const { page, worker, calls } = lab;
  const extensionId = new URL(worker.url()).host;

  // Enable auto-execute on standard SSE proxy and seed loopback mode so Options renders local bridge controls.
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      mcpBridgeMode: 'loopback',
      'dreamwalk-ui-store': JSON.stringify({
        version: 0,
        state: {
          sidebar: { isVisible: true, isMinimized: false, position: 'left', width: 320 },
          preferences: {
            autoExecute: true,
            autoInsert: false,
            autoSubmit: false,
            autoExecuteDelay: 0,
            autoInsertDelay: 0,
            autoSubmitDelay: 0,
          },
        },
      }),
    });
  });

  const optionsPage = await page.context().newPage();
  await optionsPage.goto(`chrome-extension://${extensionId}/options/index.html`);
  const trustCheckbox = optionsPage.getByLabel('Trust this bridge for automatic read-only tool calls');
  await expect(trustCheckbox).toBeVisible();
  await trustCheckbox.check();
  const allowlist = optionsPage.getByLabel(/Always approve these tools on this bridge/);
  await allowlist.fill('sample.echo');
  await allowlist.blur();

  // Reload Options and confirm per-mode policy persisted without creating legacy shared keys.
  await optionsPage.reload();
  await expect(trustCheckbox).toBeChecked();
  await expect(allowlist).toHaveValue('sample.echo');
  const afterLocalEdit = await worker.evaluate(async () =>
    chrome.storage.local.get(['mcpBridgePolicies', 'mcpTrustedBridges', 'mcpAllowedTools']),
  );
  expect(afterLocalEdit.mcpBridgePolicies).toEqual({
    loopback: { trusted: true, allowedTools: ['sample.echo'] },
  });
  expect(afterLocalEdit.mcpTrustedBridges).toBeUndefined();
  expect(afterLocalEdit.mcpAllowedTools).toBeUndefined();
  await optionsPage.screenshot({ path: info.outputPath('local-bridge-policy.png'), fullPage: true });

  // Standard SSE proxy auto-execute is unaffected by the loopback policy.
  await page.reload();
  const expand = page.getByTitle('Expand sidebar', { exact: true });
  const settings = page.getByTitle('Server settings', { exact: true });
  await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
  if (await expand.isVisible()) await expand.click();
  await lab.connect();

  const card = await turnAndRun(page, call('echo', 1, 'sse-still-works'));
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  expect(calls().map(c => c.name)).toEqual(['echo']);

  // Ambiguous legacy restriction (trustedBridges: []) stays active on SSE and surfaces in Options.
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ mcpTrustedBridges: [] });
  });
  await optionsPage.reload();
  await expect(optionsPage.getByRole('note')).toContainText('Legacy shared proxy restrictions are still active');
  const blockedCard = await turn(page, call('echo', 2, 'blocked-by-legacy'));
  await expect(blockedCard).toContainText('blocked by approval policy');
  expect(calls()).toHaveLength(1);

  // Clicking "Clear legacy proxy restrictions" removes legacy keys and restores SSE auto-execute.
  await optionsPage.getByRole('button', { name: 'Clear legacy proxy restrictions' }).click();
  await expect(optionsPage.getByRole('note')).toHaveCount(0);
  const afterClear = await worker.evaluate(async () =>
    chrome.storage.local.get(['mcpBridgePolicies', 'mcpTrustedBridges', 'mcpAllowedTools']),
  );
  expect(afterClear.mcpTrustedBridges).toBeUndefined();
  expect(afterClear.mcpAllowedTools).toBeUndefined();
  expect(afterClear.mcpBridgePolicies).toEqual({
    loopback: { trusted: true, allowedTools: ['sample.echo'] },
  });
  const recoveredCard = await turn(page, call('echo', 3, 'recovered-after-clear'));
  await expect(recoveredCard.getByRole('status')).toHaveText('sample.echo finished');
  expect(calls().map(c => c.name)).toEqual(['echo', 'echo']);
  await optionsPage.close();
});

test('unambiguous local-only legacy keys migrate automatically without restricting SSE', async ({ lab }) => {
  const { page, worker, calls } = lab;
  const extensionId = new URL(worker.url()).host;

  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      mcpBridgeMode: 'loopback',
      mcpTrustedBridges: ['loopback'],
      mcpAllowedTools: ['loopback:sample.echo'],
      'dreamwalk-ui-store': JSON.stringify({
        version: 0,
        state: {
          sidebar: { isVisible: true, isMinimized: false, position: 'left', width: 320 },
          preferences: {
            autoExecute: true,
            autoInsert: false,
            autoSubmit: false,
            autoExecuteDelay: 0,
            autoInsertDelay: 0,
            autoSubmitDelay: 0,
          },
        },
      }),
    });
  });

  const optionsPage = await page.context().newPage();
  await optionsPage.goto(`chrome-extension://${extensionId}/options/index.html`);
  await expect(optionsPage.getByLabel('Trust this bridge for automatic read-only tool calls')).toBeChecked();
  await expect(optionsPage.getByLabel(/Always approve these tools on this bridge/)).toHaveValue('sample.echo');
  await expect(optionsPage.getByRole('note')).toHaveCount(0);

  const migrated = await worker.evaluate(async () =>
    chrome.storage.local.get(['mcpBridgePolicies', 'mcpTrustedBridges', 'mcpAllowedTools']),
  );
  expect(migrated.mcpBridgePolicies).toEqual({
    loopback: { trusted: true, allowedTools: ['sample.echo'] },
  });
  expect(migrated.mcpTrustedBridges).toBeUndefined();
  expect(migrated.mcpAllowedTools).toBeUndefined();
  await optionsPage.close();

  await page.reload();
  const expand = page.getByTitle('Expand sidebar', { exact: true });
  const settings = page.getByTitle('Server settings', { exact: true });
  await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
  if (await expand.isVisible()) await expand.click();
  await lab.connect();

  const card = await turnAndRun(page, call('echo', 1, 'migrated-ok'));
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  expect(calls().map(c => c.name)).toEqual(['echo']);
});

test('proxy drop and manual reconnect during backoff recovers cleanly without duplicate calls', async ({ lab }) => {
  const { page, calls } = lab;
  await lab.connect('sse');

  const first = await turn(page, call('echo', 1, 'before-drop'));
  await first.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(first.getByRole('status')).toHaveText('sample.echo finished');
  expect(calls()).toHaveLength(1);

  // Drop the proxy and trigger a failed call so disconnect + backoff start.
  await lab.stopProxy();
  const dropped = await turn(page, call('echo', 2, 'while-down'));
  await dropped.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(dropped.getByRole('status')).toHaveText('sample.echo failed');

  // Restart the proxy on the same endpoint and manually reconnect while backoff is active.
  await lab.startProxy('sse');
  await page.getByTitle('Server settings', { exact: true }).click();
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();

  const recovered = await turn(page, call('echo', 3, 'after-recovery'));
  await recovered.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(recovered.getByRole('status')).toHaveText('sample.echo finished');
  expect(calls().map(c => c.args.message)).toEqual(['before-drop', 'after-recovery']);
});

test('connects and executes tools over Streamable HTTP', async ({ lab }) => {
  const { page, calls } = lab;
  await lab.connect('streamable-http');
  const card = await turn(page, call('echo', 1, 'streamable-ok'));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  await card.getByRole('button', { name: 'Attach File' }).click();
  await expect.poll(() => page.evaluate(() => window.uploads[0]?.text())).toBe('streamable-ok');
  expect(calls().map(c => c.name)).toEqual(['echo']);
});

test('connects and executes tools over WebSocket', async ({ lab }) => {
  const { page, calls } = lab;
  await lab.connect('websocket');
  const card = await turn(page, call('echo', 1, 'ws-ok'));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  await card.getByRole('button', { name: 'Attach File' }).click();
  await expect.poll(() => page.evaluate(() => window.uploads[0]?.text())).toBe('ws-ok');
  expect(calls().map(c => c.name)).toEqual(['echo']);

  // Drop WebSocket proxy, fail a call while down, reconnect, and verify the failed call is never replayed.
  await lab.stopProxy();
  const dropped = await turn(page, call('echo', 2, 'ws-while-down'));
  await dropped.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(dropped.getByRole('status')).toHaveText('sample.echo failed');

  await lab.startProxy('websocket');
  await page.getByTitle('Server settings', { exact: true }).click();
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();

  const afterReconnect = await turn(page, call('echo', 3, 'ws-after-reconnect'));
  await afterReconnect.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(afterReconnect.getByRole('status')).toHaveText('sample.echo finished');
  expect(calls().map(c => c.args.message)).toEqual(['ws-ok', 'ws-after-reconnect']);
});

test('manual attach failure shows Failed and does not insert a fake receipt', async ({ lab }) => {
  const { page } = lab;
  const draft = page.getByPlaceholder('Message');
  await draft.fill('keep my draft');
  await lab.connect('sse');

  const card = await turn(page, call('echo', 1, 'attach-will-fail'));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');

  // Remove upload input and drop-zone wrapper while keeping the draft textarea so attachFile returns false.
  await page.evaluate(() => {
    const form = document.querySelector('form');
    const textarea = document.querySelector('textarea');
    document.querySelector('input[type="file"]')?.remove();
    if (textarea) textarea.removeAttribute('id');
    if (form && textarea) {
      const box = document.createElement('div');
      box.append(textarea);
      form.replaceWith(box);
    }
  });

  const attachBtn = card.locator('.attach-file-button');
  await attachBtn.click();
  await expect(attachBtn).toHaveText('Failed');
  await expect(attachBtn).toHaveClass(/attach-error/);
  await expect(draft).toHaveValue('keep my draft');
});

test('server config derives default URL from resolved streamable-http transport', async ({ lab }) => {
  const { page, worker } = lab;
  const extensionId = new URL(worker.url()).host;

  await worker.evaluate(async () => {
    await chrome.storage.local.remove('mcpServerUrl');
    await chrome.storage.local.set({ mcpConnectionType: 'streamable-http' });
  });

  const optionsPage = await page.context().newPage();
  await optionsPage.goto(`chrome-extension://${extensionId}/options/index.html`);
  const serverCard = optionsPage.locator('section', { hasText: 'MCP server' });
  await expect(serverCard.getByPlaceholder('http://localhost:3006/sse')).toHaveValue('http://localhost:3006/mcp');
  await expect(serverCard.locator('select')).toHaveValue('streamable-http');
  await optionsPage.close();
});
