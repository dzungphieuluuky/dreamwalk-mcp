// Run with Node's test runner, Playwright Chromium and esbuild installed.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

let browser;
let script;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const bundle = await build({
    stdin: {
      contents:
        "export * from './pages/content/src/services/gemini-automation'; export {renderFunctionCall} from './pages/content/src/render_prescript/src/renderer/functionBlock';",
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: 'iife',
    globalName: 'automation',
    write: false,
  });
  script = bundle.outputFiles[0].text;
});
after(() => browser?.close());

async function fixture(t, delay = 0) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('https://gemini.google.com/**', route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<main></main><form><input type="file"><div class="ql-editor" contenteditable="true"></div><button type="button" class="send-button">Send</button></form>',
    }),
  );
  await page.goto('https://gemini.google.com/app/test');
  await page.addScriptTag({ content: script });
  await page.evaluate(delay => {
    window.__mcpAutomationState = { autoSubmit: true, autoInsert: true, autoExecute: true, autoSubmitDelay: delay };
    window.mcpClient = { isReady: () => true };
    window.runs = 0;
    window.replies = [];
    const main = document.querySelector('main');
    const editor = document.querySelector('.ql-editor');
    window.newTurn = () =>
      main.insertAdjacentHTML('beforeend', '<user-query>Prompt</user-query><model-response></model-response>');
    window.files = [];
    let pendingFile = null;
    document.querySelector('input').onchange = event => {
      const file = event.target.files[0];
      pendingFile = file.text().then(text => {
        files.push(text);
        const preview = document.createElement('div');
        preview.className = 'file-preview';
        preview.textContent = file.name;
        document.querySelector('form').append(preview);
      });
    };
    document.querySelector('button').onclick = () => {
      // A submit click can land before the async file read resolves (fake
      // clock most visibly); record only after the pending read settles.
      (pendingFile ?? Promise.resolve()).then(() => {
        if (files.length) window.replies.push(files.splice(0).join(''));
        document.querySelectorAll('.file-preview').forEach(el => el.remove());
        editor.replaceChildren();
        window.newTurn();
      });
    };
    window.addCall = (index, replace = false) => {
      const turn = main.lastElementChild;
      const pre = replace ? turn.querySelector('pre') : turn.appendChild(document.createElement('pre'));
      if (replace) pre.previousElementSibling.remove();
      const card = document.createElement('div');
      card.className = 'function-block';
      card.innerHTML = '<button class="execute-button">Run</button><div class="function-results-panel"></div>';
      pre.before(card);
      const panel = card.lastElementChild;
      panel.dataset.callId = String(index);
      card.firstElementChild.onclick = () => {
        window.runs++;
        automation.startedGeminiCall(panel);
        automation.finishGeminiCall(panel, '<function_result call_id="' + index + '">ok</function_result>');
      };
      automation.registerGeminiCall(pre, card, 'same-name-and-arguments', 0, () => true, 'pre');
    };
    window.done = () =>
      main.lastElementChild.insertAdjacentHTML(
        'beforeend',
        '<message-actions><button>Copy response</button></message-actions>',
      );
  }, delay);
  return page;
}

test('hydrated completed calls stay manual', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    newTurn();
    addCall(1);
    addCall(2);
    done();
  });
  await page.waitForTimeout(350);
  assert.deepEqual(await page.evaluate(() => [runs, replies]), [0, []]);
});

test('staggered identical calls and a remounted card produce one complete submission', async t => {
  const page = await fixture(t);
  await page.locator('.send-button').click();
  await page.evaluate(() => addCall(1));
  await page.waitForFunction(() => runs === 1);
  await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(() => replies), []);
  await page.evaluate(() => {
    addCall(1, true);
    addCall(2);
    done();
  });
  await page.waitForFunction(() => replies.length === 1);
  assert.deepEqual(await page.evaluate(() => [runs, replies]), [
    2,
    ['<function_result call_id="1">ok</function_result><function_result call_id="2">ok</function_result>'],
  ]);
});

test('a trusted edit during the optional delay preserves the draft', async t => {
  const page = await fixture(t, 2);
  await page.locator('.send-button').click();
  await page.evaluate(() => {
    addCall(1);
    done();
  });
  await page.waitForFunction(() => files.length === 1);
  assert.match(await page.locator('.ql-editor').textContent(), /File attached successfully/);
  await page.waitForTimeout(350);
  await page.locator('.ql-editor').press('End');
  await page.keyboard.insertText('manual edit');
  await page.waitForTimeout(2000);
  assert.deepEqual(await page.evaluate(() => replies), []);
  assert.match(await page.locator('.ql-editor').textContent(), /manual edit/);
});

test('stream-end parser flush executes the final JSONL call and sends its error result', async t => {
  const page = await fixture(t);
  await page.locator('.send-button').click();
  await page.evaluate(() => {
    window.mcpClient.callTool = async () => {
      if (++window.runs === 2) throw Error('fixture tool failed');
      return 'first result';
    };
    const pre = document.createElement('pre');
    const source = id =>
      [
        { type: 'function_call_start', name: 'fixture_tool', call_id: id },
        { type: 'parameter', key: 'value', value: 'identical' },
        { type: 'function_call_end', call_id: id },
      ]
        .map(obj => JSON.stringify(obj))
        .join('\n');
    document.querySelector('model-response').appendChild(pre);
    pre.textContent = source(1);
    automation.renderFunctionCall(pre, { current: false });
    window.finalChunk = () => {
      done();
      pre.textContent += '\n' + source(2);
    };
  });
  await page.waitForFunction(() => runs === 1, null, { timeout: 4000 });
  await page.evaluate(() => finalChunk());
  await page.waitForFunction(() => replies.length === 1, null, { timeout: 4000 });
  assert.equal(await page.evaluate(() => runs), 2);
  assert.match(
    await page.evaluate(() => replies[0]),
    /call_id="1"[\s\S]+first result[\s\S]+call_id="2"[\s\S]+fixture tool failed/,
  );
});

test('switching chats during a submit delay leaves the new conversation alone', async t => {
  const page = await fixture(t, 0.5);
  await page.locator('.send-button').click();
  await page.evaluate(() => {
    addCall(1);
    done();
  });
  await page.waitForFunction(() => files.length === 1);
  await page.evaluate(() => {
    history.pushState({}, '', '/app/other-chat');
    document.querySelector('.ql-editor').textContent = 'other draft';
    newTurn();
    addCall(2);
  });
  await page.waitForTimeout(850);
  assert.deepEqual(await page.evaluate(() => [runs, replies, document.querySelector('.ql-editor').textContent]), [
    1,
    [],
    'other draft',
  ]);
});

test('a long generation survives the old deadline and a temporarily missing composer', async t => {
  const page = await fixture(t);
  await page.clock.install();
  await page.locator('.send-button').click();
  await page.clock.fastForward(65000);
  await page.evaluate(() => {
    window.editor = document.querySelector('.ql-editor');
    editor.remove();
    addCall(1);
    done();
  });
  await page.waitForFunction(() => runs === 1, null, { timeout: 3000 });
  await page.evaluate(() => document.querySelector('form').append(editor));
  for (let i = 0; i < 20; i++) {
    await page.clock.fastForward(1000);
    await page.waitForTimeout(100);
    if (await page.evaluate(() => replies.length === 1)) break;
  }
  assert.match(await page.evaluate(() => replies[0] || ''), /function_result/);
});
