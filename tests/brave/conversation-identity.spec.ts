import { isFirefox, test, turn, restartWorker, turnAndRun, call } from './fixture';
import { expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test.describe('Phase 4 conversation, call, and attempt identity', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });

  test('ephemeral /new -> /c/promoted-4 preserves active delivery and isolates /c/other-4', async ({ lab }) => {
    const { page } = lab;
    await page.route('https://chatgpt.com/new', route => route.fulfill({ path: resolve('tests/brave/chat.html') }));
    await page.goto('https://chatgpt.com/new');
    await expect(page.getByTitle('Server settings', { exact: true })).toBeVisible();
    await lab.connect();

    const longMessage = Array.from({ length: 1200 }, (_, i) => `line-${i + 1}: artifact-payload-0123456789abcdef`).join(
      '\n',
    );
    const cards = await turnAndRun(page, call('echo', 401, longMessage));
    await expect(cards.first().getByRole('status')).toHaveText('dreamwalk.run finished');

    // Promote ephemeral /new URL to concrete chat URL while delivery is in progress
    await page.evaluate(() => {
      window.history.pushState({}, '', '/c/promoted-4');
    });
    expect(page.url()).toBe('https://chatgpt.com/c/promoted-4');

    // Draft remains safe and delivery completes with exactly 1 call, 1 upload, 1 submission
    await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(1);
    expect(lab.calls().filter(c => c.args.message === longMessage)).toHaveLength(1);
    expect(await page.evaluate(() => window.uploads.length)).toBe(1);
    const sentText = await page.evaluate(() => window.submissions[0] + '');
    const uploadText = await page.evaluate(() => window.uploads[0].text());
    expect(sentText + '\n' + uploadText).toContain('artifact "');

    // Create a second artifact on /c/promoted-4 and verify /c/other-4 cannot read it.
    const scopedCards = await turnAndRun(page, call('echo', 402, longMessage));
    await expect(scopedCards.first().getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(2);
    const scopedText =
      (await page.evaluate(() => window.submissions[1] + '')) +
      '\n' +
      (await page.evaluate(() => window.uploads[1].text()));
    const artifactId = scopedText.match(/artifact "([^"]+)"/)?.[1];
    expect(artifactId).toBeTruthy();

    // Follow-up mcp.artifact lookup stays readable inside /c/promoted-4
    const lookupCall = [
      '```js',
      '// @dw:run CONV4 #403',
      `return await mcp.artifact(${JSON.stringify(artifactId)}, 1, 3);`,
      '// @dw:end CONV4 #403',
      '```',
    ].join('\n');
    const lookupCards = await turnAndRun(page, lookupCall);
    await expect(lookupCards.first().getByRole('status')).toHaveText('dreamwalk.run finished');
    await lookupCards.first().getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(lookupCards.first().locator('.result-pre')).toContainText('line-1:');

    // Switching to another concrete conversation isolates stored artifacts
    await page.evaluate(() => {
      window.history.pushState({}, '', '/c/other-4');
    });
    const isolatedCall = [
      '```js',
      '// @dw:run CONV4 #404',
      `return await mcp.artifact(${JSON.stringify(artifactId)}, 1, 3);`,
      '// @dw:end CONV4 #404',
      '```',
    ].join('\n');
    const isolatedCards = await turnAndRun(page, isolatedCall);
    await expect(isolatedCards.first().getByRole('status')).toHaveText('dreamwalk.run finished');
    await isolatedCards.first().getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(isolatedCards.first().locator('.result-pre')).toHaveText('null');
  });

  test('promotes exact execution status after worker restart without replaying the call', async ({ lab }) => {
    test.skip(
      isFirefox,
      'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
    );
    const { page, worker } = lab;
    await page.route('https://chatgpt.com/new', route => route.fulfill({ path: resolve('tests/brave/chat.html') }));
    await page.goto('https://chatgpt.com/new');
    await lab.connect();
    const draft = page.getByPlaceholder('Message');
    await draft.fill('Keep my draft');
    const command = call('echo', 404, 'restart-promotion');
    const card = await turnAndRun(page, command);
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');

    const options = await page.context().newPage();
    await options.goto(new URL('/options/index.html', worker.url()).href);
    await restartWorker(options, worker);
    const status = () =>
      options.evaluate(async scopeUrl => {
        const calls = [
          {
            callId: '404',
            toolName: 'dreamwalk.run',
            args: { code: 'return await mcp.sample.echo({ message: "restart-promotion" });' },
          },
        ];
        const response = await chrome.runtime.sendMessage({
          type: 'mcp:get-execution-status',
          payload: { scopeUrl, calls },
        });
        return response.payload.statuses[0].status;
      }, page.url());
    await expect.poll(status).toBe('succeeded');
    await options.close();

    await expect(await turn(page, command)).toContainText(/Already executed/i);
    await expect(draft).toHaveValue('Keep my draft');
    expect(lab.calls().filter(c => c.name === 'echo')).toHaveLength(1);
    expect(await page.evaluate(() => window.submissions)).toHaveLength(0);
  });

  test('retry attempts on the same card run cleanly without duplication', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();

    const cards = await turnAndRun(page, call('fail', 501, 'SECRET_RETRY'));
    await expect(cards.first().getByRole('status')).toHaveText('dreamwalk.run failed');

    // Retry on the same card
    const retryBtn = cards
      .first()
      .getByRole('button', { name: /Run|Retry/i })
      .first();
    await retryBtn.click();
    await expect.poll(() => lab.calls().filter(c => c.name === 'fail').length, { timeout: 10000 }).toBe(2);
  });

  test('provider-scoped dedupe blocks replay on same proxy and allows same call on a second proxy', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    // First mutating call on proxy 1
    const first = await turnAndRun(page, call('write', 601, 'provider-scope-payload'));
    await expect(first.first().getByRole('status')).toHaveText('dreamwalk.run finished');
    expect(lab.calls().filter(c => c.name === 'write')).toHaveLength(1);

    // Automated replay on the same proxy should be blocked
    await turn(page, call('write', 601, 'provider-scope-payload'));
    await page.waitForTimeout(800);
    expect(lab.calls().filter(c => c.name === 'write')).toHaveLength(1);

    // Start a second isolated proxy on a different port
    const secondRoot = mkdtempSync(join(tmpdir(), 'dreamwalk-brave-p2-'));
    const secondRecord = join(secondRoot, 'calls.jsonl');
    const socket = createServer(conn => conn.destroy());
    let secondProxy: ReturnType<typeof spawn> | undefined;
    try {
      socket.listen(0, '127.0.0.1');
      await once(socket, 'listening');
      const port2 = (socket.address() as AddressInfo).port;
      await new Promise<void>(done => socket.close(() => done()));
      mkdirSync(join(secondRoot, '.dreamwalk'));
      writeFileSync(
        join(secondRoot, '.dreamwalk/config.json'),
        JSON.stringify({
          mcpServers: {
            sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), secondRoot] },
          },
        }),
      );
      let log = '';
      secondProxy = spawn(process.execPath, ['scripts/dreamwalk.mjs', '--host', '127.0.0.1', '--port', String(port2)], {
        env: { HOME: secondRoot, USERPROFILE: secondRoot, PATH: process.env.PATH },
      });
      secondProxy.stdout?.on('data', d => (log += d.toString()));
      secondProxy.stderr?.on('data', d => (log += d.toString()));
      await expect.poll(() => log.includes('Listening on'), { timeout: 10000 }).toBe(true);

      // Allow requests to the second isolated loopback proxy past fixture's catch-all route
      await page.context().route(`http://127.0.0.1:${port2}/**`, route => route.continue());

      // Reconnect UI to second proxy
      const settings = page.getByTitle('Server settings', { exact: true });
      await settings.click();
      await page.getByRole('textbox', { name: 'Server URI' }).fill(`http://127.0.0.1:${port2}/mcp`);
      await page.getByRole('button', { name: 'Save & Reconnect' }).click();
      await expect(page.getByText('Connected', { exact: true })).toBeVisible();

      // Same tool + args + call_id should execute cleanly against proxy 2
      const second = await turnAndRun(page, call('write', 601, 'provider-scope-payload'));
      await expect(second.first().getByRole('status')).toHaveText('dreamwalk.run finished');
      const p2Calls = existsSync(secondRecord)
        ? readFileSync(secondRecord, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(l => JSON.parse(l))
        : [];
      expect(p2Calls.filter((c: { name: string }) => c.name === 'write')).toHaveLength(1);
      await page.screenshot({ path: info.outputPath('provider-scope.png'), fullPage: true });
    } finally {
      if (secondProxy && secondProxy.exitCode === null && secondProxy.signalCode === null) {
        const stopped = once(secondProxy, 'close');
        secondProxy.kill();
        const force = setTimeout(() => secondProxy?.kill('SIGKILL'), 2000);
        await stopped;
        clearTimeout(force);
      }
      rmSync(secondRoot, { recursive: true, force: true });
    }
  });
});
