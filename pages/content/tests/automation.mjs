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
      contents: `
        export { armAutomationSession, automationBatch } from './services/automation-batch';
        export { automationService } from './services/automation.service';
        export { ChatGPTAdapter } from './plugins/adapters/chatgpt.adapter';
        export { ZAdapter } from './plugins/adapters/z.adapter';
        export { DeepSeekAdapter } from './plugins/adapters/deepseek.adapter';
        export { AIStudioAdapter } from './plugins/adapters/aistudio.adapter';
        export { ClaudeAdapter } from './plugins/adapters/claude.adapter';
        export { GitHubCopilotAdapter } from './plugins/adapters/ghcopilot.adapter';
        export { GrokAdapter } from './plugins/adapters/grok.adapter';
        export { KimiAdapter } from './plugins/adapters/kimi.adapter';
        export { MistralAdapter } from './plugins/adapters/mistral.adapter';
        export { OpenRouterAdapter } from './plugins/adapters/openrouter.adapter';
        export { PerplexityAdapter } from './plugins/adapters/perplexity.adapter';
        export { QwenAdapter } from './plugins/adapters/qwenchat.adapter';
        export { T3ChatAdapter } from './plugins/adapters/t3chat.adapter';
        export { renderFunctionCall } from './render_prescript/src/renderer/functionBlock';
      `,
      resolveDir: process.cwd() + '/pages/content/src',
    },
    plugins: [
      {
        name: 'fixture-stores',
        setup(builder) {
          builder.onResolve(
            { filter: /\/(ui\.store|adapter\.store|tool\.store|instructionGeneratorCompact|mcpPopover)$/ },
            args => ({ path: args.path, namespace: 'fixture' }),
          );
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: `
          export const useUIStore = {getState: () => ({preferences: window.prefs, addNotification() {}}), subscribe: () => () => {}};
          export const useAdapterStore = {getState: () => ({
            getActiveAdapter: () => ({plugin: window.adapter, status: 'active'})
          })};
          export const useToolStore = { getState: () => ({ availableTools: [{ name: 'fixture_tool' }] }) };
          export const generateBrowserPrimer = () => '';
        `,
          }));
        },
      },
    ],
    bundle: true,
    format: 'iife',
    globalName: 'automation',
    write: false,
  });
  script = bundle.outputFiles[0].text;
});
after(() => browser?.close());

const wrapped = text => '# Tool result\n\n```text\n' + text + '\n```\n';

const hosts = [
  ['ChatGPTAdapter', 'chatgpt.com', 'id="prompt-textarea"', 'data-testid="send-button"'],
  ['ZAdapter', 'chat.z.ai', 'id="chat-input"', 'id="send-message-button"'],
  ['DeepSeekAdapter', 'chat.deepseek.com', 'placeholder="Message DeepSeek"', 'class="ds-button--primary"'],
  ['AIStudioAdapter', 'aistudio.google.com', 'class="textarea" aria-label="Enter a prompt"', 'aria-label="Submit"'],
  ['GitHubCopilotAdapter', 'github.com', 'data-testid="chat-composer-input"', 'data-testid="chat-composer-submit"'],
  ['GrokAdapter', 'grok.com', 'placeholder="Ask anything"', 'aria-label="Submit"'],
  ['KimiAdapter', 'kimi.com', 'placeholder="Ask"', 'class="send-button"'],
  ['MistralAdapter', 'chat.mistral.ai', 'name="message.text"', 'aria-label="Send"'],
  ['OpenRouterAdapter', 'openrouter.ai', 'data-testid="composer-input"', 'aria-label="Send message"'],
  ['QwenAdapter', 'chat.qwen.ai', 'id="chat-input"', 'class="omni-button-content-btn"'],
  ['T3ChatAdapter', 't3.chat', 'id="chat-input"', 'aria-label="Send"'],
  ['ClaudeAdapter', 'claude.ai', 'contenteditable="true" data-testid="chat-input"', 'aria-label="Send message"'],
  ['PerplexityAdapter', 'www.perplexity.ai', 'contenteditable="true" id="ask-input"', 'aria-label="Submit"'],
];

async function fixture(t, [name, host, input, button] = hosts[0]) {
  const page = await browser.newPage();
  page.on('pageerror', error => console.error(error.message));
  t.after(() => page.close());
  page.setDefaultTimeout(6000);
  const tag = input.includes('contenteditable') ? 'div' : 'textarea';
  await page.route('**/*', route =>
    route.fulfill({
      contentType: 'text/html',
      body: `<main></main><form><div><input type="file" multiple><${tag} ${input}></${tag}><button type="button" disabled ${button}>Send</button></div></form>`,
    }),
  );
  await page.goto('https://' + host + '/chat/test');
  await page.addScriptTag({ content: script });
  await page.evaluate(async name => {
    window.prefs = { autoInsert: true, autoExecute: true, autoSubmit: true };
    window.adapter = new automation[name]();
    adapter.context = { logger: console, eventBus: { emit() {} } };
    window.send = document.querySelector('button');
    window.editor = document.querySelector('textarea, [contenteditable]');
    editor.onpaste = event => {
      event.preventDefault();
      editor.textContent += event.clipboardData.getData('text/plain');
    };
    window.draft = () => editor.value ?? editor.textContent;
    window.replies = [];
    window.files = [];
    window.upload = document.querySelector('input[type=file]');
    document.addEventListener('drop', event => {
      event.preventDefault();
      upload.files = event.dataTransfer.files;
      upload.dispatchEvent(new Event('change'));
    });
    upload.onchange = async () => {
      const file = upload.files[0];
      const preview = document.createElement('div');
      preview.className = 'file-preview';
      preview.textContent = file.name;
      preview.setAttribute('aria-busy', 'true');
      upload.after(preview);
      files.push({ name: file.name, text: await file.text() });
      setTimeout(() => preview.removeAttribute('aria-busy'), 50);
    };
    send.onclick = () => {
      replies.push(files.length ? files.map(file => file.text).join('\n') : draft());
      const receipt = document.createElement('article');
      receipt.dataset.messageAuthorRole = 'user';
      receipt.textContent = draft();
      document.querySelector('main').append(receipt);
      document.querySelector('form').reset();
      if (editor.isContentEditable) editor.textContent = '';
    };
    let nextId = 0;
    window.complete = result => automation.automationService.triggerTestAutomation({ result, callId: String(++nextId) });
    automation.armAutomationSession();
    await automation.automationService.initialize();
  }, name);
  return page;
}

test('adapter readiness', { concurrency: 4 }, async suite =>
  Promise.all(
    hosts.map(host =>
      suite.test(host[0] + ' waits for streaming and a usable send control', async t => {
        const page = await fixture(t, host);
        await page.evaluate(async () => {
          send.classList.add('stop-button');
          send.disabled = false;
          await Promise.all([complete('result one'), complete('result two')]);
        });
        await page.waitForTimeout(1200);
        assert.deepEqual(await page.evaluate(() => replies), []);
        await page.evaluate(() => {
          send.classList.remove('stop-button');
          send.disabled = true;
        });
        await page.waitForFunction(() => files.length === 2);
        assert.equal(await page.evaluate(() => draft()), '');
        assert.equal(await page.evaluate(() => new Set(files.map(f => f.name)).size), 2);
        assert.ok(await page.evaluate(() => files.every(f => f.name.endsWith('.txt'))));
        await page.waitForTimeout(500);
        assert.deepEqual(await page.evaluate(() => replies), []);
        await page.evaluate(() => {
          send.disabled = false;
        });
        await page.waitForFunction(() => replies.length);
        await page.waitForTimeout(300);
        assert.equal(await page.evaluate(() => replies.length), 1);
        assert.equal(await page.evaluate(() => replies[0]), [wrapped('result one'), wrapped('result two')].join('\n'));
      }),
    ),
  ),
);

test('reconnect before execution, then include a second delayed card and its error', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    send.disabled = false;
    window.runs = 0;
    window.ready = false;
    window.mcpClient = {
      isReady: () => ready,
      callTool: async () => {
        if (++window.runs === 2) throw Error('second failed');
        return 'first result';
      },
    };
    window.render = id => {
      const pre = document.createElement('pre');
      document.querySelector('main').appendChild(pre);
      pre.textContent = [
        { type: 'function_call_start', name: 'fixture_tool', call_id: id },
        { type: 'parameter', key: 'arg', value: id },
        { type: 'function_call_end', call_id: id },
      ]
        .map(obj => JSON.stringify(obj))
        .join('\n');
      automation.renderFunctionCall(pre, { current: false });
    };
    render(1);
  });
  await page.waitForTimeout(800);
  assert.equal(await page.evaluate(() => runs), 0);
  await page.evaluate(() => {
    window.ready = true;
  });
  await page.waitForFunction(() => runs === 1);
  await page.evaluate(() => {
    window.__mcpAutomationState.autoExecuteDelay = 1;
    render(2);
  });
  await page.waitForFunction(() => replies.length);
  assert.equal(await page.evaluate(() => runs), 2);
  assert.equal(await page.evaluate(() => replies.length), 1);
  assert.match(await page.evaluate(() => replies[0]), /first result[\s\S]*second failed/);
});

test('an upload rejection never falls back to pasting the result', async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    send.disabled = false;
    upload.remove();
    automation.automationBatch().validTurn = () => true;
    adapter.attachFile = async () => false;
    await complete('keep this');
  });
  await page.waitForTimeout(1500);
  assert.deepEqual(await page.evaluate(() => [replies, draft(), files]), [[], '', []]);
  assert.equal(await page.locator('#mcp-input-chips-host .chip').count(), 0);
});

test('removing an attachment prevents auto-submit', async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    send.disabled = false;
    await complete('removed');
    document.querySelector('.file-preview').remove();
  });
  await page.waitForTimeout(1400);
  assert.deepEqual(await page.evaluate(() => [replies, draft()]), [[], '']);
});

test('auto attach works with auto submit disabled and preserves a draft', async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    prefs.autoSubmit = false;
    send.disabled = false;
    editor.value = 'my draft';
    await complete('short result');
    prefs.autoInsert = false;
    await complete('disabled');
  });
  await page.waitForTimeout(1200);
  assert.deepEqual(await page.evaluate(() => [replies, draft(), files.map(f => f.text)]), [
    [],
    'my draft',
    [wrapped('short result')],
  ]);
});

test('user edits during the submit delay cancel automation', async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    prefs.autoSubmitDelay = 0.5;
    send.disabled = false;
    await complete('keep this');
  });
  await page.waitForFunction(() => files.length === 1);
  await page.locator('textarea').press('End');
  await page.keyboard.insertText('edit');
  await page.evaluate(() => complete('late result'));
  await page.waitForTimeout(2100);
  assert.deepEqual(await page.evaluate(() => replies), []);
});

test('a chat switch cancels the old submission', async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    await complete('old result');
    history.pushState({}, '', '/chat/another');
    document.querySelector('.file-preview').remove();
    files.length = 0;
    document.querySelector('form').reset();
    window.dispatchEvent(new PopStateEvent('popstate'));
    automation.armAutomationSession();
    send.disabled = false;
    await complete('new result');
  });
  await page.waitForFunction(() => replies.length);
  assert.deepEqual(await page.evaluate(() => replies), [wrapped('new result')]);
});

test('AI Studio clicks only once when a disabled button is replaced', async t => {
  const page = await fixture(
    t,
    hosts.find(([name]) => name === 'AIStudioAdapter'),
  );
  await page.evaluate(() => {
    editor.value = 'ready';
    window.submitted = adapter.submitForm();
    setTimeout(() => {
      const replacement = send.cloneNode(true);
      replacement.disabled = false;
      replacement.onclick = send.onclick;
      send.replaceWith(replacement);
    }, 100);
  });
  assert.ok(await page.evaluate(() => submitted));
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => replies), ['ready']);
});

test('a visible file with a failed upload status is never submitted', async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    send.disabled = false;
    await complete('failed');
    document.querySelector('.file-preview').dataset.uploadStatus = 'failed';
  });
  await page.waitForTimeout(1400);
  assert.deepEqual(await page.evaluate(() => [replies, draft()]), [[], '']);
});

test('a host without an inline file input receives the wrapped file via its adapter', async t => {
  const page = await fixture(t);
  await page.evaluate(async () => {
    upload.remove();
    send.disabled = false;
    adapter.attachFile = async file => {
      const preview = document.createElement('div');
      preview.className = 'file-preview';
      preview.title = file.name;
      preview.textContent = 'attachment';
      editor.after(preview);
      files.push({ name: file.name, text: await file.text() });
      return true;
    };
    await complete('via adapter');
  });
  await page.waitForFunction(() => replies.length);
  assert.deepEqual(await page.evaluate(() => [replies, draft()]), [[wrapped('via adapter')], '']);
});
