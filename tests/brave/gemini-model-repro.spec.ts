import { expect, type Page } from '@playwright/test';
import { test, turnAndRun } from './fixture';

// Reproduction: inserting + auto-submitting a tool result must not touch the
// Gemini model selector. Composer modeled on the reported screenshot:
// "+" add-files, model picker ("Neon"), mic, wrapped Send inside the trailing
// actions container.

async function composer(page: Page, sendContainer: boolean) {
  await page.route('https://gemini.google.com/**', route => route.fulfill({ path: 'tests/brave/chat.html' }));
  await page.goto('https://gemini.google.com/app/echo');
  await page.evaluate(sendContainer => {
    const form = document.querySelector('form')!;
    form.innerHTML = `
      <div class="previews"></div>
      <div class="input-area">
        <div contenteditable="true" role="textbox" class="ql-editor textarea new-input-ui"><p><br></p></div>
        <div class="leading-actions-wrapper"><button type="button" aria-label="Add files">+</button></div>
        <input type="file" multiple hidden>
        <div class="${sendContainer ? 'send-button-container' : 'trailing-actions'}">
          <button type="button" class="model-selector" aria-haspopup="menu" aria-label="Model selector, current model Neon">
            <span class="model-name">Neon</span><mat-icon fonticon="expand_more">expand_more</mat-icon>
          </button>
          <button type="button" aria-label="Microphone"><mat-icon fonticon="mic">mic</mat-icon></button>
          <gem-icon-button aria-label="Send message"><button type="button" aria-label="Send message"><mat-icon fonticon="arrow_upward">↑</mat-icon></button></gem-icon-button>
        </div>
      </div>
      <div class="model-menu" hidden>
        <button type="button" class="model-option">Helium</button>
        <button type="button" class="model-option">Neon</button>
      </div>`;
    form.className = 'input-area-container';
    const editor = form.querySelector<HTMLElement>('.ql-editor')!;
    const preview = form.querySelector('.previews')!;
    const menu = form.querySelector<HTMLElement>('.model-menu')!;
    const modelName = form.querySelector('.model-name')!;
    (window as any).__dwClicks = [];
    document.addEventListener(
      'click',
      event => {
        const btn = (event.target as HTMLElement).closest('button');
        if (btn)
          (window as any).__dwClicks.push(
            btn.getAttribute('aria-label') || btn.className || btn.textContent?.trim().slice(0, 24),
          );
      },
      true,
    );
    form.querySelector('.model-selector')!.addEventListener('click', () => {
      menu.hidden = !menu.hidden;
    });
    for (const option of form.querySelectorAll('.model-option'))
      option.addEventListener('click', () => {
        modelName.textContent = option.textContent;
        menu.hidden = true;
      });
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
    form.querySelector<HTMLInputElement>('input[type="file"]')!.onchange = e =>
      add((e.target as HTMLInputElement).files!);
    const submit = () => {
      window.submissions.push(editor.innerText);
      const el = document.createElement('article');
      el.dataset.messageAuthorRole = 'user';
      el.textContent = editor.innerText;
      document.querySelector('main')!.append(el);
      editor.innerHTML = '<p><br></p>';
      preview.replaceChildren();
    };
    form.querySelector('gem-icon-button button')!.addEventListener('click', submit);
    form.onsubmit = e => {
      e.preventDefault();
      submit();
    };
  }, sendContainer);
  await expect(page.getByTitle('Server settings', { exact: true })).toBeVisible();
}

const clicks = (page: Page) => page.evaluate(() => (window as any).__dwClicks as string[]);
const model = (page: Page) => page.locator('.model-name').innerText();
const sent = (page: Page) => page.evaluate(() => window.submissions);

async function run(page: Page) {
  const block = [
    '```js',
    '// @dw:run BRVMOD #7 {"timeout_ms":30000}',
    'return await mcp.sh({ command: "printf model-probe" });',
    '// @dw:end BRVMOD #7',
    '```',
  ].join('\n');
  const card = await turnAndRun(page, block);
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
  await expect
    .poll(
      async () =>
        (await sent(page)).some(s => s.includes('model-probe')) ||
        (await page.locator('.ql-editor').innerText()).includes('model-probe'),
      { timeout: 8000 },
    )
    .toBe(true);
  return card;
}

test.describe('Gemini model selector preservation', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'adaptive' } });

  test('insert + auto-submit keeps selected model Neon (model button in send-button-container)', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();
    await composer(page, true);
    await run(page);
    await expect.soft.poll(() => sent(page), { timeout: 8000 }).toEqual([expect.stringContaining('model-probe')]);
    await page.screenshot({ path: info.outputPath('model-state.png') });
    expect
      .soft(await clicks(page), `clicked: ${(await clicks(page)).join(' | ')}`)
      .not.toContain(expect.stringContaining('Model selector'));
    await expect(page.locator('.model-name')).toHaveText('Neon');
    expect(await model(page)).toBe('Neon');
  });

  test('control: model button outside send-button-container', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    await composer(page, false);
    await run(page);
    await expect.poll(() => sent(page), { timeout: 8000 }).toEqual([expect.stringContaining('model-probe')]);
    expect(await clicks(page)).not.toContain(expect.stringContaining('Model selector'));
    expect(await model(page)).toBe('Neon');
  });
});
