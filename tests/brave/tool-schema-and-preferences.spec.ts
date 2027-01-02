import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from '@playwright/test';
import { call, isFirefox, test, turn } from './fixture';

function readJsonl(filePath: string) {
  if (!existsSync(filePath)) return [];
  const content = readFileSync(filePath, 'utf8').trim();
  if (!content) return [];
  return content.split('\n').map(line => JSON.parse(line) as { name: string; args: Record<string, unknown> });
}

test('provider-scoped enablement isolates disabled state across two local proxies', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect('streamable-http');

  // Uncheck sample.echo on proxy 1 and verify execution is blocked as disabled.
  const toggle = page.getByRole('checkbox', { name: 'Enable echo' }).first();
  await toggle.click();
  await expect(toggle).not.toBeChecked();

  const blocked = await turn(page, call('echo', 1, 'blocked-on-proxy1'));
  await blocked.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(blocked.getByRole('status')).toHaveText('dreamwalk.run failed');
  await expect(blocked).toContainText(/disabled/i);
  expect(calls()).toHaveLength(0);

  // Spawn a second local proxy on a free port with its own isolated HOME/config/calls.jsonl.
  const root2 = mkdtempSync(join(tmpdir(), 'dreamwalk-brave-p2-'));
  const log2 = info.outputPath('proxy2.log');
  const record2 = join(root2, 'calls.jsonl');
  const socket2 = createServer(connection => connection.destroy());
  let proxy2: ReturnType<typeof spawn> | undefined;

  try {
    socket2.listen(0, '127.0.0.1');
    await once(socket2, 'listening');
    const port2 = (socket2.address() as AddressInfo).port;
    const origin2 = `http://127.0.0.1:${port2}`;
    mkdirSync(join(root2, '.dreamwalk'));
    writeFileSync(
      join(root2, '.dreamwalk/config.json'),
      JSON.stringify({
        mcpServers: {
          sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root2] },
        },
      }),
    );
    await new Promise<void>(done => socket2.close(() => done()));

    await page.context().route(`http://127.0.0.1:${port2}/**`, route => route.continue());

    proxy2 = spawn(process.execPath, ['scripts/dreamwalk.mjs', '--host', '127.0.0.1', '--port', String(port2)], {
      env: { HOME: root2, USERPROFILE: root2, PATH: process.env.PATH },
    });
    for (const stream of [proxy2.stdout!, proxy2.stderr!]) stream.on('data', data => appendFileSync(log2, data));
    await expect.poll(() => existsSync(log2) && readFileSync(log2, 'utf8').includes('Listening on')).toBe(true);

    // Connect to proxy 2: sample.echo must start enabled independently of proxy 1.
    await page.getByTitle('Server settings', { exact: true }).click();
    await page.getByRole('textbox', { name: 'Server URI' }).fill(`${origin2}/mcp`);
    await page.getByRole('button', { name: 'Save & Reconnect' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await page.getByPlaceholder('Search tools...').fill('echo');
    await expect(toggle).toBeChecked();
    await page.screenshot({ path: info.outputPath('proxy2-enabled.png') });

    const okOnProxy2 = await turn(page, call('echo', 2, 'allowed-on-proxy2'));
    await okOnProxy2.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(okOnProxy2.getByRole('status')).toHaveText('dreamwalk.run finished');
    expect(readJsonl(record2).map(c => c.name)).toEqual(['echo']);
    expect(calls()).toHaveLength(0);

    // Switch back to proxy 1: sample.echo must still be unchecked/disabled.
    await page.getByTitle('Server settings', { exact: true }).click();
    await page.getByRole('textbox', { name: 'Server URI' }).fill(`${lab.origin}/mcp`);
    await page.getByRole('button', { name: 'Save & Reconnect' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    await page.getByPlaceholder('Search tools...').fill('echo');
    await expect(toggle).not.toBeChecked();
    await page.screenshot({ path: info.outputPath('proxy1-restored-disabled.png') });
  } finally {
    if (socket2.listening) socket2.close();
    if (proxy2 && proxy2.exitCode === null && proxy2.signalCode === null) {
      const stopped = once(proxy2, 'close');
      proxy2.kill();
      const force = setTimeout(() => proxy2?.kill('SIGKILL'), 2000);
      await stopped;
      clearTimeout(force);
    }
    rmSync(root2, { recursive: true, force: true });
  }
});

test('options local bridge surfaces legacy restrictions and explicit policy state', async ({ lab }, info) => {
  test.skip(
    isFirefox,
    'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
  );
  const { page, worker } = lab;

  const optionsPage = await page.context().newPage();
  await optionsPage.goto(new URL('/options/index.html', worker.url()).href);

  await worker.evaluate(async () => {
    await chrome.storage.local.set({ mcpTrustedBridges: ['sse'] });
  });
  await optionsPage.reload();

  const legacyNote = optionsPage.getByRole('note');
  await expect(legacyNote).toBeVisible();
  await expect(legacyNote).toContainText('Legacy shared proxy restrictions are still active');
  const clearBtn = optionsPage.getByRole('button', { name: 'Clear legacy proxy restrictions' });
  await expect(clearBtn).toBeVisible();

  await clearBtn.click();
  await expect(legacyNote).toHaveCount(0);
  const afterClear = await worker.evaluate(async () =>
    chrome.storage.local.get(['mcpTrustedBridges', 'mcpAllowedTools']),
  );
  expect(afterClear.mcpTrustedBridges).toBeUndefined();
  expect(afterClear.mcpAllowedTools).toBeUndefined();

  // Switch Local MCP bridge to loopback (matching tests/brave/tools.spec.ts since chrome.permissions.request prompts)
  // and verify explicit policy state is displayed cleanly.
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ mcpBridgeMode: 'loopback' });
  });
  await optionsPage.reload();
  const bridgeCard = optionsPage.locator('section', { hasText: 'Local MCP bridge' });
  await expect(optionsPage.getByLabel('Trust this bridge for automatic read-only tool calls')).not.toBeChecked();
  await expect(bridgeCard).toContainText(
    /local_default_deny|default[- ]deny|untrusted|not trusted|explicit policy|no explicit policy/i,
  );
  await optionsPage.screenshot({ path: info.outputPath('local-bridge-policy.png'), fullPage: true });
  await optionsPage.close();
});
