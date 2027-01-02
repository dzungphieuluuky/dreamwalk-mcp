import { expect } from '@playwright/test';
import { call, isFirefox, test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });

test('AI Studio delivers a streamed call once without animation frames', async ({ lab }, info) => {
  test.skip(isFirefox, 'Chromium CDP-only: Playwright Firefox does not expose Runtime.enable / Performance.getMetrics');
  await lab.connect();
  const page = await lab.page.context().newPage();
  const url = 'https://aistudio.google.com/prompts/new_chat';
  await page.route(url, route => route.fulfill({ path: 'tests/brave/chat.html' }));
  await page.goto(url);
  await page.evaluate(() => {
    const input = document.querySelector('textarea')!;
    input.className = 'textarea';
    input.ondrop = event => {
      event.preventDefault();
      for (const file of event.dataTransfer!.files) {
        window.uploads.push(file);
        const chip = document.createElement('ms-file-chunk');
        chip.style.display = 'inline-block';
        chip.textContent = file.name;
        input.form?.append(chip);
      }
    };
    input.form?.addEventListener('submit', () => {
      input.form?.querySelectorAll('ms-file-chunk').forEach(el => el.remove());
    });
    document.querySelector('[data-testid="send-button"]')!.outerHTML =
      '<ms-run-button><button>Run</button></ms-run-button>';
  });
  await expect(page.getByTitle('Expand sidebar').or(page.getByTitle('Server settings')).first()).toBeVisible();
  // Arm the session with a real manual Run click before suspending animation frames.
  const bootstrap = await turnAndRun(page, call('echo', 999, 'arm-session'));
  await expect(bootstrap.getByRole('status')).toHaveText('dreamwalk.run finished');
  await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(1);
  await page.evaluate(() => {
    window.uploads.length = 0;
    window.submissions.length = 0;
    document.querySelectorAll('form ms-file-chunk').forEach(el => el.remove());
    document.querySelector('main > div')?.remove();
  });
  await page.screenshot({ path: info.outputPath('before.png') });
  const session = await page.context().newCDPSession(page);
  let contextId = 0;
  session.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.origin.startsWith('chrome-extension://')) contextId = context.id;
  });
  await session.send('Runtime.enable');
  expect(contextId).toBeTruthy();
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  await lab.page.bringToFront();
  // Playwright keeps painting background tabs. Suspend frames in the content script only.
  const suspended = await session.send('Runtime.evaluate', {
    contextId,
    expression: 'window.requestAnimationFrame = () => 0; window.requestAnimationFrame()',
  });
  expect(suspended.result.value).toBe(0);
  const unfocused = () => page.evaluate(() => !document.hasFocus());
  await expect.poll(unfocused).toBe(true);
  const content = call('echo', 1, 'background');
  await turn(page, content.split('\n').slice(0, 2).join('\n'));
  await expect.poll(() => page.locator('main .function-block').count()).toBeGreaterThan(0);
  await page
    .locator('main > div > pre')
    .first()
    .evaluate((pre, text) => (pre.textContent = text), content);
  await expect
    .poll(() => lab.calls().filter(c => c.args.message !== 'arm-session'), { timeout: 12000 })
    .toHaveLength(1);
  await expect.poll(() => page.evaluate(() => window.submissions), { timeout: 12000 }).toHaveLength(1);
  expect(await unfocused()).toBe(true);
  expect((await page.locator('main .param-value').allTextContents()).some(t => t.includes('background'))).toBe(true);
  await session.send('Runtime.evaluate', { contextId, expression: 'delete window.requestAnimationFrame' });
  await page.bringToFront();
  await page.waitForTimeout(2500);
  expect(
    lab
      .calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.message),
  ).toEqual(['background']);
  expect(await page.evaluate(() => window.submissions)).toEqual([
    expect.stringContaining('dw-result-001-dreamwalk-run.txt'),
  ]);
  await page.screenshot({ path: info.outputPath('after.png') });
  expect(await page.evaluate(() => Promise.all(window.uploads.map(file => file.text())))).toEqual([
    expect.stringContaining('background'),
  ]);
});
