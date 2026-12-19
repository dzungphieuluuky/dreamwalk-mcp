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
        "export { renderFunctionCall } from './pages/content/src/render_prescript/src/renderer/functionBlock'; export { hostBusy } from './pages/content/src/services/automation-batch';",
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

async function fixture(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('https://gemini.google.com/**', route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<main></main><form><input type="file" multiple><div class="ql-editor" contenteditable="true"></div><button type="button" class="send-button"><mat-icon fonticon="arrow_upward"></mat-icon></button></form>',
    }),
  );
  await page.goto('https://gemini.google.com/app/test');
  await page.addScriptTag({ content: script });
  await page.evaluate(() => {
    window.__mcpAutomationState = {
      autoSubmit: true,
      autoInsert: true,
      autoExecute: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    };
    window.runs = [];
    window.completedEvents = [];
    document.addEventListener('mcp:tool-execution-complete', e => {
      window.completedEvents.push(e.detail);
    });
    window.mcpClient = {
      isReady: () => true,
      callTool: async (name, params, callId) => {
        window.runs.push({ name, callId });
        if (String(callId) === 'err') throw new Error('fixture tool failed');
        return `ok-${callId}`;
      },
    };
    window.sourceFor = id =>
      [
        { type: 'function_call_start', name: 'fixture_tool', call_id: id },
        { type: 'parameter', key: 'value', value: `v-${id}` },
        { type: 'function_call_end', call_id: id },
      ]
        .map(obj => JSON.stringify(obj))
        .join('\n');
    window.addTurnWithCalls = ids => {
      const main = document.querySelector('main');
      main.insertAdjacentHTML('beforeend', '<user-query>Prompt</user-query><model-response></model-response>');
      const turn = main.lastElementChild;
      const pre = document.createElement('pre');
      pre.textContent = ids.map(id => window.sourceFor(id)).join('\n');
      turn.appendChild(pre);
      automation.renderFunctionCall(pre, { current: false });
    };
  });
  return page;
}

test('executes multi-call JSONL blocks serially and dispatches completion events for both success and error', async t => {
  const page = await fixture(t);
  await page.evaluate(() => addTurnWithCalls([1, 'err']));
  await page.waitForFunction(() => window.completedEvents.length === 2, null, { timeout: 5000 });
  const [runs, events] = await page.evaluate(() => [window.runs, window.completedEvents]);
  assert.deepEqual(
    runs.map(r => String(r.callId)),
    ['1', 'err'],
  );
  assert.match(events[0].result, /call_id="1"[\s\S]+ok-1/);
  assert.match(events[1].result, /call_id="err"[\s\S]+fixture tool failed/);
});

test('executes calls across Turn 1 and Turn 2 without manual turn arming', async t => {
  const page = await fixture(t);
  await page.evaluate(() => addTurnWithCalls([10]));
  await page.waitForFunction(() => window.completedEvents.length === 1, null, { timeout: 5000 });
  await page.evaluate(() => addTurnWithCalls([20, 21]));
  await page.waitForFunction(() => window.completedEvents.length === 3, null, { timeout: 5000 });
  const callIds = await page.evaluate(() => window.runs.map(r => String(r.callId)));
  assert.deepEqual(callIds, ['10', '20', '21']);
});

test('hostBusy detects visible Lumi stop icon and ignores hidden stop remnants', async t => {
  const page = await fixture(t);
  const states = await page.evaluate(() => {
    const initial = automation.hostBusy();
    const stopBtn = document.createElement('button');
    stopBtn.innerHTML = '<mat-icon fonticon="stop"></mat-icon>';
    document.body.appendChild(stopBtn);
    const whileVisible = automation.hostBusy();
    stopBtn.style.opacity = '0';
    const whileHidden = automation.hostBusy();
    return { initial, whileVisible, whileHidden };
  });
  assert.deepEqual(states, { initial: false, whileVisible: true, whileHidden: false });
});
