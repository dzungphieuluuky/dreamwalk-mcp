import { expect } from '@playwright/test';
import { attachmentPrompt, call, test, turnAndRun } from './fixture';

test.use({ automation: { autoInsert: true, autoSubmit: false, resultDelivery: 'attachment' } });

test('packaged extension stages a result under strict CSP without submitting the draft', async ({ lab }) => {
  const { page } = lab;
  await lab.connect();
  const url = 'https://chatgpt.com/c/local-wasm-test';
  await page.route(url, route =>
    route.fulfill({
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" },
      body: '<main></main><form><textarea id="prompt-textarea">Existing draft</textarea><input type="file" multiple><button data-testid="send-button">Send</button></form>',
    }),
  );
  await page.goto(url);
  await page.locator('form').evaluate(form => {
    const submitted = (event: Event) => {
      event.preventDefault();
      form.dataset.submitted = 'true';
    };
    form.addEventListener('submit', submitted);
    form.querySelector('[data-testid="send-button"]')!.addEventListener('click', submitted);
  });
  const marker = 'inert completion 🦀 }{';
  await turnAndRun(page, call('echo', 1, marker));
  await page.locator('.chip').filter({ hasText: 'Tool result' }).click();
  const receipt = await page.locator('.preview-body').innerText();
  expect(receipt).toContain('dw-result-001-dreamwalk-run.txt');
  attachmentPrompt(receipt);
  const file = page.locator('input[type=file]');
  expect(await file.evaluate((input: HTMLInputElement) => input.files?.[0]?.text())).toContain(marker);
  await page.waitForTimeout(2500);
  expect(lab.calls().map(c => c.args.message)).toEqual([marker]);
  await expect(page.locator('#prompt-textarea')).toHaveValue('Existing draft');
  await expect(page.locator('form')).not.toHaveAttribute('data-submitted', 'true');
});
