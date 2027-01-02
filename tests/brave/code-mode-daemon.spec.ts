import { expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { call, isFirefox, test, turn } from './fixture';

const tempDirs: string[] = [];

test.afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

test('Code Mode daemon: reverse browser_* RPC, multi-root bwrap sandbox, and taint-triggered mid-script approval', async ({
  lab,
}) => {
  const { page, worker, origin } = lab;
  await lab.connect();

  // Wait for the extension's background SSE reverse-bridge to connect to /v1/events?role=bridge
  await expect
    .poll(
      async () => {
        const res = await fetch(`${origin}/v1/health`);
        if (!res.ok) return false;
        const body = (await res.json()) as { bridgeConnected?: boolean; sandbox?: { available?: boolean } };
        return body.bridgeConnected === true;
      },
      { timeout: 10_000 },
    )
    .toBe(true);

  const health = (await (await fetch(`${origin}/v1/health`)).json()) as {
    sandbox: { available: boolean; kind: string };
  };

  // Start a local TCP server that the sandboxed guest must NOT be able to reach (--unshare-net)
  let tcpReached = false;
  const tcpServer = createServer(sock => {
    tcpReached = true;
    sock.end('REACHED');
  });
  await new Promise<void>(resolve => tcpServer.listen(0, '127.0.0.1', resolve));
  const blockedPort = (tcpServer.address() as { port: number }).port;

  const base = mkdtempSync(join(tmpdir(), 'dw-brave-cm-'));
  tempDirs.push(base);
  const rootA = join(base, 'root-a');
  const rootB = join(base, 'root-b');
  mkdirSync(rootA);
  mkdirSync(rootB);
  const inputPath = join(rootA, 'input.txt');
  const outputPath = join(rootB, 'output.txt');
  writeFileSync(inputPath, 'multi-root-seed');

  const convId = 'brave-code-mode-e2e';
  const mountRes = await fetch(`${origin}/v1/sessions/${encodeURIComponent(convId)}/roots`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roots: [rootA, rootB] }),
  });
  expect(mountRes.status).toBe(200);

  try {
    // Launch a single Code Mode script that:
    // 1. Reads rootA and writes rootB (multi-root)
    // 2. Verifies /etc/passwd & outbound TCP are blocked by real bwrap
    // 3. Calls mcp.browser.list_tabs() and mcp.browser.read_tab() via Brave extension reverse RPC (taints session!)
    // 4. Calls mutating mcp.fs.edit() which MUST pause mid-script awaiting approval
    const runPromise = fetch(`${origin}/v1/sessions/${encodeURIComponent(convId)}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sandboxMode: health.sandbox.available ? 'strict' : 'unsandboxed',
        timeoutMs: 30_000,
        code: `
          const fs = await import('node:fs');
          const net = await import('node:net');

          const seed = await mcp.fs.read({ path: ${JSON.stringify(inputPath)} });

          let passwdBlocked = false;
          try { fs.readFileSync('/etc/passwd', 'utf8'); } catch { passwdBlocked = true; }

          const netBlocked = await new Promise(resolve => {
            const s = net.connect({ host: '127.0.0.1', port: ${blockedPort} });
            const t = setTimeout(() => { s.destroy(); resolve(true); }, 1000);
            s.on('data', () => { clearTimeout(t); s.destroy(); resolve(false); });
            s.on('error', () => { clearTimeout(t); resolve(true); });
          });

          const tabsRes = await mcp.browser.list_tabs({});
          const tabsText = tabsRes?.content?.[0]?.text ?? '';
          const parsedTabs = JSON.parse(tabsText);
          const tabList = parsedTabs.tabs || parsedTabs;
          const chatTab = tabList.find(t => String(t.url || '').includes('chatgpt.com')) || tabList[0];
          const readRes = await mcp.browser.read_tab({ tabId: chatTab.tabId ?? chatTab.id });
          const readText = String(readRes?.content?.[0]?.text ?? '');

          // Now session is tainted — this mutating edit must pause until approved!
          await mcp.fs.edit({
            mode: 'write',
            path: ${JSON.stringify(outputPath)},
            content: 'after-approval:' + seed.content[0].text.includes('multi-root-seed'),
          });

          return {
            passwdBlocked,
            netBlocked,
            tabCount: tabList.length,
            listOk: !tabsRes?.isError && Boolean(chatTab && String(chatTab.url || '').includes('chatgpt.com')),
            readIsError: Boolean(readRes?.isError),
            readText: readText.slice(0, 300),
            readRoutedThroughBrave:
              readText.includes('Dreamwalk') || readText.includes('Allow access'),
          };
        `,
      }),
    }).then(r => r.json());

    // Wait for mid-script approval pause triggered by taint from browser_read_tab
    let approvalId = '';
    await expect
      .poll(
        async () => {
          const res = await fetch(`${origin}/v1/approvals?conversationId=${encodeURIComponent(convId)}`);
          const data = (await res.json()) as {
            approvals: Array<{ id: string; toolName: string; tainted: boolean }>;
          };
          const hit = data.approvals.find(a => a.toolName === 'dreamwalk.edit' && a.tainted === true);
          if (hit) approvalId = hit.id;
          return Boolean(hit);
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // Output file must NOT exist yet while paused awaiting approval
    let existsBefore = false;
    try {
      readFileSync(outputPath, 'utf8');
      existsBefore = true;
    } catch {
      existsBefore = false;
    }
    expect(existsBefore).toBe(false);

    // Approve via the Brave extension's mcp:resolve-daemon-approval route (or directly from the
    // Firefox background context since Playwright cannot drive moz-extension:// pages).
    let approveRes: unknown;
    if (isFirefox) {
      approveRes = await worker.evaluate(
        async ({ baseOrigin, id }) => {
          const res = await fetch(`${baseOrigin}/v1/approvals/${encodeURIComponent(id)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approved: true }),
          });
          return { success: res.ok, status: res.status, data: await res.json().catch(() => null) };
        },
        { baseOrigin: origin, id: approvalId },
      );
    } else {
      const ext = await page.context().newPage();
      await ext.goto(new URL('/options/index.html', worker.url()).href);
      approveRes = await ext.evaluate(async id => {
        return chrome.runtime.sendMessage({
          type: 'mcp:resolve-daemon-approval',
          payload: { id, approved: true },
          origin: 'options',
          timestamp: Date.now(),
        });
      }, approvalId);
      await ext.close();
    }
    expect(approveRes).toMatchObject({ success: true });

    const runResult = (await runPromise) as {
      ok: boolean;
      tainted: boolean;
      error?: string;
      sandbox: { mode: string; kind: string };
      value?: {
        passwdBlocked: boolean;
        netBlocked: boolean;
        tabCount: number;
        listOk?: boolean;
        readIsError?: boolean;
        readText?: string;
        readRoutedThroughBrave?: boolean;
      };
    };
    expect(runResult.ok, runResult.error).toBe(true);
    expect(runResult.tainted).toBe(true);
    if (health.sandbox.available && process.platform === 'linux') {
      expect(runResult.sandbox.kind).toBe('bwrap');
      expect(runResult.value?.passwdBlocked).toBe(true);
      expect(runResult.value?.netBlocked).toBe(true);
    }
    expect(runResult.value?.tabCount).toBeGreaterThan(0);
    expect(runResult.value?.listOk).toBe(true);
    expect(
      runResult.value?.readRoutedThroughBrave,
      `readIsError=${runResult.value?.readIsError} text=${runResult.value?.readText}`,
    ).toBe(true);
    expect(tcpReached).toBe(false);
    expect(readFileSync(outputPath, 'utf8')).toBe('after-approval:true');
  } finally {
    await new Promise<void>(resolve => tcpServer.close(() => resolve()));
  }
});

test('shows tool_unavailable proxy upgrade guidance (not tool_disabled or self-reflection) when proxy omits dreamwalk.run', async ({
  lab,
}, info) => {
  const { page } = lab;
  const sock = createServer(conn => conn.destroy());
  sock.listen(0, '127.0.0.1');
  await once(sock, 'listening');
  const port = (sock.address() as AddressInfo).port;
  await new Promise<void>(done => sock.close(() => done()));

  const homeRoot = mkdtempSync(join(tmpdir(), 'dw-brave-nocm-'));
  tempDirs.push(homeRoot);
  mkdirSync(join(homeRoot, '.dreamwalk'), { recursive: true });
  writeFileSync(
    join(homeRoot, '.dreamwalk', 'config.json'),
    JSON.stringify({
      mcpServers: {
        sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), homeRoot, 'sample'] },
      },
    }),
  );

  let log = '';
  const proxy = spawn(
    process.execPath,
    ['scripts/dreamwalk.mjs', '--host', '127.0.0.1', '--port', String(port), '--no-code-mode'],
    { env: { HOME: homeRoot, USERPROFILE: homeRoot, PATH: process.env.PATH } },
  );
  proxy.stdout?.on('data', d => (log += d.toString()));
  proxy.stderr?.on('data', d => (log += d.toString()));

  await page.context().route(`http://127.0.0.1:${port}/**`, route => route.continue());

  try {
    await expect.poll(() => log.includes('Listening on'), { timeout: 15_000 }).toBe(true);

    const endpoint = `http://127.0.0.1:${port}/mcp`;
    await page.getByTitle('Server settings', { exact: true }).click();
    await page.getByRole('textbox', { name: 'Server URI' }).fill(endpoint);
    await page.getByRole('button', { name: 'Save & Reconnect' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15_000 });

    // Confirm dreamwalk.run is NOT exposed on the --no-code-mode proxy.
    const toolsRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const toolsBody = await toolsRes.text();
    expect(toolsBody).not.toContain('"dreamwalk.run"');

    // Run a // @dw:run card and verify clear proxy-upgrade guidance instead of tool_disabled.
    const card = await turn(page, call('echo', 1, 'should-not-run'));
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run failed');
    await expect(card).toContainText('not exposed by the connected MCP proxy');
    await expect(card).toContainText('Upgrade or restart your local Dreamwalk proxy');
    await expect(card).toContainText('--no-code-mode');
    await expect(card).not.toContainText('Enable it in the Dreamwalk sidebar');
    await expect(card).not.toContainText('SELF-REFLECTION');
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page.screenshot({ path: info.outputPath('tool-unavailable-no-code-mode.png') });
  } finally {
    if (proxy.exitCode === null && proxy.signalCode === null) {
      const closed = once(proxy, 'close');
      proxy.kill();
      const force = setTimeout(() => proxy.kill('SIGKILL'), 2000);
      await closed;
      clearTimeout(force);
    }
  }
});

test('Sidebar Settings → Mounted Roots shows default cwd root in unsandboxed mode, mounts a folder persistently, and honors strict policy via bwrap', async ({
  lab,
}, info) => {
  const { page, origin } = lab;
  const scopeUrl = 'https://chatgpt.com/c/dreamwalk-local';
  const baseDir = mkdtempSync(join(tmpdir(), 'dw-brave-root-ui-'));
  tempDirs.push(baseDir);
  const projectDir = join(baseDir, 'workspaces', 'dreamwalk-mounted-roots-demo-project');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, 'workspace-marker.txt'), 'mounted-via-sidebar');

  // Verify disconnected state notice before connecting.
  await page.getByRole('radio', { name: 'Settings', exact: true }).click();
  await expect(page.getByText('Connect to Dreamwalk daemon to manage roots')).toBeVisible();

  // Switch back to Tools so lab.connect() can observe the Tools tab search input, then connect.
  await page.getByRole('radio', { name: /^Tools/ }).click();
  await lab.connect();
  const health = (await (await fetch(`${origin}/v1/health`)).json()) as {
    defaultMountedRoots: string[];
    defaultSandboxMode: string | null;
    sandbox: { available: boolean; kind: string };
  };
  expect(health.defaultSandboxMode).toBe('unsandboxed');
  expect(health.defaultMountedRoots).toContain(process.cwd());

  await page.getByRole('radio', { name: 'Settings', exact: true }).click();
  const defaultList = page.getByRole('list', { name: 'Default workspace roots' });
  await expect(defaultList).toBeVisible();
  await expect(defaultList).toContainText(process.cwd());
  await expect(defaultList).toContainText('default');

  const rootInput = page.getByRole('textbox', { name: 'Workspace root path' });
  const mountBtn = page.getByRole('button', { name: 'Mount', exact: true });
  await expect(rootInput).toBeVisible();

  // Invalid path shows an inline accessible error.
  await rootInput.fill('/nonexistent/dreamwalk-missing-dir-xyz');
  await mountBtn.click();
  await expect(page.getByRole('alert')).toBeVisible();

  // Mount a realistic long project directory path and verify truncation/no clipping at 320px sidebar width.
  await rootInput.fill(projectDir);
  await mountBtn.click();
  const mountedList = page.getByRole('list', { name: 'Mounted workspace roots' });
  await expect(mountedList).toContainText(projectDir);
  await expect(page.getByRole('button', { name: `Remove root ${projectDir}` })).toBeVisible();
  const hasHorizontalOverflow = await mountedList.evaluate(el => el.scrollWidth > el.clientWidth + 1);
  expect(hasHorizontalOverflow).toBe(false);
  await page.screenshot({ path: info.outputPath('mounted-roots-sidebar.png') });

  // Reload the page and confirm persistence from the daemon SQLite store.
  await page.reload();
  const expand = page.getByTitle('Expand sidebar', { exact: true });
  if (await expand.isVisible().catch(() => false)) await expand.click();
  await page.getByRole('radio', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Mounted workspace roots' })).toContainText(projectDir);

  // Execute // @dw:run in default unsandboxed mode: pwd must match mounted dir and see workspace-marker.txt.
  const unsbxCard = await turn(
    page,
    [
      '```js',
      '// @dw:run BRVRT1 #1',
      `const ok = await mcp.sh({ command: 'pwd && ls' });`,
      `return { okText: ok.content[0].text };`,
      '// @dw:end BRVRT1 #1',
      '```',
    ].join('\n'),
  );
  await unsbxCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(unsbxCard.getByRole('status')).toHaveText('dreamwalk.run finished');
  await unsbxCard.getByRole('button', { name: 'Show details', exact: true }).click();
  const unsbxText = (await unsbxCard.locator('.result-pre').textContent()) ?? '';
  expect(unsbxText).toContain(projectDir);
  expect(unsbxText).toContain('workspace-marker.txt');

  // Enable strict mode via daemon policy API and verify subsequent dreamwalk.run still sees projectDir
  // AND blocks /etc/passwd via real bwrap on Linux.
  try {
    const policyRes = await fetch(`${origin}/v1/policies/${encodeURIComponent(scopeUrl)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandboxMode: 'strict' }),
    });
    expect(policyRes.status).toBe(200);

    const strictCard = await turn(
      page,
      [
        '```js',
        '// @dw:run BRVRT1 #2',
        `const ok = await mcp.sh({ command: 'pwd && ls' });`,
        `const blocked = await mcp.sh({ command: 'cat /etc/passwd' });`,
        `return { okText: ok.content[0].text, passwdIsError: Boolean(blocked.isError), passwdText: blocked.content[0].text };`,
        '// @dw:end BRVRT1 #2',
        '```',
      ].join('\n'),
    );
    await strictCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(strictCard.getByRole('status')).toHaveText('dreamwalk.run finished');
    await strictCard.getByRole('button', { name: 'Show details', exact: true }).click();
    const resultText = (await strictCard.locator('.result-pre').textContent()) ?? '';
    expect(resultText).toContain(projectDir);
    expect(resultText).toContain('workspace-marker.txt');
    if (health.sandbox.available && process.platform === 'linux') {
      expect(resultText).toContain('"passwdIsError": true');
      expect(resultText).not.toContain('root:x:0:0');
    }
    await page.screenshot({ path: info.outputPath('mounted-roots-executed.png') });
  } finally {
    await fetch(`${origin}/v1/policies/${encodeURIComponent(scopeUrl)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandboxMode: null }),
    }).catch(() => {});
    await fetch(`${origin}/v1/sessions/${encodeURIComponent(scopeUrl)}/roots`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roots: [] }),
    }).catch(() => {});
  }
});
