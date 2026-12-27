import { expect, type Page } from '@playwright/test';
import { attachmentPrompt, openTrace, call, test } from './fixture';

import { incident, literal } from '../google-literal';

const google = 'https://www.google.com';
const settings = (page: Page) => page.getByRole('button', { name: /MCP Settings -/ });

async function openGoogle(page: Page, path = '/search?q=fixture') {
  await page.route(google + '/**', route => route.fulfill({ path: 'tests/brave/google-ai-mode.html' }));
  await page.goto(google + path);
}

async function armGoogle(page: Page, settleSubmit = false) {
  await response(page, call('echo', 999, 'arm-session'));
  const card = page.locator('main .function-block:visible').last();
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  if (settleSubmit) {
    const progress = page.getByRole('progressbar', { name: 'Uploading file' });
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBeGreaterThanOrEqual(1);
  }
  await page.evaluate(() => {
    window.uploads.length = 0;
    window.submissions.length = 0;
    document.querySelectorAll('.iLxK4c').forEach(node => node.remove());
    document.querySelectorAll<HTMLInputElement>('input[type=file]').forEach(el => {
      el.value = '';
    });
    const input = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="Ask anything"]');
    if (input) input.value = '';
    document.querySelector('main > div')?.remove();
  });
}

// Use highlighted spans, including line breaks between records, as in the captured JSONL.
async function response(page: Page, text: string, complete = true) {
  await page.locator('main').evaluate(
    (main, { text, complete }) => {
      const turn = document.createElement('div');
      turn.dataset.containerId = 'main-col';
      turn.innerHTML =
        '<div class="aiModeUiCodeBlock__Container" data-subtree="aimfl"><div class="rq1a2"><div class="GlO4G">jsonl</div><div class="PGvq2d"><pre><code></code></pre></div></div></div>';
      const block = turn.firstElementChild!;
      block.setAttribute('data-complete', String(complete));
      for (const part of text.split(/(\n)/)) {
        const span = document.createElement('span');
        span.textContent = part;
        block.querySelector('code')!.append(span);
      }
      main.append(turn);
    },
    { text, complete },
  );
}

test('Google Search stays inactive until AI Mode mounts and deactivates on exit', async ({ lab }) => {
  const { page } = lab;
  await openGoogle(page, '/webhp?sourceid=chrome');
  await expect(settings(page)).toHaveCount(0);
  await page.evaluate(() => history.pushState({}, '', '/search?q=ordinary'));
  await response(page, call('echo', 1, 'search snippet'));
  await page.waitForTimeout(1200);
  await expect(page.locator('#mcp-sidebar-shadow-host, #mcp-popover-portal, .function-block')).toHaveCount(0);
  await page.evaluate(() => {
    document.querySelector('main')!.replaceChildren();
    history.pushState({}, '', '/search?q=fixture');
    document.body.append(document.querySelector<HTMLTemplateElement>('#aim')!.content.cloneNode(true));
  });
  await expect(settings(page)).toBeVisible();
  await expect(page.locator('#mcp-popover-portal')).toHaveCount(0);
  await page.evaluate(() => {
    document.querySelector('.esoFne')!.remove();
    history.pushState({}, '', '/search?q=ordinary');
  });
  await expect(settings(page)).toHaveCount(0);
  await response(page, call('echo', 2, 'ordinary result'));
  await page.waitForTimeout(1200);
  await expect(page.locator('.function-block')).toHaveCount(0);
  expect(lab.calls()).toEqual([]);
});

test('AI Mode places MCP outside the narrow plus wrapper and restores it when the toolbar changes', async ({
  lab,
}, info) => {
  const { page } = lab;
  await openGoogle(page, '/search?atvm=1&source=hp');
  await page.evaluate(() => (window as any).remount());
  const trigger = settings(page);
  await expect(trigger).toBeVisible();
  await page.screenshot({ path: info.outputPath('nested-toolbar.png'), animations: 'disabled' });
  await expect(trigger).toBeInViewport({ ratio: 0.99 });
  await trigger.click({ timeout: 3000 });
  await expect(page.locator('.mcp-popover')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await page.locator('.o8Wipc').evaluate(node => node.replaceWith(node.cloneNode(true)));
  await expect(trigger).toHaveCount(1);
  await trigger.press('Enter');
  await expect(page.locator('.mcp-popover')).toBeVisible();
});

test('manual AI Mode result preserves a draft and reaches the local file picker', async ({ lab }, info) => {
  await lab.connect();
  const { page } = lab;
  await openGoogle(page);
  const draft = page.getByPlaceholder('Ask anything');
  await draft.fill('Keep this draft 🦀');
  await draft.press('Control+a');
  await draft.press('Control+x');
  await expect(draft).toHaveValue('');
  await draft.press('Control+v');
  await expect(draft).toHaveValue('Keep this draft 🦀');
  await response(page, call('echo', 7, 'Hello Dreamwalk'));
  const card = page.locator('main .function-block:visible');
  await card.getByRole('button', { name: 'Run', exact: true }).click({ timeout: 8000 });
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  await card.getByRole('button', { name: 'Attach File' }).click();
  await expect(page.getByRole('progressbar', { name: 'Uploading file' })).toBeVisible();
  await page.locator('[role=progressbar]').evaluate(node => node.remove());
  expect(await page.evaluate(() => window.uploads.map(file => file.name))).toEqual(['dw-result-007-sample-echo.txt']);
  expect(await page.evaluate(() => window.uploads[0].text())).toBe('Hello Dreamwalk');
  await expect(card.getByRole('button', { name: 'Attached!' })).toBeVisible();
  await expect(draft).toHaveValue('Keep this draft 🦀');
  expect(lab.calls().map(c => c.args.message)).toEqual(['Hello Dreamwalk']);
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
  await page.screenshot({ path: info.outputPath('manual.png') });
  await draft.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 6, 'backward'));
  await card.getByRole('button', { name: 'Insert', exact: true }).click();
  await expect(draft).toHaveValue(/^Keep this draft 🦀\n[\s\S]*Hello Dreamwalk/);
  expect(
    await draft.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, el.selectionDirection]),
  ).toEqual([2, 6, 'backward']);
  expect(await page.evaluate(() => window.uploads.length)).toBe(1);
});

test('manual insertion reports overflow without changing the composer', async ({ lab }) => {
  await lab.connect();
  const { page } = lab;
  await openGoogle(page);
  const draft = page.getByPlaceholder('Ask anything');
  await draft.fill('preserved');
  await response(page, call('large', 5, 'end'));
  const card = page.locator('main .function-block:visible');
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await card.getByRole('button', { name: 'Insert', exact: true }).click();
  await expect(card.getByText('Check length or attach file')).toBeVisible();
  await expect(draft).toHaveValue('preserved');
  expect(await page.evaluate(() => [window.uploads.length, window.submissions.length])).toEqual([0, 0]);
});

test('keyboard settings, composer replacement and re-entry keep one control and saved preferences', async ({
  lab,
}, info) => {
  const { page } = lab;
  await openGoogle(page);
  const trigger = settings(page);
  await expect(trigger).toBeVisible();
  await page.getByRole('button', { name: /^Add files,/ }).focus();
  await page.keyboard.press('Tab');
  await expect(trigger).toBeFocused();
  await trigger.press('Enter');
  await expect(page.locator('.mcp-close-button')).toBeFocused();
  await expect(page.locator('#command-guardrail-toggle')).not.toBeChecked();
  await page.locator('#auto-insert-toggle').press('Space');
  await expect(page.locator('#auto-insert-toggle')).toBeChecked();
  await page.screenshot({ path: info.outputPath('settings.png') });
  const tabId = await lab.worker.evaluate(
    async () => (await chrome.tabs.query({ url: 'https://www.google.com/*' }))[0].id!,
  );
  await lab.worker.evaluate(id => chrome.tabs.setZoom(id, 2), tabId);
  await page.evaluate(() => {
    document.body.style.backgroundColor = '#181818';
    document.body.style.color = 'white';
  });
  await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'dark');
  await expect(page.locator('.mcp-popover')).toBeInViewport({ ratio: 0.99 });
  await expect
    .poll(() =>
      page.locator('.mcp-popover').evaluate(node => getComputedStyle(node).getPropertyValue('--ma-foreground').trim()),
    )
    .toBe('#ededed');
  await page.screenshot({ path: info.outputPath('dark-200.png'), animations: 'disabled' });
  await lab.worker.evaluate(id => chrome.tabs.setZoom(id, 1), tabId);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page
    .locator('.esoFne')
    .evaluate(node => node.replaceWith(document.querySelector<HTMLTemplateElement>('#aim')!.content.cloneNode(true)));
  await expect(trigger).toHaveCount(1);
  await page.evaluate(() => history.pushState({}, '', '/maps'));
  await expect(page.locator('#mcp-sidebar-shadow-host')).toHaveCount(0);
  await expect(trigger).toHaveCount(0);
  await page.goBack();
  await expect(trigger).toBeVisible();
  await page.reload();
  await trigger.press('Space');
  await expect(page.locator('#auto-insert-toggle')).toBeChecked();
});

const reminder =
  'The previous tool call was not run. Resend it once with the same call ID in one fenced jsonl block. Put the closing backticks alone on a line and stop.';
const warning = 'Command not run. The block contains extra text or another call. Send one clean call.';

test('manual mode explains a repeated call without submitting', async ({ lab }) => {
  const { page } = lab;
  await openGoogle(page);
  await expect(settings(page)).toBeVisible();
  await response(page, incident());
  await expect(page.locator('.literal-error:visible')).toHaveText(warning);
  await page.waitForTimeout(1800);
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
  expect(lab.calls()).toEqual([]);
});

test('external Send starts a fresh turn after a delayed prompt clear on reload', async ({ lab }) => {
  const { page } = lab;
  await lab.connect();
  await openGoogle(page);
  await settings(page).click();
  for (const toggle of ['auto-insert', 'auto-submit', 'auto-execute']) {
    await page.locator('#' + toggle + '-toggle').press('Space');
    await expect(page.locator('#' + toggle + '-toggle')).toBeChecked();
  }
  await page.keyboard.press('Escape');
  await page.reload();
  await settings(page).click();
  for (const toggle of ['auto-insert', 'auto-submit', 'auto-execute']) {
    await expect(page.locator('#' + toggle + '-toggle')).toBeChecked();
  }
  await page.keyboard.press('Escape');
  await page.getByPlaceholder('Ask anything').click();
  await page.evaluate(() => {
    document.documentElement.lang = 'vi';
    const plus = document.querySelector('#aim') as HTMLTemplateElement;
    const button = plus.content.querySelector('button')!;
    button.setAttribute('aria-label', 'Thêm tệp, công cụ và chọn mô hình');
    button.dataset.xid = '';
    (window as any).remount();
  });
  await expect(settings(page)).toBeVisible();
  await expect(page.locator('[data-is-aim-input-menu]')).toHaveCount(0);
  await armGoogle(page, true);
  await page.locator('.lUxx6').evaluate(toolbar => document.body.append(toolbar));
  await page.getByPlaceholder('Ask anything').fill('new question');
  await page.locator('[aria-label=Send]').evaluate((button: HTMLButtonElement) => {
    const send = button.onclick!;
    button.onclick = event => window.setTimeout(() => send.call(button, event), 120);
  });
  await page.locator('[aria-label=Send]').click();
  await expect(page.getByPlaceholder('Ask anything')).toHaveValue('');
  await response(page, call('echo', 53, 'fresh answer'));
  await page
    .getByRole('progressbar', { name: 'Uploading file' })
    .evaluate(node => node.remove(), undefined, { timeout: 8000 });
  await expect
    .poll(() => page.evaluate(() => window.submissions))
    .toEqual(['new question', expect.stringContaining('053-sample-echo.txt')]);
  expect(
    lab
      .calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.message),
  ).toEqual(['fresh answer']);
});

test('unfenced @@DW_CALL rendered in <p> elements mounts a runnable card and executes when clicked', async ({
  lab,
}, info) => {
  await lab.connect();
  const { page } = lab;
  await openGoogle(page);
  await expect(settings(page)).toBeVisible();

  const token = '5F7H9K';
  await page.locator('main').evaluate((main, token) => {
    const turn = document.createElement('div');
    turn.dataset.containerId = 'main-col';
    turn.innerHTML = [
      `<p>@@DW_CALL ${token} {"id":41,"tool":"sample.start_process","timeout_ms":30000}\u200B<sup data-turn-source-index="1">1</sup></p>`,
      `<p>echo "unfenced-ok"</p>`,
      `<p>@@DW_END ${token} 41</p>`,
    ].join('');
    main.append(turn);
  }, token);

  const card = page.locator('main .function-block:visible').last();
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('sample.start_process finished');
  await expect.poll(() => lab.calls().length).toBe(1);
  expect(lab.calls()[0]).toMatchObject({
    name: 'start_process',
    args: { command: 'echo "unfenced-ok"', timeout_ms: 30000 },
  });

  await page.screenshot({ path: info.outputPath('google-unfenced-envelope.png') });
});

test.describe('automatic AI Mode delivery', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  test('external Send waits for one visible match and submits once per turn', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    await page.locator('.lUxx6').evaluate(toolbar => {
      document.body.append(toolbar);
      for (const xid of ['unrelated', 'input-plate-send-button']) {
        const decoy = document.createElement('button');
        decoy.textContent = 'Send';
        decoy.setAttribute('aria-label', 'Send');
        decoy.dataset.xid = xid;
        decoy.onclick = () => window.submissions.push('wrong button');
        document.body.prepend(decoy);
      }
    });
    await response(page, call('echo', 54, 'first'));
    const progress = page.getByRole('progressbar', { name: 'Uploading file' });
    await progress.evaluate(node => node.remove());
    await expect(page.getByPlaceholder('Ask anything')).toHaveValue(/054-sample-echo/);
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page
      .locator('body > button[data-xid="input-plate-send-button"]')
      .evaluate(node => node.setAttribute('hidden', ''));
    const submissions = () => page.evaluate(() => window.submissions);
    await expect.poll(submissions).toEqual([expect.stringContaining('054-sample-echo.txt')]);
    await page.evaluate(() => {
      document.querySelectorAll('body > button[data-xid], .lUxx6').forEach(node => node.remove());
      (window as any).remount();
      document.body.append(document.querySelector('.lUxx6')!);
    });
    await expect(settings(page)).toBeVisible();
    await response(page, call('echo', 55, 'second'));
    await progress.evaluate(node => node.remove());
    await page.screenshot({ path: info.outputPath('external-send.png') });
    await expect
      .poll(submissions)
      .toEqual([expect.stringContaining('054-sample-echo.txt'), expect.stringContaining('055-sample-echo.txt')]);
    expect(lab.calls().map(c => c.args.message)).toEqual(['arm-session', 'first', 'second']);
  });

  test('a mixed turn stays manual and a new prompt permits one fresh correction', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    await settings(page).click();
    await page.getByText('Command Guardrail', { exact: true }).click();
    await expect(page.locator('#command-guardrail-toggle')).toBeChecked();
    await page.locator('.mcp-close-button').click();
    await response(page, incident());
    await page.locator('main > div').evaluate(
      (turn, clean) => {
        const other = turn.firstElementChild!.cloneNode(true) as HTMLElement;
        other.querySelector('code')!.textContent = clean;
        turn.append(other);
      },
      call('echo', 6, 'must stay manual'),
    );
    await expect(page.locator('.function-block:visible')).toHaveCount(2);
    await page.waitForTimeout(1700);
    expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page.getByPlaceholder('Ask anything').fill('fresh prompt');
    await page.locator('[aria-label="Send"]').click();
    await response(page, incident());
    await expect.poll(() => page.evaluate(() => window.submissions)).toEqual(['fresh prompt', reminder]);
    await page.evaluate(() => (window as any).remount());
    await expect(settings(page)).toBeVisible();
    await page.waitForTimeout(600);
    await response(page, literal.replace('bash script.sh', 'pwd'));
    await page.getByRole('progressbar', { name: 'Uploading file' }).evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions))
      .toEqual(['fresh prompt', reminder, expect.stringContaining('005-')]);
    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.args.command),
    ).toEqual(['pwd']);
  });

  test('one correction, one approval and one real result survive replay', async ({ lab }, info) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    await settings(page).click();
    await page.getByText('Command Guardrail', { exact: true }).click();
    await expect(page.locator('#command-guardrail-toggle')).toBeChecked();
    await page.locator('.mcp-close-button').click();
    await response(page, incident());
    await expect(page.locator('.literal-error:visible')).toHaveText(warning);
    await expect(page.locator('.execute-button, .function-block .spinner')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('warning.png') });
    await expect.poll(() => page.evaluate(() => window.submissions)).toEqual([reminder]);
    expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
    expect(await page.evaluate(() => window.uploads.length)).toBe(0);
    await response(page, literal);
    const card = page.locator('.function-block:visible');
    await expect(card).toContainText('requires manual approval');
    expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await page.getByRole('progressbar', { name: 'Uploading file' }).evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions))
      .toEqual([reminder, expect.stringContaining('005-')]);
    expect(await page.evaluate(() => Promise.all(window.uploads.map(file => file.text())))).toEqual([
      expect.stringContaining('bash script.sh'),
    ]);
    await page.evaluate(() => (window as any).remount());
    await expect(settings(page)).toBeVisible();
    await response(page, literal.replace('bash script.sh', 'pwd'));
    await page.waitForTimeout(1600);
    expect(await page.evaluate(() => window.submissions)).toHaveLength(2);
    await page.reload();
    await expect(settings(page)).toBeVisible();
    await response(page, incident());
    await page.waitForTimeout(1700);
    expect(await page.evaluate(() => [window.submissions, window.uploads])).toEqual([[], []]);
    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.args),
    ).toEqual([{ command: 'bash script.sh', timeout_ms: 5000 }]);
  });

  for (const change of [
    'draft',
    'attachment',
    'navigation',
    'second malformed',
    'wrong ID',
    'wrong tool',
    'ignored send',
  ]) {
    test('correction stops on ' + change, async ({ lab }, info) => {
      await lab.connect();
      const { page } = lab;
      await openGoogle(page);
      await expect(settings(page)).toBeVisible();
      await armGoogle(page, true);
      const input = page.getByPlaceholder('Ask anything');
      if (change === 'ignored send')
        await page.locator('[aria-label="Send"]').evaluate((node: HTMLButtonElement) => {
          node.onclick = () => window.submissions.push(document.querySelector('textarea')!.value);
        });
      await response(page, incident());
      await expect(page.locator('.literal-error:visible')).toHaveText(warning);
      if (change === 'draft') {
        await input.pressSequentially('keep this');
        await input.press('Control+a');
        await input.press('Control+x');
        await input.press('Control+v');
        await page.screenshot({ path: info.outputPath('draft.png') });
      } else if (change === 'attachment') {
        await input.evaluate(node => node.insertAdjacentHTML('beforebegin', '<div class="iLxK4c">draft.txt</div>'));
      } else if (change === 'navigation') {
        await page.evaluate(() => history.pushState({}, '', '/search?q=next'));
      } else {
        await expect.poll(() => page.evaluate(() => window.submissions)).toEqual([reminder]);
        if (change === 'second malformed') await page.evaluate(() => (window as any).remount());
        if (change === 'ignored send') {
          await expect(input).toHaveValue(reminder);
          await input.fill('usable');
        }
        await response(
          page,
          change === 'second malformed'
            ? incident()
            : change === 'wrong ID'
              ? literal.replaceAll(':5}', ':6}').replace('bash script.sh', 'pwd')
              : change === 'wrong tool'
                ? call('echo', 5, 'wrong')
                : literal.replace('bash script.sh', 'pwd'),
        );
      }
      await page.waitForTimeout(2100);
      if (change === 'draft') await expect(input).toHaveValue('keep this');
      if (change === 'ignored send') await expect(input).toHaveValue('usable');
      expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
      expect(await page.evaluate(() => window.uploads.length)).toBe(0);
      expect(await page.evaluate(() => window.submissions)).toEqual(
        ['draft', 'attachment', 'navigation'].includes(change) ? [] : [reminder],
      );
    });
  }

  test('a streamed literal prefix and conflicting copies never execute', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await response(page, literal, false);
    await page.waitForTimeout(1400);
    await expect(page.locator('.function-block')).toHaveCount(0);
    await page.locator('code').evaluate(
      (code, text) => {
        code.textContent = text;
        code.closest('[data-complete]')!.setAttribute('data-complete', 'true');
      },
      incident(literal.replace('script.sh', 'different.sh')),
    );
    await expect(page.locator('.literal-error:visible')).toBeVisible();
    await page.waitForTimeout(1800);
    expect(lab.calls()).toEqual([]);
    expect(await page.evaluate(() => [window.submissions, window.uploads])).toEqual([[], []]);
  });

  for (const change of ['navigation', 'edit', 'remount'] as const) {
    test(change + ' during upload prevents delivery and permits a fresh turn', async ({ lab }) => {
      await lab.connect();
      const { page } = lab;
      await openGoogle(page);
      await expect(settings(page)).toBeVisible();
      await armGoogle(page, true);
      await response(page, call('echo', 11, 'cancelled'));
      const progress = page.getByRole('progressbar', { name: 'Uploading file' });
      await expect(progress).toBeVisible();
      const input = page.getByPlaceholder('Ask anything');
      if (change === 'navigation') await page.evaluate(() => history.pushState({}, '', '/search?q=next'));
      if (change === 'edit') await input.fill('my replacement draft');
      if (change === 'remount') await page.evaluate(() => (window as any).remount());
      if (change !== 'remount') await progress.evaluate(node => node.remove());
      await page.waitForTimeout(2600);
      await expect(input).toHaveValue(change === 'edit' ? 'my replacement draft' : '');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      expect(await page.evaluate(() => window.uploads.length)).toBe(1);
      if (change !== 'remount') await page.locator('.iLxK4c').evaluate(node => node.remove());
      await input.fill('');
      await response(page, call('echo', 12, 'recovered'));
      if (change === 'navigation') {
        const card = page.locator('main .function-block:visible').last();
        await card.getByRole('button', { name: 'Run', exact: true }).click();
      }
      await expect(progress).toBeVisible();
      await progress.evaluate(node => node.remove());
      await expect
        .poll(() => page.evaluate(() => window.submissions))
        .toEqual([expect.stringContaining('012-sample-echo.txt')]);
      expect(
        lab
          .calls()
          .filter(c => c.args.message !== 'arm-session')
          .map(c => c.args.message),
      ).toEqual(['cancelled', 'recovered']);
      expect(await page.evaluate(() => window.uploads.length)).toBe(2);
    });
  }

  test('explicit upload rejection falls back to inline text and submits once', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    await response(page, call('echo', 21, 'rejected-fallback'));
    const progress = page.getByRole('progressbar', { name: 'Uploading file' });
    await expect(progress).toBeVisible();
    await page.locator('.iLxK4c').evaluate(node => node.setAttribute('data-state', 'failed'));
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions), { timeout: 10000 })
      .toEqual([expect.stringContaining('rejected-fallback')]);
    await expect(page.locator('.function-block:visible').getByText(/Attachment unconfirmed/)).toHaveCount(0);
    await page.locator('.iLxK4c').evaluate(node => node.remove());
    await response(page, call('echo', 22, 'after-reject'));
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions), { timeout: 10000 })
      .toEqual([expect.stringContaining('rejected-fallback'), expect.stringContaining('022-sample-echo.txt')]);
    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.args.message),
    ).toEqual(['rejected-fallback', 'after-reject']);
  });

  test('truncated and localized preview chip confirms without stalling', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    await response(page, call('echo', 11, 'localized-chip'));
    const progress = page.getByRole('progressbar', { name: 'Uploading file' });
    await expect(progress).toBeVisible();
    await page.locator('.iLxK4c').evaluate(node => {
      node.querySelector('.zrI2ad')!.textContent = 'dw-result-011-sample…';
      node.querySelector('[role=button]')!.setAttribute('aria-label', 'Xóa dw-result-011-sample-echo.txt');
    });
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions), { timeout: 10000 })
      .toEqual([expect.stringContaining('dw-result-011-sample-echo.txt')]);
    await expect(page.locator('.function-block:visible').getByText(/Attachment unconfirmed/)).toHaveCount(0);
  });

  test('stuck upload progressbar pauses with actionable Paste as text and Send anyway recovery', async ({ lab }) => {
    test.setTimeout(60000);
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    const input = page.getByPlaceholder('Ask anything');

    // First turn: keep progressbar visible past busyTimeoutMs, then recover via Paste as text
    await response(page, call('echo', 23, 'stuck-paste-recovery'));
    const card1 = page.locator('main .function-block:visible').last();
    await expect(page.getByRole('progressbar', { name: 'Uploading file' })).toBeVisible();
    const strip1 = card1.locator('.dw-action-strip');
    await expect(strip1).toContainText('Attachment unconfirmed. Review before sending.', { timeout: 22000 });
    await expect(strip1.getByRole('button', { name: 'Paste as text' })).toBeVisible();
    await expect(strip1.getByRole('button', { name: 'Send anyway' })).toBeVisible();
    expect(await page.evaluate(() => window.submissions)).toEqual([]);

    await strip1.getByRole('button', { name: 'Paste as text' }).click();
    await expect(input).toHaveValue(/stuck-paste-recovery/);
    await expect(strip1).toHaveCount(0);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);

    // Second turn: keep progressbar visible past busyTimeoutMs, then recover via Send anyway
    await input.fill('');
    await page.locator('.iLxK4c').evaluate(node => node.remove());
    await response(page, call('echo', 24, 'stuck-send-recovery'));
    const card2 = page.locator('main .function-block:visible').last();
    await expect(page.getByRole('progressbar', { name: 'Uploading file' })).toBeVisible();
    const strip2 = card2.locator('.dw-action-strip');
    await expect(strip2).toContainText('Attachment unconfirmed. Review before sending.', { timeout: 22000 });
    await strip2.getByRole('button', { name: 'Send anyway' }).click();
    await expect.poll(() => page.evaluate(() => window.submissions)).toHaveLength(1);
    attachmentPrompt(await page.evaluate(() => window.submissions[0]));
    await expect(strip2).toHaveCount(0);
  });

  test('a restored complete answer and its quoted copies stay manual on reload', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await page.addInitScript(
      text =>
        document.addEventListener('DOMContentLoaded', () => {
          const main = document.querySelector('main')!;
          main.innerHTML =
            '<div data-container-id="main-col"><div class="aiModeUiCodeBlock__Container" data-complete="true"><pre><code></code></pre></div></div>';
          main.querySelector('code')!.textContent = text;
          for (const selector of ['aside', 'div']) {
            const quote = document.createElement(selector);
            quote.className = 'AdmSkc';
            quote.append(main.firstElementChild!.cloneNode(true));
            main.append(quote);
          }
        }),
      call('echo', 15, 'history'),
    );
    await page.reload();
    await expect(settings(page)).toBeVisible();
    await expect(page.locator('.function-block:visible')).toHaveCount(1);
    await page.waitForTimeout(1600);
    expect(lab.calls()).toEqual([]);
    expect(await page.evaluate(() => window.uploads)).toEqual([]);
  });

  test('an ignored Enter followed by a user edit cannot rearm restored calls', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    await openGoogle(page);
    await page.reload();
    await expect(settings(page)).toBeVisible();
    const input = page.getByPlaceholder('Ask anything');
    await input.fill('unsent');
    await input.press('Enter');
    await input.fill('');
    await response(page, call('echo', 54, 'restored'));
    await expect(
      page.locator('.function-block:visible').getByRole('button', { name: 'Run', exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(1600);
    expect(lab.calls()).toEqual([]);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
  });

  test('a late restored block stays manual until the user submits a new prompt', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    await openGoogle(page);
    await page.reload();
    await expect(settings(page)).toBeVisible();
    await response(page, call('echo', 51, 'late history'));
    await page.waitForTimeout(1800);
    expect(lab.calls()).toEqual([]);
    await page.getByPlaceholder('Ask anything').pressSequentially('new prompt');
    await page.locator('[data-xid="input-plate-send-button"]').click();
    await response(page, call('echo', 52, 'new result'));
    const card = page.locator('main .function-block:visible').last();
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page.getByRole('progressbar', { name: 'Uploading file' })).toBeVisible();
    expect(lab.calls().map(c => c.args.message)).toEqual(['new result']);
  });

  test('ignores malformed JSONL and runs a corrected XML follow-up without sending a user draft', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    const input = page.getByPlaceholder('Ask anything');
    const panel = await openTrace(lab);
    await input.pressSequentially('leave me here');
    await response(page, call('echo', 33, 'bad').replace('"value":"bad"', '"value":'));
    await page.waitForTimeout(1600);
    expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
    await expect(panel.locator('summary')).toContainText('Invalid JSONL');
    await response(
      page,
      '<function_calls><invoke name="sample.echo" call_id="34"><parameter name="message">hi 🦀</parameter></invoke></function_calls>',
    );
    await expect(page.getByRole('progressbar', { name: 'Uploading file' })).toBeVisible();
    await page.getByRole('progressbar', { name: 'Uploading file' }).evaluate(node => node.remove());
    await page.waitForTimeout(2400);
    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.args.message),
    ).toEqual(['hi 🦀']);
    await expect(input).toHaveValue('leave me here');
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    expect(await page.evaluate(() => window.uploads[0].text())).toContain('hi 🦀');
  });

  test('batches successful and failed calls and waits for Stop and disabled Send', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    await response(page, [call('echo', 3, 'first'), call('fail', 4, 'second')].join('\n'));
    for (let i = 0; i < 2; i++) {
      const progress = page.getByRole('progressbar', { name: 'Uploading file' });
      await expect(progress).toBeVisible();
      await progress.evaluate(node => node.setAttribute('hidden', ''));
    }
    const send = page.locator('[data-xid="input-plate-send-button"]');
    const draft = page.getByPlaceholder('Ask anything');
    await expect(draft).toHaveValue(/004-FAILED-sample-fail/);
    const staged = await draft.inputValue();
    attachmentPrompt(staged);
    expect(staged.replace('004-FAILED-', '')).toMatch(/error|failed/i);
    await send.evaluate(node => node.setAttribute('disabled', ''));
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page.locator('[data-xid="ljhwxf"]').evaluate(node => node.removeAttribute('hidden'));
    await page.waitForTimeout(300);
    await send.evaluate(node => node.removeAttribute('disabled'));
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page.locator('[data-xid="ljhwxf"]').evaluate(node => node.setAttribute('hidden', ''));
    await expect.poll(() => page.evaluate(() => window.submissions)).toEqual([staged]);
    expect(staged).toMatch(/003-sample-echo[\s\S]*004-FAILED-sample-fail/);
    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.name),
    ).toEqual(['echo', 'fail']);
    expect(await page.evaluate(() => Promise.all(window.uploads.map(f => f.text())))).toEqual([
      expect.stringContaining('first'),
      expect.stringContaining('Fixture rejected'),
    ]);
  });

  test('a changed attachment list blocks submission even after the receipt is ready', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    await response(page, call('echo', 19, 'expected'));
    await page.getByRole('progressbar', { name: 'Uploading file' }).evaluate(node => node.remove());
    await expect(page.getByPlaceholder('Ask anything')).toHaveValue(/019-sample-echo/);
    await page.locator('.iLxK4c').evaluate(node => {
      const other = node.cloneNode() as HTMLElement;
      other.textContent = 'user-draft.txt';
      node.after(other);
    });
    await page.waitForTimeout(3000);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    expect(await page.evaluate(() => window.uploads.length)).toBe(1);
    expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toHaveLength(1);
  });

  test('ordinary search results cannot trigger tools or submissions', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page, '/search?q=ordinary');
    await response(page, call('echo', 6, 'ordinary snippet'));
    await page.waitForTimeout(1500);
    await expect(page.locator('#mcp-sidebar-shadow-host, .function-block')).toHaveCount(0);
    await expect(settings(page)).toHaveCount(0);
    expect(lab.calls()).toEqual([]);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
  });

  test('ignores quoted calls and waits for response completion and upload before sending once', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);
    await page.locator('main').evaluate(
      (main, text) => {
        main.innerHTML =
          '<div class="AdmSkc"><div class="sUKAcb"><span jsname="y5v2y"><pre></pre></span></div></div><aside><pre></pre></aside>';
        main.querySelectorAll('pre').forEach(pre => (pre.textContent = text));
      },
      call('echo', 8, 'quoted'),
    );
    const text = call('echo', 9, 'Xin chào 🦀');
    const end = text.lastIndexOf('\n');
    await response(page, text.slice(0, end), false);
    const block = page.locator('.aiModeUiCodeBlock__Container');
    await block
      .locator('pre code')
      .first()
      .evaluate((code, tail) => code.append(tail), text.slice(end));
    // The JSONL can be syntactically complete while Google is still rendering the turn.
    await page.waitForTimeout(1500);
    expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
    await block.evaluate(node => node.setAttribute('data-complete', 'true'));
    await expect(page.getByRole('progressbar', { name: 'Uploading file' })).toBeVisible();
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page.locator('[role=progressbar]').evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions), { timeout: 12000 })
      .toEqual([expect.stringContaining('dw-result-009-sample-echo.txt')]);
    await response(page, text);
    await page.waitForTimeout(2000);
    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.args.message),
    ).toEqual(['Xin chào 🦀']);
    expect(await page.evaluate(() => window.uploads.map(file => file.name))).toEqual(['dw-result-009-sample-echo.txt']);
    expect(await page.evaluate(() => window.submissions)).toHaveLength(1);
  });

  test('unarmed AI Mode card displays Paused · Click Run instead of Ready and arms on manual Run', async ({
    lab,
  }, info) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await response(page, call('echo', 101, 'unarmed-first'));
    const card = page.locator('main .function-block:visible').last();
    await expect(card).toBeVisible();
    await page.waitForTimeout(800);
    expect(lab.calls()).toEqual([]);
    await expect(card).toContainText('Paused · Click Run');
    await expect(card).not.toContainText(/\bReady\b/);
    await page.screenshot({ path: info.outputPath('paused-click-run.png') });

    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('sample.echo finished');
    const progress = page.getByRole('progressbar', { name: 'Uploading file' });
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBeGreaterThanOrEqual(1);
    await page.evaluate(() => {
      window.uploads.length = 0;
      window.submissions.length = 0;
      document.querySelectorAll('.iLxK4c').forEach(node => node.remove());
      document.querySelectorAll<HTMLInputElement>('input[type=file]').forEach(el => {
        el.value = '';
      });
      const input = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="Ask anything"]');
      if (input) input.value = '';
    });

    await response(page, call('echo', 102, 'auto-after-run'));
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions))
      .toEqual([expect.stringContaining('102-sample-echo.txt')]);
  });

  test('armed AI Mode stays armed across ephemeral promotion, query param updates, and trusted follow-up q changes', async ({
    lab,
  }, info) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page, '/search?udm=50&aep=11');
    await page.evaluate(() => (window as any).remount());
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);

    const clearComposer = () =>
      page.evaluate(() => {
        window.uploads.length = 0;
        window.submissions.length = 0;
        document.querySelectorAll('.iLxK4c').forEach(node => node.remove());
        document.querySelectorAll<HTMLInputElement>('input[type=file]').forEach(el => {
          el.value = '';
        });
        const input = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="Ask anything"]');
        if (input) input.value = '';
      });

    await page.evaluate(() => history.replaceState({}, '', '/search?q=first&udm=50&mstk=tok1'));
    await response(page, call('echo', 102, 'after-promote'));
    const progress = page.getByRole('progressbar', { name: 'Uploading file' });
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions))
      .toEqual([expect.stringContaining('102-sample-echo.txt')]);
    await clearComposer();

    await page.evaluate(() => history.replaceState({}, '', '/search?q=first&udm=50&mstk=tok2&csuir=1&ved=abc'));
    await response(page, call('echo', 103, 'after-mstk'));
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions))
      .toEqual([expect.stringContaining('103-sample-echo.txt')]);
    await clearComposer();

    await page.locator('[data-xid="input-plate-send-button"]').evaluate((button: HTMLButtonElement) => {
      const orig = button.onclick;
      button.onclick = event => {
        history.pushState({}, '', '/search?q=go+for+5867&udm=50&mstk=tok3');
        orig?.call(button, event);
      };
    });
    await page.getByPlaceholder('Ask anything').fill('go for 5867');
    await page.locator('[data-xid="input-plate-send-button"]').click();
    await expect.poll(() => page.evaluate(() => window.submissions)).toEqual(['go for 5867']);
    await clearComposer();

    await response(page, call('echo', 104, 'after-followup'));
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions))
      .toEqual([expect.stringContaining('104-sample-echo.txt')]);
    await page.screenshot({ path: info.outputPath('armed-followup-auto-executed.png') });
    await clearComposer();

    await page.evaluate(() => history.pushState({}, '', '/search?q=unrelated-thread&udm=50'));
    await response(page, call('echo', 105, 'unrelated'));
    const card105 = page.locator('main .function-block:visible').last();
    await expect(card105).toBeVisible();
    await page.waitForTimeout(800);
    expect(lab.calls().filter(c => c.args.message === 'unrelated')).toEqual([]);
    await expect(card105).toContainText('Paused · Click Run');
  });

  test('reloaded AI Mode tab auto-executes subsequent turns immediately after manual Run', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await page.reload();
    await expect(settings(page)).toBeVisible();

    await response(page, call('echo', 201, 'after-reload-manual'));
    const card = page.locator('main .function-block:visible').last();
    await expect(card).toBeVisible();
    await page.waitForTimeout(800);
    expect(lab.calls()).toEqual([]);

    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('sample.echo finished');
    const progress = page.getByRole('progressbar', { name: 'Uploading file' });
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBeGreaterThanOrEqual(1);
    await page.evaluate(() => {
      window.uploads.length = 0;
      window.submissions.length = 0;
      document.querySelectorAll('.iLxK4c').forEach(node => node.remove());
      document.querySelectorAll<HTMLInputElement>('input[type=file]').forEach(el => {
        el.value = '';
      });
      const input = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="Ask anything"]');
      if (input) input.value = '';
    });

    await response(page, call('echo', 202, 'after-reload-auto'));
    await expect(progress).toBeVisible();
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions))
      .toEqual([expect.stringContaining('202-sample-echo.txt')]);
    expect(lab.calls().map(c => c.args.message)).toEqual(['after-reload-manual', 'after-reload-auto']);
  });

  test('composer remount before 350ms debounce does not swallow a fresh turn into history', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await openGoogle(page);
    await expect(settings(page)).toBeVisible();
    await armGoogle(page, true);

    await response(page, call('echo', 301, 'remount-before-debounce'));
    await page.waitForTimeout(50);
    await page.evaluate(() => (window as any).remount());
    const progress = page.getByRole('progressbar', { name: 'Uploading file' });
    await expect(progress).toBeVisible({ timeout: 8000 });
    await progress.evaluate(node => node.remove());
    await expect
      .poll(() => page.evaluate(() => window.submissions))
      .toEqual([expect.stringContaining('301-sample-echo.txt')]);
    expect(lab.calls().filter(c => c.args.message === 'remount-before-debounce')).toHaveLength(1);
  });
});
