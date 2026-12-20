// Load the production extension in a fresh Chromium profile on a local fixture.
// This verifies the real content-script execution world, not page injection.
import { chromium } from '@playwright/test';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const dist = resolve('dist');
const browser = await chromium.launchPersistentContext('', {
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
  headless: true,
  args: ['--disable-extensions-except=' + dist, '--load-extension=' + dist],
});
try {
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
  await worker.evaluate(() => chrome.storage.local.set({
    'mcp-super-assistant-ui-store': JSON.stringify({
      state: { preferences: { autoInsert: true, autoInsertDelay: 0, autoSubmit: false, autoSubmitDelay: 0, autoExecute: false } },
      version: 0,
    }),
  }));
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text().slice(0, 300));
  });
  const url = 'https://chatgpt.com/c/local-wasm-test';
  await browser.route('**/*', route =>
    route.request().url() === url
      ? route.fulfill({
          contentType: 'text/html',
          headers: { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" },
          body: '<main><div data-message-author-role="assistant"></div></main><form><textarea id="prompt-textarea">Existing draft</textarea><input type="file" multiple><button data-testid="send-button">Send</button></form>',
        })
      : route.abort(),
  );
  await page.goto(url);
  await page.evaluate(() => {
    const form = document.querySelector('form');
    form.dataset.submits = '0';
    form.querySelector('[data-testid="send-button"]').addEventListener('click', () => form.dataset.submits++);
    form.addEventListener('submit', event => {
      event.preventDefault();
      form.dataset.submits++;
    });
    const pre = document.createElement('pre');
    pre.textContent = [
      { type: 'function_call_start', name: 'local_fixture', call_id: 1 },
      { type: 'parameter', key: 'data', value: '🦀 }{' },
      { type: 'function_call_end', call_id: 1 },
    ]
      .map(row => JSON.stringify(row))
      .join('\n');
    document.querySelector('main div').append(pre);
  });
  await page
    .waitForFunction(() => document.querySelector('.function-block .execute-button'), null, { timeout: 10000 })
    .catch(error => {
      throw Error(error.message + ' ' + JSON.stringify(errors.slice(0, 6)));
    });
  assert.equal(
    await page.evaluate(() => document.querySelector('.function-block .function-name-text').textContent),
    'local_fixture',
  );
  console.log('Bundled extension rendered a Rust-parsed tool card under strict page CSP.');
  await page.evaluate(() => {
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: { callId: '1', fileName: 'mcp-1.txt', result: 'inert completion' },
    }));
  });
  await page.waitForFunction(() => document.querySelector('input[type=file]').files.length === 1, null, { timeout: 5000 });
  const file = page.locator('input[type=file]');
  assert.match(await file.evaluate(input => input.files[0]?.text() ?? ''), /inert completion/);
  await page.locator('.chip').filter({ hasText: 'Tool result' }).click({ timeout: 5000 });
  assert.match(await page.locator('.preview-body').innerText(), /File attached successfully: mcp-1\.txt/);
  // Cover the initial submit timer and the edit grace period.
  await page.waitForTimeout(2500);
  assert.equal(await page.locator('#prompt-textarea').inputValue(), 'Existing draft');
  assert.equal(await page.locator('form').getAttribute('data-submits'), '0');
  console.log('Packaged delivery staged the result and receipt, preserved the draft and did not submit.');
} finally {
  await browser.close();
}
