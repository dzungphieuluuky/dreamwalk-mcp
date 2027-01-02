import { expect } from '@playwright/test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from './fixture';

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

    // Approve via the Brave extension's mcp:resolve-daemon-approval route
    const ext = await page.context().newPage();
    await ext.goto(new URL('/options/index.html', worker.url()).href);
    const approveRes = await ext.evaluate(async id => {
      return chrome.runtime.sendMessage({
        type: 'mcp:resolve-daemon-approval',
        payload: { id, approved: true },
        origin: 'options',
        timestamp: Date.now(),
      });
    }, approvalId);
    await ext.close();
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
