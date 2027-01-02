import { isFirefox, test, turn, turnAndRun, call, openTrace, restartWorker } from './fixture';

test.skip(
  isFirefox,
  'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
);
import { expect } from '@playwright/test';
test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });
test('Trace records a shared delivery without exposing content', async ({ lab }, info) => {
  const panel = await lab.page.context().newPage();
  await panel.setViewportSize({ width: 360, height: 780 });
  await panel.goto(new URL('/options/trace.html', lab.worker.url()).href);
  await lab.connect();
  const arm = await turnAndRun(lab.page, call('echo', 999, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
  await expect.poll(() => lab.page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(1);
  await lab.page.evaluate(() => {
    window.uploads.length = 0;
    window.submissions.length = 0;
    document.querySelector('main > div')?.remove();
  });
  await panel.getByRole('button', { name: 'Clear history' }).click();
  await expect(panel.getByText(/No recent activity/)).toBeVisible();
  await turn(lab.page, [call('echo', 1, 'SECRET_TRACE'), call('echo', 2, 'SECOND')]);
  await expect.poll(() => lab.calls().filter(c => c.args.message !== 'arm-session').length).toBe(2);
  await expect.poll(() => lab.page.evaluate(() => window.submissions.length), { timeout: 14000 }).toBe(1);
  expect(await lab.page.evaluate(() => window.uploads.length)).toBe(2);
  await expect(panel.locator('summary')).toHaveText(['Call 1 · Execution succeeded', 'Call 2 · Execution succeeded']);
  await expect(panel.locator('li').filter({ hasText: /Submission · Confirmed/ })).toBeVisible();
  await panel.screenshot({ path: info.outputPath('panel.png'), fullPage: true });
  await info.attach('counts', { body: String(lab.calls().filter(c => c.args.message !== 'arm-session').length) });
  await expect(panel.getByText(/Batch delivery/)).toHaveCount(1);
  await expect(panel.locator('body')).not.toContainText('SECRET_TRACE');
  expect(JSON.stringify(await lab.worker.evaluate(() => chrome.storage.session.get('automationTrace')))).not.toMatch(
    /SECRET_TRACE|SECOND|sample.echo/,
  );
  await panel.bringToFront();
  await panel.locator('summary').last().press('Enter');
  await panel.keyboard.press('Tab');
  const copy = panel.getByRole('button', { name: 'Copy diagnostics' });
  await expect(copy).toBeFocused();
  await panel.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          window.name = text;
        },
      },
    }),
  );
  await copy.press('Space');
  await expect(panel.getByText('Diagnostics copied.')).toBeVisible();
  const report = await panel.evaluate(() => window.name);
  expect(report).toContain('Call 2');
  expect(report).not.toMatch(/SECRET_TRACE|SECOND|sample.echo|https?:|[a-f0-9]{8}-/);
  await panel.getByRole('button', { name: 'Copy JSON' }).click();
  await expect(panel.getByText('JSON diagnostics copied.')).toBeVisible();
  const jsonReport = await panel.evaluate(() => window.name);
  expect(JSON.parse(jsonReport).schema).toBe(2);
  expect(jsonReport).not.toMatch(/SECRET_TRACE|SECOND|sample.echo|https?:|[a-f0-9]{8}-/);
  await panel.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async () => {
          throw Error('SECRET_TRACE');
        },
      },
    }),
  );
  await copy.click();
  await expect(panel.getByText(/Clipboard unavailable/)).toBeVisible();
  await panel.emulateMedia({ colorScheme: 'dark' });
  await panel.setViewportSize({ width: 400, height: 840 });
  await panel.evaluate(() => (document.body.style.zoom = '2'));
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await panel.screenshot({ path: info.outputPath('dark-zoom.png'), fullPage: true });
  const second = await panel.context().newPage();
  await second.goto(panel.url());
  await expect(second.locator('summary')).toHaveCount(2);
  await second.getByRole('button', { name: 'Clear history' }).click();
  await expect(panel.getByText(/No recent activity/)).toBeVisible();
  await panel.reload();
  await expect(panel.getByText(/No recent activity/)).toBeVisible();
  expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toHaveLength(2);
});

test('two tabs reuse an ID, retain selection through restart, and preserve a draft', async ({ lab }) => {
  const { page, worker } = lab;
  await lab.connect();
  const panel = await openTrace(lab);
  await turnAndRun(page, call('echo', 7, 'first'));
  await expect(page.locator('.chip').first()).toBeVisible();
  await page.getByPlaceholder('Message').pressSequentially('keep this');
  await expect(panel.getByText(/User draft protected/)).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(other.getByTitle('Server settings', { exact: true })).toBeVisible();
  await turnAndRun(other, call('echo', 7, 'other'));
  await expect(panel.locator('option')).toHaveCount(2);
  await panel.locator('select').selectOption({ index: 1 });
  await expect.poll(() => other.evaluate(() => window.submissions.length)).toBe(1);
  await expect(panel.getByText(/User draft protected/)).toBeVisible();
  await expect(page.getByPlaceholder('Message')).toHaveValue('keep this');
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
  await restartWorker(panel, worker);
  await expect(panel.getByText(/Worker restarted/)).toBeVisible();
  await expect(panel.locator('option')).toHaveCount(2);
  await expect(panel.getByText(/User draft protected/)).toBeVisible();
  await panel.getByRole('button', { name: 'Clear history' }).click();
  await expect(panel.getByText(/No recent activity/)).toBeVisible();
  await panel.reload();
  await expect(panel.getByText(/No recent activity/)).toBeVisible();
  expect(lab.calls()).toHaveLength(2);
});
test.describe('execution guidance', () => {
  test.use({ automation: { autoExecute: true } });

  test('slow execution stays in progress until the response', async ({ lab }, info) => {
    await lab.connect();
    const panel = await openTrace(lab);
    await turnAndRun(lab.page, call('slow', 1, 'slow'));
    await expect.poll(lab.calls).toHaveLength(1);
    await expect(panel.getByText(/Proxy dispatch/)).toBeVisible();
    await expect(panel.locator('summary')).toHaveText('Call 1 · Execution in progress');
    await expect(panel.locator('aside')).toContainText('in progress');
    await panel.screenshot({ path: info.outputPath('running.png') });
    await expect(panel.locator('summary')).toHaveText('Call 1 · Execution succeeded');
    expect(lab.calls()).toHaveLength(1);
  });

  test('a successful call cannot hide another call awaiting approval', async ({ lab }, info) => {
    await lab.connect();
    const panel = await openTrace(lab);
    const arm = await turnAndRun(lab.page, call('echo', 998, 'arm-session'));
    await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
    await lab.page
      .locator('main > div')
      .first()
      .evaluate(el => el.remove());
    await panel.getByRole('button', { name: 'Clear history' }).click();
    await expect(panel.getByText(/No recent activity/)).toBeVisible();
    await lab.page.getByRole('button', { name: /MCP Settings -/ }).click();
    await lab.page.getByText('Command Guardrail', { exact: true }).click();
    await expect(lab.page.locator('#command-guardrail-toggle')).toBeChecked();
    await lab.page.locator('.mcp-close-button').click();
    const cards = await turn(lab.page, [call('echo', 1, 'ok'), call('write', 2, 'approved')]);
    await expect(panel.locator('summary').last()).toContainText('Manual approval required');
    await cards.first().getByRole('button', { name: 'Run', exact: true }).click();
    await expect(panel.locator('summary').filter({ hasText: /^Call 1 · Attempt 2 · Execution/ })).toContainText(
      'Execution succeeded',
    );
    await expect(
      panel
        .locator('summary')
        .filter({ hasText: /^Call 2 · / })
        .last(),
    ).toContainText('Manual approval required');
    await panel.screenshot({ path: info.outputPath('mixed.png') });
    await expect(panel.locator('aside')).toContainText('Call 2 requires manual approval.');
    await expect(panel.locator('aside')).toContainText('Call 1 · Attempt 2 succeeded.');
    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.name),
    ).toEqual(['echo']);
    await cards.last().getByRole('button', { name: 'Run', exact: true }).click();
    await expect(
      panel
        .locator('summary')
        .filter({ hasText: /^Call 2 · / })
        .last(),
    ).toContainText('Execution succeeded');
    await expect(panel.locator('aside')).not.toContainText('requires manual approval');
    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.name),
    ).toEqual(['echo', 'write']);
  });
});

test('disconnect after proxy dispatch never reports success', async ({ lab }) => {
  await lab.connect();
  const panel = await openTrace(lab);
  await turnAndRun(lab.page, call('slow', 9, 'secret'));
  await expect.poll(lab.calls).toHaveLength(1);
  await expect(panel.locator('summary')).toContainText('Execution in progress');
  await lab.stopProxy();
  await expect(panel.getByText(/Execution · Unknown · Connection lost/)).toBeVisible();
  await expect(panel.locator('summary')).toContainText('Execution unknown');
  await lab.startProxy();
  await panel.reload();
  await expect(panel.locator('summary')).toContainText('Execution unknown');
  expect(lab.calls()).toHaveLength(1);
});

test.describe('ambiguous catalog', () => {
  test.use({ automation: { autoExecute: true, ambiguous: true } });
  test('AI Studio rejects unqualified ambiguous short names without dispatching upstream', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    await page.route('https://aistudio.google.com/**', route => route.fulfill({ path: 'tests/brave/chat.html' }));
    await page.goto('https://aistudio.google.com/prompts/ambiguous');
    await expect(page.getByTitle('Server settings', { exact: true })).toBeVisible();
    const panel = await openTrace(lab);
    await turnAndRun(
      page,
      [
        '// @dw:run BRVTST #3',
        "return await mcp.call('start_process', { command: 'pwd' });",
        '// @dw:end BRVTST #3',
      ].join('\n'),
    );
    await expect(panel.locator('summary')).toContainText('Execution failed');
    expect(lab.calls()).toHaveLength(0);
  });
});

test('a failed tool and recovery stay separate when session writes fail', async ({ lab }, info) => {
  const { page, worker } = lab;
  await lab.connect();
  const panel = await openTrace(lab);
  await worker.evaluate(() => {
    const storage = chrome.storage.session;
    const save = storage.set.bind(storage);
    Object.defineProperty(storage, 'set', {
      value: (data: Record<string, unknown>) => {
        if ('automationTrace' in data) return Promise.reject(Error('SECRET_QUOTA'));
        return save(data);
      },
    });
  });
  await turnAndRun(page, call('fail', 30, 'SECRET_ARGS'));
  await expect(panel.locator('summary')).toContainText('Execution failed');
  await expect(panel.getByText(/Session storage unavailable/)).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
  await panel.screenshot({ path: info.outputPath('memory.png') });
  await expect(panel.locator('body')).not.toContainText(/SECRET|Fixture rejected/);
  await panel.close();
  await turn(page, call('echo', 31, 'SECRET_RESULT'));
  await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(2);
  const reopened = await openTrace(lab);
  await expect(reopened.locator('option')).toHaveCount(2);
  await expect(reopened.locator('summary')).toContainText('Execution succeeded');
  expect(lab.calls().map(c => c.name)).toEqual(['fail', 'echo']);
  expect(await page.evaluate(() => window.uploads.length)).toBe(2);
});

test('Options opens the Trace side panel from the keyboard', async ({ lab }, info) => {
  const options = await lab.page.context().newPage();
  await options.setViewportSize({ width: 360, height: 780 });
  await options.goto(new URL('/options/index.html', lab.worker.url()).href);
  const dashboard = options.getByRole('button', { name: 'Open Dashboard' });
  await dashboard.focus();
  await options.keyboard.press('Tab');
  await options.screenshot({ path: info.outputPath('options.png') });
  const trace = options.getByRole('button', { name: 'Open Trace' });
  await expect(trace).toBeFocused();
  await trace.press('Enter');
  await expect
    .poll(() =>
      options.evaluate(() => {
        const panel = chrome.extension.getViews().find(view => view.location.pathname === '/options/trace.html');
        return panel?.document.querySelector('h1')?.innerText;
      }),
    )
    .toBe('Automation trace');
  const tabs = options.context().pages();
  expect(tabs.some(page => page.url().endsWith('/options/trace.html'))).toBe(false);
});

test('Options opens the standalone Trace fallback and copies only the selected turn', async ({ lab }) => {
  const { page, worker } = lab;
  const options = await page.context().newPage();
  await options.goto(new URL('/options/index.html', worker.url()).href);
  await options.evaluate(() => Object.defineProperty(chrome, 'sidePanel', { value: undefined }));
  await expect(options.getByRole('button', { name: 'Open Trace' })).toBeVisible();
  const opened = page.context().waitForEvent('page');
  await options.getByRole('button', { name: 'Open Trace' }).click();
  const panel = await opened;
  await expect(panel.getByText(/No recent activity/)).toBeVisible();
  await lab.connect();
  await turnAndRun(page, call('fail', 81, 'secret'));
  await expect(panel.locator('summary')).toContainText('Execution failed');
  await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
  await turn(page, call('echo', 82, 'another'));
  await expect(panel.locator('summary')).toContainText('Execution succeeded');
  await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(2);
  await panel.bringToFront();
  await panel.getByRole('button', { name: 'Copy diagnostics' }).click();
  await expect(panel.getByText('Diagnostics copied.')).toBeVisible();
  await page.bringToFront();
  const draft = page.getByPlaceholder('Message');
  await draft.click();
  await page.keyboard.press('Control+v');
  await expect(draft).toHaveValue(/Execution · Succeeded/);
  expect(await draft.inputValue()).not.toMatch(/Execution · Failed|another|secret|sample.echo/);
  expect(lab.calls()).toHaveLength(2);
});
