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
        "export { renderFunctionCall } from './pages/content/src/render_prescript/src/renderer/functionBlock'; export { hostBusy, armAutomationSession } from './pages/content/src/services/automation-batch';",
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

async function fixture(t, armed = true) {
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
  await page.evaluate(armed => {
    window.__mcpAutomationState = {
      autoSubmit: true,
      autoInsert: true,
      autoExecute: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    };
    if (armed) automation.armAutomationSession();
    window.runs = [];
    window.completedEvents = [];
    document.addEventListener('mcp:tool-execution-complete', e => {
      window.completedEvents.push(e.detail);
    });
    window.mcpClient = {
      isReady: () => true,
      callTool: async (name, params, callId) => {
        window.runs.push({ name, params, callId });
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
  }, armed);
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

test('executes calls across Turn 1 and Turn 2 without rearming between turns', async t => {
  const page = await fixture(t, false);
  await page.evaluate(() => addTurnWithCalls([10]));
  await page.getByRole('button', { name: 'Run', exact: true }).click({ timeout: 5000 });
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

test('literal scripts stream without executing embedded metadata or truncated commands', async t => {
  const page = await fixture(t);
  const command = [
    "printf '%s\\n' \"$HOME\"", "cat <<'EOF'", '{"type":"function_call_start","name":"other","call_id":9}',
    '{"type":"function_call_end","call_id":9}', 'EOF', '\t echo "🦀"  ',
  ].join('\n');
  const partial = [
    '{"type":"function_call_start","name":"desktop.start_process","call_id":8}',
    '{"type":"parameter","key":"timeout_ms","value":30000}',
    '{"type":"parameter_start","key":"command","delimiter":"END_8"}', command,
  ].join('\n');
  await page.evaluate(text => {
    window.sourceFor = () => text;
    addTurnWithCalls([8]);
  }, partial);
  const pre = page.locator('model-response > pre');
  assert.equal(await page.locator('.execute-button').count(), 0);
  assert.match(await page.locator('.literal-error').textContent(), /END_8/);
  await pre.evaluate(el => {
    el.textContent += '\nEND_8\n{"type":"function_call_end","call_id":8}';
    automation.renderFunctionCall(el, { current: false });
  });
  await page.waitForFunction(() => runs.length, null, { timeout: 4000 });
  assert.deepEqual(await page.evaluate(() => runs), [
    { name: 'desktop.start_process', params: { command, timeout_ms: 30000 }, callId: '8' },
  ]);
  assert.equal(await page.locator('.literal-error').count(), 0);
});

test('appending malformed text before scheduled execution invalidates a literal call', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.sourceFor = () => [
      '{"type":"function_call_start","name":"start_process","call_id":5}',
      '{"type":"parameter","key":"timeout_ms","value":1000}',
      '{"type":"parameter_start","key":"command","delimiter":"END"}', 'pwd', 'END',
      '{"type":"function_call_end","call_id":5}',
    ].join('\n');
    addTurnWithCalls([5]);
    document.querySelector('model-response > pre').textContent += '\ninvalid';
  });
  await page.locator('.execute-button').click();
  await page.waitForTimeout(1000);
  assert.deepEqual(await page.evaluate(() => runs), []);
});

test('a late Markdown fence with stray text does not change the command', async t => {
  const page = await fixture(t);
  const command = "cd /run/media/dung-pham/DATA/personal/Dreamwalk-MCP && cat apps/extension/src/background/trace-store.ts && echo '=== Sidebar lines 760-845 ===' && sed -n '760,845p' pages/content/src/components/sidebar/Sidebar.tsx";
  await page.evaluate(command => {
    window.sourceFor = () => [
      '{"type":"function_call_start","name":"desktop-commander.start_process","call_id":15}',
      '{"type":"parameter","key":"timeout_ms","value":30000}',
      '{"type":"parameter_start","key":"command","delimiter":"END_COMMAND_15"}',
      command, 'END_COMMAND_15',
      '{"type":"function_call_end","call_id":15}',
    ].join('\n');
    addTurnWithCalls([15]);
    const pre = document.querySelector('model-response > pre');
    pre.append('\n``` 방');
    automation.renderFunctionCall(pre, { current: false });
  }, command);
  assert.equal(await page.locator('.literal-error').count(), 0);
  await page.waitForFunction(() => runs.length, null, { timeout: 4000 });
  assert.deepEqual(await page.evaluate(() => runs), [{
    name: 'desktop-commander.start_process', callId: '15', params: { timeout_ms: 30000, command },
  }]);
});

test('changing the script inside a valid call still blocks dispatch', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.sourceFor = () => [
      '{"type":"function_call_start","name":"start_process","call_id":7}',
      '{"type":"parameter","key":"timeout_ms","value":1000}',
      '{"type":"parameter_start","key":"command","delimiter":"END"}', 'pwd', 'END',
      '{"type":"function_call_end","call_id":7}',
    ].join('\n');
    addTurnWithCalls([7]);
    const pre = document.querySelector('model-response > pre');
    pre.textContent = pre.textContent.replace('pwd', 'ls') + '\n``` 방';
  });
  await page.locator('.execute-button').click();
  await page.waitForTimeout(1000);
  assert.deepEqual(await page.evaluate(() => runs), []);
  assert.match(await page.locator('.function-result-error').textContent(), /Command changed/);
});

test('literal command round-trips backslashes and nested fences to the mock receiver', async t => {
  const page = await fixture(t);
  const command = ["printf '%s\\n' \"quoted \\\"text\\\"\"","cat <<'FIXTURE_TEXT'","\u0060\u0060\u0060text","C:\\tmp\\fixture\\name","regex: \\s+\\w+ | literal \\n | emoji 🦀","\u0060\u0060\u0060","FIXTURE_TEXT","\tlast line with trailing spaces  ",""].join('\n');
  const delimiter = 'END_LITERAL_FIXTURE_31';
  const fence = String.fromCharCode(96).repeat(4);
  const block = [
    fence + 'jsonl',
    JSON.stringify({ type: 'function_call_start', name: 'desktop.start_process', call_id: 31 }),
    JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 1000 }),
    JSON.stringify({ type: 'parameter_start', key: 'command', delimiter }),
    command,
    delimiter,
    JSON.stringify({ type: 'function_call_end', call_id: 31 }),
    fence,
  ].join('\n');
  await page.evaluate(text => {
    window.sourceFor = () => text;
    window.addTurnWithCalls([31]);
  }, block);
  await page.waitForFunction(() => window.completedEvents.length === 1, null, { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.runs), [
    { name: 'desktop.start_process', params: { command, timeout_ms: 1000 }, callId: '31' },
  ]);
  assert.equal(await page.locator('.literal-error').count(), 0);
});

test('a literal delimiter collision reports a parse error and never calls the mock', async t => {
  const page = await fixture(t);
  const delimiter = 'END_LITERAL_FIXTURE_32';
  const block = [
    JSON.stringify({ type: 'function_call_start', name: 'desktop.start_process', call_id: 32 }),
    JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 1000 }),
    JSON.stringify({ type: 'parameter_start', key: 'command', delimiter }),
    'fixture text before an accidental delimiter',
    delimiter,
    'fixture text after the accidental delimiter',
    delimiter,
    JSON.stringify({ type: 'function_call_end', call_id: 32 }),
  ].join('\n');
  await page.evaluate(text => {
    window.sourceFor = () => text;
    window.addTurnWithCalls([32]);
  }, block);
  assert.match(await page.locator('.literal-error').textContent(), /Invalid JSON metadata/);
  assert.equal(await page.locator('.execute-button').count(), 0);
  await page.waitForTimeout(1000);
  assert.deepEqual(await page.evaluate(() => window.runs), []);
  assert.deepEqual(await page.evaluate(() => window.completedEvents), []);
});

test('a wrong literal closing ID shows a final error and only a fresh corrected call runs', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.sourceFor = closingId => [
      '{"type":"function_call_start","name":"desktop-commander.start_process","call_id":13}',
      '',
      '{"type":"parameter","key":"timeout_ms","value":1000}',
      '{"type":"parameter_start","key":"command","delimiter":"END_ID_FIX"}',
      'printf fixture', 'END_ID_FIX',
      JSON.stringify({ type: 'function_call_end', call_id: closingId }),
    ].join('\n');
    addTurnWithCalls([12]);
  });
  const invalid = page.locator('.function-block').first();
  assert.match(await invalid.locator('.literal-error').textContent(), /"function_call_end","call_id":13/);
  assert.equal(await invalid.locator('.execute-button').count(), 0);
  assert.equal(await invalid.evaluate(el => el.classList.contains('function-loading')), false);
  await page.evaluate(() => addTurnWithCalls([13]));
  await page.waitForFunction(
    () => window.runs.length === 1 && window.completedEvents.some(e => String(e.result || '').includes('ok-13')),
    null,
    { timeout: 5000 },
  );
  assert.deepEqual(await page.evaluate(() => window.runs), [
    { name: 'desktop-commander.start_process', params: { command: 'printf fixture', timeout_ms: 1000 }, callId: '13' },
  ]);
});
