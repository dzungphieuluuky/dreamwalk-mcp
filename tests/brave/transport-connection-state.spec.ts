import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from '@playwright/test';
import { call, test, turn, turnAndRun } from './fixture';

test('streamable-http explicit transport executes cleanly with draft preservation and reconnects when switching to sse', async ({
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

  // Switch transport/endpoint to SSE and confirm reconnect executes against the new transport.
  const sseEndpoint = await lab.startProxy('sse');
  await settings.click();
  await page.getByLabel('Connection Type').selectOption('sse');
  await page.getByRole('textbox', { name: 'Server URI' }).fill(sseEndpoint);
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();

  const second = await turn(page, call('echo', 2, 'sse-after-switch'));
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

  await lab.connect('sse');
  await expect(optionsPage.getByText('Connected', { exact: true })).toBeVisible();

  // Stop proxy and verify both sidebar and Options reflect disconnected/error.
  await lab.stopProxy();
  await expect(page.getByText(/Disconnected|Error|Reconnecting/i).first()).toBeVisible({ timeout: 15_000 });
  await expect(optionsPage.getByText('Disconnected', { exact: true })).toBeVisible({ timeout: 15_000 });

  // Restart proxy and reconnect; verify both return to Connected with no stale disconnected flicker.
  const sseEndpoint = await lab.startProxy('sse');
  await page.getByTitle('Server settings', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Server URI' }).fill(sseEndpoint);
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();

  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(optionsPage.getByText('Connected', { exact: true })).toBeVisible();

  await optionsPage.screenshot({ path: info.outputPath('options-recovered.png') });
  await page.screenshot({ path: info.outputPath('sidebar-recovered.png') });
  await optionsPage.close();
});

test('instructions tab reflects proxy-reported host OS provenance cleanly', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect('sse');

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
  await expect(page.getByText(/Disconnected|Error|Reconnecting/i).first()).toBeVisible({ timeout: 15000 });
  await expect(draft).toHaveValue('Unsaved draft');
  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel.locator('pre')).toHaveText('Unsaved draft');
  await edit.click();
  await draft.fill('Discard this edit');
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(panel.locator('pre')).toHaveText('Unsaved draft');
});

test('resumable SSE recovers an in-flight sample.slow call across an abrupt drop in Brave without duplication or draft loss', async ({
  lab,
}, info) => {
  const { page, calls } = lab;
  const proxyEndpoint = await lab.startProxy('sse');
  const target = new URL(proxyEndpoint);
  const resumedIds: string[] = [];
  let droppedOnce = false;
  let activeSse: { clientRes: http.ServerResponse; proxyRes: http.IncomingMessage } | null = null;

  const relay = http.createServer((clientReq, clientRes) => {
    if (clientReq.method === 'GET' && clientReq.url === '/sse') {
      const lastId = clientReq.headers['last-event-id'];
      if (typeof lastId === 'string' && lastId) {
        resumedIds.push(lastId);
      }
    }
    const proxyReq = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: clientReq.method,
        path: clientReq.url,
        headers: { ...clientReq.headers, host: target.host },
      },
      proxyRes => {
        const isSse = clientReq.method === 'GET' && clientReq.url === '/sse';
        if (isSse && !droppedOnce) {
          activeSse = { clientRes, proxyRes };
        }
        clientRes.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        clientRes.flushHeaders();
        proxyRes.pipe(clientRes);
      },
    );
    proxyReq.on('error', () => {
      if (!clientRes.destroyed && !clientRes.writableEnded) clientRes.destroy();
    });
    clientReq.pipe(proxyReq);
  });

  await new Promise<void>(resolveListen => relay.listen(0, '127.0.0.1', () => resolveListen()));
  const relayPort = (relay.address() as AddressInfo).port;
  const relayEndpoint = `http://127.0.0.1:${relayPort}/sse`;

  try {
    await page.context().route(
      u => u.host === `127.0.0.1:${relayPort}`,
      route => route.continue(),
    );

    const settings = page.getByTitle('Server settings', { exact: true });
    await settings.click();
    await page.getByLabel('Connection Type').selectOption('sse');
    await page.getByRole('textbox', { name: 'Server URI' }).fill(relayEndpoint);
    await page.getByRole('button', { name: 'Save & Reconnect' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();

    const composer = page.locator('#prompt-textarea');
    await composer.fill('Draft survives SSE resume');

    const card = await turn(page, call('slow', 1, 'brave-sse-resumed'));
    await card.getByRole('button', { name: 'Run', exact: true }).click();

    await expect.poll(() => calls().length, { timeout: 10_000 }).toBe(1);
    expect(activeSse).not.toBeNull();
    droppedOnce = true;
    activeSse!.proxyRes.destroy();
    activeSse!.clientRes.destroy();
    activeSse = null;

    await expect.poll(() => resumedIds.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    expect(resumedIds[0]).toMatch(/^[^:\s]+:[^:\s]+:\d+$/);

    await expect(card.getByRole('status')).toHaveText('sample.slow finished', { timeout: 15_000 });
    expect(calls()).toHaveLength(1);
    await expect(composer).toHaveValue('Draft survives SSE resume');

    await page.screenshot({ path: info.outputPath('sse-resumed.png') });
  } finally {
    relay.closeAllConnections?.();
    await new Promise<void>(resolveClose => relay.close(() => resolveClose()));
  }
});

test('flapping WebSocket connection escalates reconnect backoff and recovers immediately on manual switch in Brave', async ({
  lab,
}, info) => {
  const { page, calls } = lab;
  const { acceptKey, createFrameDecoder, encodeFrame } = (await import(
    pathToFileURL(resolve('scripts/proxy/ws-frame.mjs')).href
  )) as {
    acceptKey(key: string): string;
    encodeFrame(opcode: number, payload?: Buffer | string): Buffer;
    createFrameDecoder(opts?: {
      onMessage?: (text: string) => void;
      onPing?: (payload: Buffer) => void;
      onClose?: (code: number) => void;
    }): (chunk: Buffer) => void;
  };

  const arrivals: number[] = [];
  const flapServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  flapServer.on('upgrade', (req, socket, head) => {
    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string') {
      socket.destroy();
      return;
    }
    arrivals.push(Date.now());
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(wsKey)}`,
    ];
    const offered = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (offered.includes('mcp-v1')) {
      headers.push('Sec-WebSocket-Protocol: mcp-v1');
    }
    socket.write(headers.join('\r\n') + '\r\n\r\n');

    const safeWrite = (frame: Buffer) => {
      if (!socket.destroyed && socket.writable) socket.write(frame);
    };
    const decode = createFrameDecoder({
      onMessage(text) {
        let msg: { id?: number | string; method?: string; params?: { protocolVersion?: string } };
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        if (msg.id === undefined) return;
        if (msg.method === 'initialize') {
          safeWrite(
            encodeFrame(
              0x1,
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'flappy', version: '1' },
                },
              }),
            ),
          );
        } else if (msg.method === 'tools/list') {
          safeWrite(
            encodeFrame(
              0x1,
              JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: 'sample.echo',
                      description: 'Echo',
                      inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
                    },
                  ],
                },
              }),
            ),
          );
          const dropTimer = setTimeout(() => socket.destroy(), 150);
          dropTimer.unref?.();
        } else if (msg.method === 'ping') {
          safeWrite(encodeFrame(0x1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })));
        }
      },
      onPing(payload) {
        safeWrite(encodeFrame(0xa, payload));
      },
      onClose() {
        const closePayload = Buffer.alloc(2);
        closePayload.writeUInt16BE(1000, 0);
        safeWrite(encodeFrame(0x8, closePayload));
        socket.end();
      },
    });
    if (head && head.length > 0) decode(head);
    socket.on('data', chunk => decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  });

  await new Promise<void>(resolveListen => flapServer.listen(0, '127.0.0.1', () => resolveListen()));
  const flapPort = (flapServer.address() as AddressInfo).port;
  const flapEndpoint = `ws://127.0.0.1:${flapPort}/message`;

  try {
    await page.context().route(
      u => u.host === `127.0.0.1:${flapPort}`,
      route => route.continue(),
    );

    const settings = page.getByTitle('Server settings', { exact: true });
    await settings.click();
    await page.getByLabel('Connection Type').selectOption('websocket');
    await page.getByRole('textbox', { name: 'Server URI' }).fill(flapEndpoint);
    await page.getByRole('button', { name: 'Save & Reconnect' }).click();

    await expect.poll(() => arrivals.length, { timeout: 25_000 }).toBeGreaterThanOrEqual(4);
    const gap1 = arrivals[1]! - arrivals[0]!;
    const gap2 = arrivals[2]! - arrivals[1]!;
    const gap3 = arrivals[3]! - arrivals[2]!;
    expect(gap2).toBeGreaterThan(gap1);
    expect(gap3).toBeGreaterThan(gap2);

    const healthyEndpoint = await lab.startProxy('websocket');
    await settings.click();
    await page.getByLabel('Connection Type').selectOption('websocket');
    await page.getByRole('textbox', { name: 'Server URI' }).fill(healthyEndpoint);
    await page.getByRole('button', { name: 'Save & Reconnect' }).click();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();

    const card = await turn(page, call('echo', 2, 'recovered-after-flap'));
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('sample.echo finished');
    expect(calls().map(c => c.name)).toEqual(['echo']);

    await page.screenshot({ path: info.outputPath('ws-flap-recovered.png') });
  } finally {
    flapServer.closeAllConnections?.();
    await new Promise<void>(resolveClose => flapServer.close(() => resolveClose()));
  }
});

test.describe('RTK default instructions & command guardrail', () => {
  test.use({ automation: { autoExecute: true } });

  test('injects default RTK instructions and allows read-only rtk commands while blocking unsafe ones', async ({
    lab,
  }, info) => {
    const { page, calls } = lab;
    await lab.connect('sse');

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
    expect(text).toContain('rtk bypass');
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
        JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: id }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        JSON.stringify({ type: 'function_call_end', call_id: id }),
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
    await lab.connect('sse');

    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    const guardrail = page.locator('#command-guardrail-toggle');
    if (!(await guardrail.isChecked())) {
      await page.getByText('Command Guardrail', { exact: true }).click();
    }
    await expect(guardrail).toBeChecked();
    await page.locator('.mcp-close-button').click();

    const cmdCall = (id: number, command: string, cwd?: string) =>
      [
        JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: id }),
        JSON.stringify({ type: 'parameter', key: 'command', value: command }),
        ...(cwd !== undefined ? [JSON.stringify({ type: 'parameter', key: 'cwd', value: cwd })] : []),
        JSON.stringify({ type: 'function_call_end', call_id: id }),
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
