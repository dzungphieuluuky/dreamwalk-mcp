import { expect, type Page } from '@playwright/test';
import { estimateTextTokens } from '../../pages/content/src/services/token-ledger';
import { attachmentPrompt, call, isFirefox, openTrace, test, turn, turnAndRun } from './fixture';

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

async function acknowledgeSubmission(page: Page) {
  await page.evaluate(() => {
    document.querySelector('form')!.addEventListener('submit', () => {
      const el = document.createElement('article');
      el.dataset.messageAuthorRole = 'user';
      el.textContent = window.submissions[0];
      document.querySelector('main')!.append(el);
    });
  });
}

const sent = (page: Page) => page.evaluate(() => window.submissions);
const ready = (page: Page) => page.locator('.file-preview').evaluate(el => el.removeAttribute('aria-busy'));
const enable = (page: Page) =>
  page.getByRole('button', { name: 'Send message' }).evaluate((button: HTMLButtonElement) => {
    button.disabled = false;
  });

test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });

test.describe('Gemini adaptive shell delivery', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'adaptive' } });

  for (const layout of ['wrapped arrow', 'missing Send']) {
    test('successful shell result with ' + layout, async ({ lab }, info) => {
      const { page } = lab;
      await lab.connect();
      await composer(page);
      await acknowledgeSubmission(page);
      await page.evaluate(() => {
        const form = document.querySelector('form')!;
        form.className = 'input-area-container';
        const area = document.createElement('div');
        area.className = 'input-area';
        form.prepend(area);
        area.append(form.querySelector('.ql-editor')!);
        form.querySelector('[data-test-id="send-button"]')!.remove();
        form.insertAdjacentHTML('beforeend', '<button type="button" aria-label="Microphone">Mic</button>');
        form.before(
          Object.assign(document.createElement('button'), {
            textContent: 'Outside',
            onclick: () => window.submissions.push('wrong button'),
          }),
        );
      });
      const block = [
        '```js',
        '// @dw:run BRVTST #421 {"timeout_ms":30000}',
        'return await mcp.sh({ command: "printf successful-shell-probe" });',
        '// @dw:end BRVTST #421',
        '```',
      ].join('\n');
      const card = await turnAndRun(page, block);
      await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
      const editor = page.locator('.ql-editor');
      await expect(editor).toContainText('successful-shell-probe');
      const draft = await editor.innerText();
      const mountArrow = () =>
        page.locator('form').evaluate(form => {
          form.insertAdjacentHTML(
            'beforeend',
            '<gem-icon-button aria-label="Send message"><button>↑</button></gem-icon-button>',
          );
        });
      if (layout === 'wrapped arrow') await mountArrow();
      await page.screenshot({ path: info.outputPath('inserted.png') });
      const pill = card.locator('.dw-lifecycle-pill');
      if (layout === 'missing Send') {
        await expect(pill).toHaveText('Send failed', { timeout: 14000 });
        expect(await sent(page)).toEqual([]);
        expect(await editor.innerText()).toBe(draft);
        await page.screenshot({ path: info.outputPath('blocked.png') });
        if (!isFirefox) {
          const trace = await openTrace(lab);
          await expect(trace.locator('li').filter({ hasText: 'Page control not found' })).toContainText('control=send');
          await page.bringToFront();
        }
        await mountArrow();
        await page.locator('gem-icon-button button').click();
      }
      if (layout === 'wrapped arrow') await expect(pill).toHaveText('Completed');
      await expect.poll(() => sent(page)).toEqual([draft]);
      await expect(editor).toHaveText('');
      await page.screenshot({ path: info.outputPath('outcome.png') });
    });
  }

  test('sends a shell error once when Send sits beside the text field', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    await composer(page);
    await page.evaluate(() => {
      const form = document.querySelector('form')!;
      form.className = 'input-area-container';
      const field = document.createElement('div');
      field.className = 'text-input-field';
      const editor = form.querySelector<HTMLElement>('.ql-editor')!;
      editor.replaceWith(field);
      field.append(editor);
      const outside = document.createElement('button');
      outside.className = 'send-button';
      outside.textContent = 'Outside composer';
      outside.onclick = () => window.submissions.push('wrong button');
      form.before(outside);
    });
    const block = [
      '```js',
      '// @dw:run BRVTST #1 {"timeout_ms":5000}',
      'return await mcp.sh({ command: "printf shell-error-probe >&2; exit 7" });',
      '// @dw:end BRVTST #1',
      '```',
    ].join('\n');
    const card = await turnAndRun(page, block);
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run failed');
    await expect(page.locator('.ql-editor')).toContainText('shell-error-probe');
    await page.screenshot({ path: info.outputPath('composer.png') });
    await enable(page);
    await expect.poll(() => sent(page)).toEqual([expect.stringContaining('shell-error-probe')]);
    await expect(page.locator('.ql-editor')).toHaveText('');
    await page.screenshot({ path: info.outputPath('sent.png') });
    await turn(page, call('echo', 2, 'recovered'));
    await expect
      .poll(() => sent(page))
      .toEqual([expect.stringContaining('shell-error-probe'), expect.stringContaining('recovered')]);
    expect(lab.calls().map(c => c.name)).toEqual(['echo']);
  });
});

test('Gemini counts a delayed submission with its file once', async ({ lab }) => {
  const { page } = lab;
  await lab.connect();
  await composer(page);
  await acknowledgeSubmission(page);
  const metrics = new URL('/metrics', lab.origin).href;
  const total = async () => (await (await page.request.get(metrics)).json()).totals.deliveredTokensEst;
  await page.request.post(metrics + '/reset');
  await turnAndRun(page, call('fail', 1, 'delayed'));
  await ready(page);
  await expect(page.locator('.ql-editor')).toContainText('dw-result-');
  await page.waitForTimeout(700);
  expect(await total()).toBe(0);
  await enable(page);
  await expect.poll(() => sent(page)).toHaveLength(1);
  const prompt = (await sent(page))[0];
  const file = await page.evaluate(() => window.uploads[0].text());
  await expect.poll(total).toBe(estimateTextTokens(prompt) + estimateTextTokens(file));
});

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
  expect(await sent(page)).toEqual([expect.stringContaining('FAILED'), expect.stringContaining('dreamwalk-run')]);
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
    const editor = page.locator('[contenteditable=true]');
    if (scenario === 'late Send' || scenario === 'navigation') {
      await expect(editor).toContainText('dw-result-042-dreamwalk-run.txt');
      await page.waitForTimeout(600);
      if (scenario === 'navigation') await page.evaluate(() => history.pushState({}, '', '/app/other'));
      await enable(page);
    }
    if (scenario === 'draft' || scenario === 'navigation' || scenario === 'removed tile') {
      await page.waitForTimeout(3200);
      expect(await sent(page)).toEqual([]);
      if (scenario === 'draft') await expect(editor).toHaveText('my draft');
    } else {
      await expect.poll(() => sent(page)).toEqual([expect.stringContaining('dw-result-042-dreamwalk-run.txt')]);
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

test('an unrecognized Gemini tile falls back to inline text and auto-submits without review UI', async ({ lab }) => {
  test.setTimeout(60000);
  const { page } = lab;
  await lab.connect();
  await composer(page);
  await turnAndRun(page, call('echo', 7, 'secret'));
  await page.locator('.file-preview').evaluate(tile => {
    tile.setAttribute('class', 'unknown');
    tile.textContent = 'Unknown';
  });
  await enable(page);
  await expect.poll(() => sent(page), { timeout: 35000 }).toEqual([expect.stringContaining('secret')]);
  await expect(page.locator('.function-block:visible .dw-action-strip')).toHaveCount(0);
  expect(lab.calls()).toHaveLength(1);
  expect(await page.evaluate(() => window.uploads.length)).toBe(1);
});

test('Gemini failed tool call inline fallback swaps Mic to Send and auto-submits', async ({ lab }) => {
  test.setTimeout(45000);
  const { page } = lab;
  await lab.connect();
  await composer(page);
  await page.evaluate(() => {
    const form = document.querySelector('form')!;
    const editor = form.querySelector<HTMLElement>('[contenteditable]')!;
    const preview = form.querySelector('.previews')!;
    form.ondrop = e => {
      e.preventDefault();
    };
    const picker = form.querySelector<HTMLInputElement>('input[type="file"]')!;
    picker.onchange = () => {};

    const sendBtn = form.querySelector<HTMLButtonElement>('[data-test-id="send-button"]')!;
    sendBtn.remove();
    const syncActionButton = () => {
      const hasContent = Boolean(editor.textContent?.trim()) || preview.children.length > 0;
      const existing = form.querySelector('[data-test-id="send-button"]');
      if (hasContent && !existing) {
        sendBtn.disabled = false;
        form.append(sendBtn);
      } else if (!hasContent && existing) {
        existing.remove();
      }
    };
    editor.addEventListener('input', syncActionButton);
    new MutationObserver(syncActionButton).observe(editor, { childList: true, subtree: true, characterData: true });
    new MutationObserver(syncActionButton).observe(preview, { childList: true });
    syncActionButton();
  });
  await turnAndRun(page, call('fail', 99, 'inline-fail-mic-swap'));
  await expect.poll(() => sent(page), { timeout: 30000 }).toEqual([expect.stringContaining('Fixture rejected')]);
  expect(lab.calls().map(c => c.name)).toEqual(['fail']);
});

test('Gemini capped failed tool call inline fallback auto-submits despite fetch-hint filename', async ({
  lab,
}, info) => {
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

  await page
    .getByRole('radio', { name: 'Instructions' })
    .or(page.getByRole('tab', { name: 'Instructions' }))
    .click();
  const instructionsPre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
  await expect(instructionsPre).toBeVisible();
  const token = ((await instructionsPre.textContent()) ?? '').match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/)![1]!;

  const block = [
    '```js',
    `// @dw:run ${token} #1 {"timeout_ms":15000}`,
    `return await mcp.sh({ command: ${JSON.stringify(`i=1; while [ $i -le 1200 ]; do echo "err-line-$i xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" >&2; i=$((i+1)); done; exit 1`)} });`,
    `// @dw:end ${token} #1`,
    '```',
  ].join('\n');

  const card = await turn(page, block);
  await card.getByRole('button', { name: 'Run', exact: true }).click();

  await expect.poll(() => sent(page), { timeout: 20000 }).toHaveLength(1);
  const [submitted] = await sent(page);
  expect(submitted).toContain('err-line-1');
  expect(submitted).toContain('mcp.artifact(');
  await page.screenshot({ path: info.outputPath('capped-failed-inline-fallback.png') });
});

test('Gemini Run again failure auto-inserts and auto-submits', async ({ lab }, info) => {
  test.setTimeout(45000);
  const { page } = lab;
  await lab.connect();
  await composer(page);
  await enable(page);

  await turnAndRun(page, call('echo', 111, 'first-ok'));
  await ready(page);
  await expect.poll(() => sent(page), { timeout: 15000 }).toHaveLength(1);

  await page.getByPlaceholder('Search tools...').fill('echo');
  const echoCheckbox = page.getByRole('checkbox', { name: 'Enable echo' }).first();
  await echoCheckbox.click();
  await expect(echoCheckbox).not.toBeChecked();

  await page.locator('.function-block .function-name').last().click();
  await page.getByRole('button', { name: 'Run again', exact: true }).last().click();

  const secondPreview = page.locator('.file-preview').last();
  await expect(secondPreview).toBeVisible({ timeout: 10000 });
  await secondPreview.evaluate(el => el.removeAttribute('aria-busy'));

  await expect.poll(() => sent(page), { timeout: 15000 }).toHaveLength(2);
  const submissions = await sent(page);
  expect(submissions[1]).toContain('FAILED');
  expect(submissions[1]).toContain('dreamwalk-run');

  const uploads = await page.evaluate(() => Promise.all(window.uploads.map(f => f.text())));
  expect(uploads).toHaveLength(2);
  expect(uploads[1]).toContain('disabled');
  await page.screenshot({ path: info.outputPath('run-again-failed-autosubmit.png') });
});

test.describe('Gemini manual submit with staged chips', () => {
  test.use({ automation: { autoExecute: false, autoInsert: true, autoSubmit: false, resultDelivery: 'attachment' } });

  test('Gemini manual Enter submit flushes staged tool result chip', async ({ lab }, info) => {
    test.setTimeout(45000);
    const { page } = lab;
    await lab.connect();
    await composer(page);
    await enable(page);
    await page.evaluate(() => {
      const form = document.querySelector('form')!;
      form.ondrop = e => {
        e.preventDefault();
      };
      const picker = form.querySelector<HTMLInputElement>('input[type="file"]')!;
      picker.onchange = () => {};
      const editor = form.querySelector<HTMLElement>('.ql-editor')!;
      editor.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          form.requestSubmit();
        }
      });
    });

    await turnAndRun(page, call('echo', 201, 'MANUAL_ENTER_RESULT'));
    await expect(page.locator('#mcp-input-chips-host .chip')).toBeVisible({ timeout: 12000 });
    await page.locator('.ql-editor').click();
    await page.keyboard.type('user prompt');
    await page.keyboard.press('Enter');

    await expect.poll(() => sent(page), { timeout: 10000 }).toHaveLength(1);
    const [submitted] = await sent(page);
    expect(submitted).toContain('user prompt');
    expect(submitted).toContain('MANUAL_ENTER_RESULT');
    expect(await page.locator('#mcp-input-chips-host .chip').count()).toBe(0);
    await page.screenshot({ path: info.outputPath('manual-enter-submit.png') });
  });

  test('Gemini manual click on localized ligature Send button flushes staged tool result chip', async ({
    lab,
  }, info) => {
    test.setTimeout(45000);
    const { page } = lab;
    await lab.connect();
    await composer(page);
    await page.evaluate(() => {
      const form = document.querySelector('form')!;
      const area = document.createElement('div');
      area.className = 'input-area-container';
      area.innerHTML = `
        <div class="text-input-field">
          <div class="previews"></div>
          <div contenteditable="true" role="textbox" class="ql-editor textarea new-input-ui"><p><br></p></div>
          <div class="leading-actions-wrapper"><button type="button">Add files</button></div>
          <input type="file" multiple hidden>
          <button type="button" class="mdc-icon-button submit" aria-label="Gửi tin nhắn"><mat-icon>send</mat-icon></button>
        </div>`;
      form.replaceWith(area);
      const editor = area.querySelector<HTMLElement>('.ql-editor')!;
      const sendBtn = area.querySelector<HTMLButtonElement>('button.submit')!;
      sendBtn.addEventListener('click', () => {
        window.submissions.push(editor.innerText);
        editor.innerHTML = '<p><br></p>';
      });
    });

    await turnAndRun(page, call('echo', 202, 'LOCALIZED_CLICK_RESULT'));
    await expect(page.locator('#mcp-input-chips-host .chip')).toBeVisible({ timeout: 12000 });
    await page.locator('.ql-editor').click();
    await page.keyboard.type('user prompt');
    await page.locator('button.submit').click();

    await expect.poll(() => sent(page), { timeout: 10000 }).toHaveLength(1);
    const [submitted] = await sent(page);
    expect(submitted).toContain('user prompt');
    expect(submitted).toContain('LOCALIZED_CLICK_RESULT');
    expect(await page.locator('#mcp-input-chips-host .chip').count()).toBe(0);
    await page.screenshot({ path: info.outputPath('manual-localized-send-click.png') });
  });

  test('Gemini ignores hidden earlier ql-editor and appends chip after multi-paragraph user text', async ({
    lab,
  }, info) => {
    test.setTimeout(45000);
    const { page } = lab;
    await lab.connect();
    await composer(page);
    await enable(page);
    await page.evaluate(() => {
      const form = document.querySelector('form')!;
      form.ondrop = e => {
        e.preventDefault();
      };
      const picker = form.querySelector<HTMLInputElement>('input[type="file"]')!;
      picker.onchange = () => {};
      const hiddenWrap = document.createElement('div');
      hiddenWrap.style.display = 'none';
      hiddenWrap.innerHTML = '<div class="ql-editor textarea new-input-ui" contenteditable="true"><p><br></p></div>';
      document.querySelector('main')!.prepend(hiddenWrap);
    });

    await turnAndRun(page, call('echo', 203, 'MULTILINE_TAIL_RESULT'));
    await expect(page.locator('#mcp-input-chips-host .chip')).toBeVisible({ timeout: 12000 });
    await page.locator('form .ql-editor').evaluate(el => {
      el.innerHTML = '<p>LINE_ONE</p><p>LINE_TWO</p>';
    });
    await page.locator('[data-test-id="send-button"]').click();

    await expect.poll(() => sent(page), { timeout: 10000 }).toHaveLength(1);
    const [submitted] = await sent(page);
    expect(submitted).toContain('LINE_ONE');
    expect(submitted).toContain('LINE_TWO');
    expect(submitted).toContain('MULTILINE_TAIL_RESULT');
    expect(submitted.indexOf('LINE_ONE')).toBeLessThan(submitted.indexOf('LINE_TWO'));
    expect(submitted.indexOf('LINE_TWO')).toBeLessThan(submitted.indexOf('MULTILINE_TAIL_RESULT'));
    await page.screenshot({ path: info.outputPath('manual-multiline-hidden-editor.png') });
  });
});
