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
          body: '<main><div data-message-author-role="assistant"></div></main><form><textarea id="prompt-textarea"></textarea></form>',
        })
      : route.abort(),
  );
  await page.goto(url);
  await page.evaluate(() => {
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
} finally {
  await browser.close();
}
