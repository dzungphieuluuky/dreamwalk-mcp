import { expect, type Page } from '@playwright/test';
import { call, test as base, turn, turnAndRun } from './fixture';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

// Keep destructive interaction tests out of the release extension and live browser profiles.
const test = base.extend<{}, { extensionDir: string }>({
  extensionDir: [
    async ({}, use) => {
      const dir = mkdtempSync(join(tmpdir(), 'studio-fixture-'));
      try {
        cpSync(resolve('dist'), dir, { recursive: true });
        execFileSync(
          resolve('node_modules/.bin/vite'),
          ['build', '--mode', 'studio-fixture', '--outDir', join(dir, 'content'), '--emptyOutDir', 'false'],
          { cwd: 'pages/content' },
        );
        await use(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { scope: 'worker', timeout: 90000 },
  ],
});

const url = 'https://aistudio.google.com/prompts/disposable-cleanup';
const parts = ['reply', 'thought', 'text', 'file2', 'file1'].map(part => 'turn-2-' + part);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const settings = (page: Page) => page.getByRole('button', { name: /MCP Settings -/ });
const saved = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem(location.pathname)!));
const clicks = async (page: Page) => (await saved(page)).clicks as string[];
const finish = (page: Page, usage: number) => page.evaluate(tokens => (window as any).finishReply(tokens), usage);

async function open(page: Page, fault = '') {
  await page.route(url + '**', route => route.fulfill({ path: 'tests/brave/ai-studio-cleanup.html' }));
  await page.goto(url + (fault ? '?fault=' + fault : ''));
  await expect(settings(page)).toBeVisible();
  await expect(page.locator('#turn-2-reply button')).toHaveCount(0);
}

async function preview(page: Page) {
  await settings(page).press('Enter');
  await expect(page.locator('.mcp-popover')).toBeVisible();
  const context = button(page, 'Context management');
  await expect(context).toBeVisible({ timeout: 2500 });
  await context.click();
  await page.getByLabel('Trigger tokens', { exact: true }).fill('250000');
  await page.getByLabel('Target tokens', { exact: true }).fill('248000');
  await expect(page.getByLabel('Keep recent exchanges')).toHaveValue('5');
  await button(page, 'Preview cleanup').click();
  await expect(page.getByText(/cannot undo/i)).toBeVisible();
  await expect(page.getByText(/5 (parts|components)/i).first()).toBeVisible();
  expect(await clicks(page)).toEqual([]);
}

async function arm(page: Page) {
  await preview(page);
  await button(page, 'Enable for this conversation').click();
  await expect(button(page, 'Stop cleanup')).toBeVisible();
  await expect(page.locator('.mcp-popover')).toHaveCount(0);
}

test('host baseline: scrolling mounts a real menu and each click deletes only its owner', async ({ lab }, info) => {
  const { page } = lab;
  await open(page);
  await finish(page, 250000);
  await page.waitForTimeout(800);
  expect(await clicks(page)).toEqual([]);
  await settings(page).click();
  await expect(page.locator('.mcp-popover')).toBeVisible();
  await page.screenshot({ path: info.outputPath('baseline.png') });
  await page.keyboard.press('Escape');
  for (const [i, id] of parts.entries()) {
    const owner = page.locator('#' + id);
    await owner.scrollIntoViewIfNeeded();
    await owner.getByRole('button', { name: 'Open options' }).click();
    const menu = page.getByRole('menu');
    if (!i) await page.screenshot({ path: info.outputPath('delete-menu.png') });
    await menu.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await expect(owner).toHaveCount(0);
    expect(await clicks(page)).toEqual(parts.slice(0, i + 1));
  }
  await page.reload();
  await expect(page.locator('.v3-token-count-value')).toHaveText('246,000 tokens');
  await expect(page.locator('[data-exchange-id="exchange-2"]')).toHaveCount(0);
  await expect(page.locator('.chat-turn-exchange')).toHaveCount(10);
  expect(lab.calls()).toEqual([]);
});

test('manual cleanup requires a trusted decision, removes one whole exchange and preserves its neighbors', async ({
  lab,
}) => {
  const { page } = lab;
  await open(page);
  await finish(page, 300000);
  await preview(page);
  const remove = button(page, 'Delete oldest exchange');
  await remove.evaluate(el => (el as HTMLButtonElement).click());
  await page.waitForTimeout(600);
  expect(await clicks(page)).toEqual([]);
  await remove.click();
  await expect.poll(() => clicks(page)).toEqual(parts);
  await expect(page.locator('[data-exchange-id="exchange-2"]')).toHaveCount(0);
  await page.reload();
  expect((await saved(page)).groups.map((g: { n: number }) => g.n)).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  expect(await clicks(page)).toEqual(parts);
});

test('automatic cleanup crosses the threshold, completes the exchange and disarms on reload', async ({ lab }, info) => {
  const { page } = lab;
  await open(page);
  await arm(page);
  await finish(page, 249999);
  await page.waitForTimeout(800);
  expect(await clicks(page)).toEqual([]);
  await finish(page, 250000);
  await expect.poll(() => clicks(page)).toEqual(parts);
  await expect(page.locator('.v3-token-count-value')).toHaveText('246,000 tokens');
  await page.screenshot({ path: info.outputPath('finished.png') });
  await page.reload();
  await expect(settings(page)).toBeVisible();
  await finish(page, 300000);
  await page.waitForTimeout(1500);
  expect(await clicks(page)).toEqual(parts);
  expect(await page.evaluate(() => [window.submissions, window.uploads])).toEqual([[], []]);
});

test('high usage stops after three exchanges even when the target remains unmet', async ({ lab }) => {
  const { page } = lab;
  await open(page);
  await arm(page);
  await finish(page, 300000);
  const expected = [...parts, 'turn-3-reply', 'turn-3-text', 'turn-4-reply', 'turn-4-text'];
  await expect.poll(() => clicks(page), { timeout: 15000 }).toEqual(expected);
  await page.waitForTimeout(1500);
  expect(await clicks(page)).toEqual(expected);
  await expect(page.getByText(/Pass limit reached. Review/)).toBeVisible();
});

for (const fault of ['wrong-owner', 'ignored', 'unmount', 'stale', 'missing', 'localized', 'sibling', 'dialog']) {
  test('fails closed without retries on ' + fault, async ({ lab }) => {
    const { page } = lab;
    await open(page, fault);
    await arm(page);
    await finish(page, 300000);
    await expect(page.getByText(/cleanup (stopped|paused)/i).first()).toBeVisible({ timeout: 15000 });
    const expected = ['wrong-owner', 'missing', 'localized', 'dialog'].includes(fault)
      ? []
      : fault === 'stale'
        ? parts
        : [parts[0]];
    await page.waitForTimeout(1000);
    expect(await clicks(page)).toEqual(expected);
    await page.reload();
    expect(await clicks(page)).toEqual(expected);
  });
}

for (const interruption of ['stop', 'navigate', 'edit']) {
  test('no second click after ' + interruption, async ({ lab }) => {
    const { page } = lab;
    await open(page, 'slow');
    await arm(page);
    await finish(page, 250000);
    await expect.poll(() => clicks(page)).toEqual([parts[0]]);
    if (interruption === 'stop') await button(page, 'Stop cleanup').click();
    if (interruption === 'navigate') await page.evaluate(() => history.pushState({}, '', '?other-thread'));
    if (interruption === 'edit') await page.getByLabel('Enter a prompt').fill('keep this draft');
    await page.waitForTimeout(2300);
    expect(await clicks(page)).toEqual([parts[0]]);
    if (interruption === 'edit') await expect(page.getByLabel('Enter a prompt')).toHaveValue('keep this draft');
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
  });
}

test('invalid limits and cancelled previews never authorize deletion', async ({ lab }) => {
  const { page } = lab;
  await open(page);
  await preview(page);
  await page.getByLabel('Target tokens', { exact: true }).fill('250000');
  await expect(button(page, 'Preview cleanup')).toBeDisabled();
  await expect(button(page, 'Enable for this conversation')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await finish(page, 300000);
  await page.waitForTimeout(1400);
  expect(await clicks(page)).toEqual([]);
});

test('generation blocks a pass until Stop disappears', async ({ lab }) => {
  const { page } = lab;
  await open(page);
  await arm(page);
  const run = page.locator('ms-run-button button');
  await run.evaluate(el => el.setAttribute('aria-label', 'Stop'));
  await finish(page, 250000);
  await page.waitForTimeout(1200);
  expect(await clicks(page)).toEqual([]);
  await run.evaluate(el => el.removeAttribute('aria-label'));
  await expect.poll(() => clicks(page)).toEqual(parts);
});

test('an unarmed second tab cannot replay a deletion', async ({ lab }) => {
  const { page } = lab;
  await open(page);
  await arm(page);
  const other = await page.context().newPage();
  await open(other);
  await finish(other, 250000);
  await page.waitForTimeout(1200);
  expect(await clicks(other)).toEqual([]);
  await expect(button(other, 'Stop cleanup')).toHaveCount(0);
});

test('an exclusive lock held by another tab prevents cleanup', async ({ lab }) => {
  const { page } = lab;
  await open(page);
  const other = await page.context().newPage();
  await open(other);
  await other.evaluate(
    () =>
      new Promise<void>(resolve => {
        void navigator.locks.request('dreamwalk-studio:' + location.pathname, () => {
          resolve();
          return new Promise(() => {});
        });
      }),
  );
  await page.bringToFront();
  await arm(page);
  await finish(page, 250000);
  await expect(page.getByText(/Cleanup paused/)).toBeVisible();
  expect(await clicks(page)).toEqual([]);
});

test('long synthetic chat measures interaction and delayed counter settlement', async ({ lab }, info) => {
  const { page } = lab;
  await open(page, 'delayed-counter');
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem(location.pathname)!);
    for (let n = 11; n <= 86; n++) saved.groups.push({ n, parts: ['text', 'reply'] });
    localStorage.setItem(location.pathname, JSON.stringify(saved));
  });
  await page.reload();
  await expect(settings(page)).toBeVisible();
  const sample = () =>
    page.evaluate(async () => {
      const main = document.querySelector('main')!;
      const input = document.querySelector('textarea')!;
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const elapsed = async (action: () => void) => {
        const start = performance.now();
        action();
        await frame();
        await frame();
        return Math.round(performance.now() - start);
      };
      const typing = await elapsed(() => {
        input.value = 'x';
        input.dispatchEvent(new InputEvent('input'));
      });
      input.value = '';
      const scrolling = await elapsed(() => {
        main.scrollTop -= 200;
      });
      main.scrollTop = main.scrollHeight;
      await frame();
      await frame();
      return { exchanges: main.children.length, nodes: main.querySelectorAll('*').length, typing, scrolling };
    });
  const idle = () =>
    page.evaluate(async () => {
      let frames = 0;
      const start = performance.now();
      while (performance.now() - start < 500) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        frames++;
      }
      return frames;
    });
  const baseline = await sample();
  const off = await idle();
  await arm(page);
  await page.keyboard.press('Escape');
  await expect(button(page, 'Stop cleanup')).toBeVisible();
  const armed = await idle();
  await page.evaluate(() => {
    (window as any).longTasks = [];
    new PerformanceObserver(list => (window as any).longTasks.push(...list.getEntries().map(e => e.duration))).observe({
      type: 'longtask',
    });
  });
  await finish(page, 250000);
  const before = await page
    .locator('main')
    .evaluate(main => ({ exchanges: main.children.length, nodes: main.querySelectorAll('*').length }));
  await expect(page.getByText(/Cleanup complete/)).toBeVisible({ timeout: 15000 });
  expect(await clicks(page)).toEqual(parts);
  const longTasks = await page.evaluate(() => (window as any).longTasks);
  const after = await sample();
  const tokens = 250000 - (await saved(page)).usage;
  expect(tokens).toBe(4000);
  expect(after.exchanges).toBe(86);
  console.log('Synthetic performance', JSON.stringify({ baseline, before, after, off, armed, longTasks, tokens }));
  await page.screenshot({ path: info.outputPath('long-chat.png') });
});

test.describe('tool delivery', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });
  test('failed and successful MCP calls deliver once after cleanup', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await open(page);
    await finish(page, 300000);
    await preview(page);
    await button(page, 'Delete oldest exchange').click();
    await expect(page.getByText(/Cleanup complete/)).toBeVisible();
    await page.keyboard.press('Escape');
    await turnAndRun(page, call('fail', 71, 'test failure'));
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
    await turn(page, call('echo', 72, 'recovered'));
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(2);
    const uploads = await page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));
    expect(uploads).toEqual([expect.stringContaining('Fixture rejected'), expect.stringContaining('recovered')]);
    expect(lab.calls().map(c => c.name)).toEqual(['fail', 'echo']);
    expect(await clicks(page)).toEqual(parts);
    expect(await page.evaluate(() => window.submissions.length)).toBe(2);
  });

  test('a pending tool and a draft prevent deletion and duplicate delivery', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await open(page);
    await arm(page);
    await turnAndRun(page, call('slow', 7, 'keep'));
    await expect.poll(lab.calls).toHaveLength(1);
    await finish(page, 250000);
    await page.getByLabel('Enter a prompt').fill('my draft');
    await page.waitForTimeout(3200);
    expect(await clicks(page)).toEqual([]);
    expect(lab.calls().map(c => c.args.message)).toEqual(['keep']);
    await expect(page.getByLabel('Enter a prompt')).toHaveValue('my draft');
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
  });
});
