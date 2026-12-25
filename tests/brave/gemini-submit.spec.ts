import { expect, type Page } from '@playwright/test';
import { attachmentPrompt, openTrace, call, test, turn, turnAndRun } from './fixture';

async function composer(page: Page, modern = false) {
  await page.route('https://gemini.google.com/**', route => route.fulfill({ path: 'tests/brave/chat.html' }));
  await page.goto('https://gemini.google.com/app/echo');
  await page.evaluate(modern => {
    const form = document.querySelector('form')!;
    form.innerHTML = `
      <div class="previews"></div>
      <div contenteditable="true" role="textbox" ${modern ? 'data-test-id="prompt-input"' : 'class="ql-editor textarea new-input-ui"'}><p><br></p></div>
      <div class="leading-actions-wrapper"><button type="button">Add files</button></div>
      <input type="file" multiple hidden>
      <button data-test-id="send-button" aria-label="Send message" disabled>Send</button>`;
    if (!modern) form.className = 'text-input-field';
    const editor = form.querySelector<HTMLElement>('[contenteditable]')!;
    const preview = form.querySelector('.previews')!;
    const add = (files: FileList) => {
      for (const file of files) {
        window.uploads.push(file);
        const chip = document.createElement('div');
        chip.className = 'file-preview';
        chip.textContent = file.name;
        chip.setAttribute('aria-busy', 'true');
        preview.append(chip);
      }
    };
    form.ondrop = e => {
      e.preventDefault();
      add(e.dataTransfer!.files);
    };
    const picker = form.querySelector('input')!;
    picker.onchange = () => add(picker.files!);
    form.onsubmit = e => {
      e.preventDefault();
      window.submissions.push(editor.innerText);
      editor.innerHTML = '<p><br></p>';
      preview.replaceChildren();
    };
  }, modern);
  await expect(page.getByTitle('Server settings', { exact: true })).toBeVisible();
}

const sent = (page: Page) => page.evaluate(() => window.submissions);
const ready = (page: Page) => page.locator('.file-preview').evaluate(el => el.removeAttribute('aria-busy'));
const enable = (page: Page) =>
  page.getByRole('button', { name: 'Send message' }).evaluate((button: HTMLButtonElement) => {
    button.disabled = false;
  });

test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

test('Gemini keeps Auto Attach independent of Auto Submit across reload', async ({ lab }, info) => {
  const { page } = lab;
  await composer(page);
  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await trigger.click();
  await page.locator('#auto-submit-toggle').press('Space');
  await expect(page.locator('#auto-submit-toggle')).not.toBeChecked();
  await expect(page.locator('#auto-insert-toggle')).toBeChecked();
  await page.keyboard.press('Escape');
  await page.reload();
  await page.locator('form').evaluate(el => el.setAttribute('class', 'leading-actions-wrapper'));
  await trigger.click();
  await expect(page.locator('#auto-submit-toggle')).not.toBeChecked();
  await expect(page.locator('#auto-insert-toggle')).toBeChecked();
  await expect(page.locator('#auto-execute-toggle')).toBeChecked();
  await page.screenshot({ path: info.outputPath('toggles.png') });
});

test('Gemini delivers an MCP failure and a successful follow-up once each', async ({ lab }) => {
  const { page } = lab;
  await lab.connect();
  await composer(page);
  await enable(page);
  for (const [index, name] of ['fail', 'echo'].entries()) {
    if (index === 0) await turnAndRun(page, call(name, index + 1, 'recovered'));
    else await turn(page, call(name, index + 1, 'recovered'));
    await ready(page);
    await expect.poll(() => sent(page)).toHaveLength(index + 1);
  }
  expect(lab.calls().map(c => c.name)).toEqual(['fail', 'echo']);
  expect(await page.evaluate(() => Promise.all(window.uploads.map(f => f.text())))).toEqual([
    expect.stringContaining('Fixture rejected'),
    expect.stringContaining('recovered'),
  ]);
  expect(await sent(page)).toEqual([expect.stringContaining('FAILED'), expect.stringContaining('sample-echo')]);
});

for (const scenario of [
  'normal',
  'TXT tile',
  'removed tile',
  'late Send',
  'slow upload',
  'prompt-input',
  'draft',
  'navigation',
]) {
  test('Gemini delivery with ' + scenario, async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    await composer(page, scenario === 'prompt-input');
    await turnAndRun(page, call('echo', 42, 'safe test'));
    await expect(page.locator('.file-preview')).toBeVisible();
    if (scenario.endsWith('tile')) {
      await page.locator('.file-preview').evaluate(preview => {
        const stem = preview.textContent!.slice(0, -4);
        const tile = document.createElement('gem-attachment');
        tile.className = 'gem-attachment gem-attachment-tile lm-enabled';
        tile.innerHTML =
          '<mat-basic-chip><span class="gem-attachment-content">' +
          '<span class="gem-attachment-extension-label">TXT</span>' +
          '<span class="gem-attachment-text">' +
          stem +
          '</span>' +
          '<gem-icon-button><button type="button" aria-label="close ' +
          stem +
          '">×</button></gem-icon-button>' +
          '</span></mat-basic-chip>';
        tile.querySelector('button')!.onclick = () => tile.remove();
        preview.replaceWith(tile);
      });
    }
    if (scenario === 'slow upload') await page.waitForTimeout(16000);
    if (scenario !== 'late Send' && scenario !== 'navigation') await enable(page);
    if (scenario === 'draft') await page.locator('[contenteditable=true]').fill('my draft');
    if (!scenario.endsWith('tile')) await ready(page);
    if (scenario === 'removed tile') {
      await expect(page.locator('#mcp-input-chips-host')).toBeVisible();
      await page.getByRole('button', { name: /^close dw-result/ }).click();
    }
    if (scenario === 'TXT tile') {
      const panel = await openTrace(lab);
      await expect(panel.getByText(/Preview verification · Confirmed/)).toBeVisible();
    }
    const editor = page.locator('[contenteditable=true]');
    if (scenario === 'late Send' || scenario === 'navigation') {
      await expect(editor).toContainText('dw-result-042-sample-echo.txt');
      await page.waitForTimeout(600);
      if (scenario === 'navigation') await page.evaluate(() => history.pushState({}, '', '/app/other'));
      await enable(page);
    }
    if (scenario === 'draft' || scenario === 'navigation' || scenario === 'removed tile') {
      await page.waitForTimeout(3200);
      expect(await sent(page)).toEqual([]);
      if (scenario === 'draft') await expect(editor).toHaveText('my draft');
    } else {
      await expect.poll(() => sent(page)).toEqual([expect.stringContaining('dw-result-042-sample-echo.txt')]);
      await page.waitForTimeout(700);
      expect(await sent(page)).toHaveLength(1);
      attachmentPrompt((await sent(page))[0]);
    }
    expect(await page.evaluate(() => window.uploads.length)).toBe(1);
    expect(lab.calls().map(c => c.args.message)).toEqual(['safe test']);
    await page.screenshot({ path: info.outputPath('delivery.png') });
  });
}

test('Gemini dead drop listener falls back to inline text and auto-submits', async ({ lab }) => {
  test.setTimeout(45000);
  const { page } = lab;
  await lab.connect();
  await composer(page);
  await page.evaluate(() => {
    const form = document.querySelector('form')!;
    form.ondrop = e => {
      e.preventDefault();
    };
    const picker = form.querySelector<HTMLInputElement>('input[type="file"]')!;
    picker.onchange = () => {};
  });
  await enable(page);
  await turnAndRun(page, call('echo', 88, 'dead-drop-fallback'));
  await expect.poll(() => sent(page), { timeout: 15000 }).toEqual([expect.stringContaining('dead-drop-fallback')]);
  await expect(page.locator('.function-block:visible').getByText(/Attachment unconfirmed/)).toHaveCount(0);
  expect(lab.calls().map(c => c.args.message)).toEqual(['dead-drop-fallback']);
});

test('an unrecognized Gemini tile leaves one execution for review', async ({ lab }, info) => {
  test.setTimeout(60000);
  const { page } = lab;
  await lab.connect();
  await composer(page);
  const panel = await openTrace(lab);
  await turnAndRun(page, call('echo', 7, 'secret'));
  await page.locator('.file-preview').evaluate(tile => {
    tile.setAttribute('class', 'unknown');
    tile.textContent = 'Unknown';
  });
  await enable(page);
  await expect(panel.getByText(/Review needed/)).toBeVisible({ timeout: 35000 });
  await expect(panel.locator('summary')).toContainText('Execution succeeded');
  await expect(panel.getByText('Call 1 · Submission · Skipped')).toBeVisible();
  const strip = page.locator('.function-block:visible .dw-action-strip');
  await expect(strip.getByRole('button', { name: 'Paste as text' })).toBeVisible();
  await expect(strip.getByRole('button', { name: 'Send anyway' })).toBeVisible();
  await panel.screenshot({ path: info.outputPath('review.png') });
  expect(lab.calls()).toHaveLength(1);
  expect(await page.evaluate(() => window.uploads.length)).toBe(1);
  expect(await sent(page)).toEqual([]);
  await strip.getByRole('button', { name: 'Paste as text' }).click();
  await expect(page.locator('[contenteditable=true]')).toContainText('secret');
  await expect(strip).toHaveCount(0);
  expect(await sent(page)).toEqual([]);
});
