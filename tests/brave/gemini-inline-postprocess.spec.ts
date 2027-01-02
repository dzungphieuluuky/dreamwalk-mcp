import { expect, type Page } from '@playwright/test';
import { test, turnAndRun } from './fixture';

// Reproduction: inline delivery must carry the same post-processed markdown
// as attachment delivery (headers/meta table, section headings, PID-line
// stripping), not the raw tool output.

async function composer(page: Page) {
  await page.route('https://gemini.google.com/**', route => route.fulfill({ path: 'tests/brave/chat.html' }));
  await page.goto('https://gemini.google.com/app/echo');
  await page.evaluate(() => {
    const form = document.querySelector('form')!;
    form.innerHTML = `
      <div class="previews"></div>
      <div contenteditable="true" role="textbox" class="ql-editor textarea new-input-ui"><p><br></p></div>
      <div class="leading-actions-wrapper"><button type="button">Add files</button></div>
      <input type="file" multiple hidden>
      <button data-test-id="send-button" aria-label="Send message">Send</button>`;
    form.className = 'text-input-field';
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
    form.querySelector<HTMLInputElement>('input')!.onchange = e => add((e.target as HTMLInputElement).files!);
    form.onsubmit = e => {
      e.preventDefault();
      window.submissions.push(editor.innerText);
      editor.innerHTML = '<p><br></p>';
      preview.replaceChildren();
    };
  });
  await expect(page.getByTitle('Server settings', { exact: true })).toBeVisible();
}

const BLOCK = [
  '```js',
  '// @dw:run BRVPP1 #11 {"timeout_ms":30000}',
  'return await mcp.sh({ command: "printf \'Process started with PID 4242 (shell: /bin/bash)\\\\nInitial output:\\\\n=== Results ===\\\\nprobe-line\\\\ndone-output\\\\n\'" });',
  '// @dw:end BRVPP1 #11',
  '```',
].join('\n');

function expectProcessed(text: string) {
  expect(text).toContain('# Tool result');
  expect(text).toContain('## Results');
  expect(text).not.toContain('Process started with PID');
  expect(text).not.toContain('Initial output:');
  expect(text).toContain('probe-line');
}

test.describe('Gemini inline post-processing', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'inline' } });

  test('inline delivery sends post-processed result markdown', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    await composer(page);
    const card = await turnAndRun(page, BLOCK);
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect
      .poll(() => page.evaluate(() => window.submissions), { timeout: 12000 })
      .toEqual([expect.stringContaining('probe-line')]);
    const text = await page.evaluate(() => window.submissions[0]);
    await page.screenshot({ path: info.outputPath('inline-submitted.png') });
    expectProcessed(text);
  });
});

test.describe('Gemini attachment post-processing (control)', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });

  test('attachment delivery sends post-processed result markdown', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    await composer(page);
    const card = await turnAndRun(page, BLOCK);
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => page.evaluate(() => window.uploads.length), { timeout: 12000 }).toBe(1);
    await page.locator('.file-preview').evaluate(el => el.removeAttribute('aria-busy'));
    const text = await page.evaluate(async () => await window.uploads[0].text());
    expectProcessed(text);
  });
});
