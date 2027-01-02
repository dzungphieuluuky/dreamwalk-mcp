import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { attachmentPrompt, call, isFirefox, test, turnAndRun } from './fixture';

type AdapterHealthReport = {
  overall: 'healthy' | 'degraded' | 'broken' | 'restricted';
  adapterName: string;
} | null;

async function readAdapterHealth(page: Page): Promise<AdapterHealthReport> {
  const session = await page.context().newCDPSession(page);
  let contextId = 0;
  session.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.origin.startsWith('chrome-extension://')) contextId = context.id;
  });
  try {
    await session.send('Runtime.enable');
    await expect.poll(() => contextId, { timeout: 5000 }).toBeGreaterThan(0);
    const res = await session.send('Runtime.evaluate', {
      contextId,
      expression: 'window.__mcpAdapterHealth ?? null',
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return (res.result.value as AdapterHealthReport) ?? null;
  } finally {
    await session.detach().catch(() => {});
  }
}

interface HostFixture {
  slug: string;
  url: string;
  expectedAdapter: string;
  formHtml?: string;
}

const CHAT_HTML = readFileSync(resolve('tests/brave/chat.html'), 'utf8');

function buildHostHtml(fixture: HostFixture): string {
  if (!fixture.formHtml) return CHAT_HTML;
  return CHAT_HTML.replace(/<form>[\s\S]*?<\/script>/, fixture.formHtml);
}

const HOST_FIXTURES: HostFixture[] = [
  {
    slug: 'chatgpt',
    url: 'https://chatgpt.com/c/dreamwalk-local',
    expectedAdapter: 'ChatGPTAdapter',
  },
  {
    slug: 'aistudio',
    url: 'https://aistudio.google.com/prompts/new_chat',
    expectedAdapter: 'AIStudioAdapter',
    formHtml: `<form>
  <div class="prompt-box-container">
    <textarea class="textarea" aria-label="Enter a prompt" placeholder="Start typing a prompt"></textarea>
    <div class="buttons-row">
      <div class="button-wrapper">
        <ms-add-media-button><button type="button" aria-label="Insert assets">+</button></ms-add-media-button>
        <ms-run-button><button type="button" aria-label="Run">Run</button></ms-run-button>
      </div>
    </div>
  </div>
  <input type="file" multiple hidden />
</form>
<script>
  window.uploads = [];
  window.submissions = [];
  const textarea = document.querySelector('textarea.textarea');
  const upload = document.querySelector('input[type="file"]');
  const runBtn = document.querySelector('ms-run-button button');
  textarea.ondrop = event => {
    event.preventDefault();
    if (event.dataTransfer && event.dataTransfer.files) {
      const form = textarea.closest('form');
      for (const file of event.dataTransfer.files) {
        window.uploads.push(file);
        const chip = document.createElement('ms-file-chunk');
        chip.style.display = 'inline-block';
        chip.textContent = file.name;
        form?.append(chip);
      }
    }
  };
  upload.onchange = () => {
    if (upload.files) window.uploads.push(...upload.files);
  };
  runBtn.onclick = () => {
    window.submissions.push(textarea.value);
    textarea.value = '';
    textarea.closest('form')?.querySelectorAll('ms-file-chunk').forEach(el => el.remove());
  };
</script>`,
  },
  {
    slug: 'claude',
    url: 'https://claude.ai/chat/dreamwalk-local',
    expectedAdapter: 'ClaudeAdapter',
    formHtml: `<fieldset>
  <div data-testid="chat-input" contenteditable="true" role="textbox" class="ProseMirror" aria-label="Write your prompt to Claude"></div>
  <div class="relative flex items-center w-full gap-2">
    <div class="relative shrink-0 flex items-center gap-1">
      <button type="button" aria-label="Add files, connectors, and more">+</button>
    </div>
    <input type="file" data-testid="file-upload" multiple hidden />
    <button type="button" aria-label="Send message">Send</button>
  </div>
</fieldset>
<script>
  window.uploads = [];
  window.submissions = [];
  const editor = document.querySelector('[data-testid="chat-input"]');
  const upload = document.querySelector('input[type="file"]');
  const sendBtn = document.querySelector('button[aria-label="Send message"]');
  upload.onchange = () => {
    if (upload.files) window.uploads.push(...upload.files);
  };
  sendBtn.onclick = () => {
    window.submissions.push(editor.textContent || '');
    editor.textContent = '';
  };
</script>`,
  },
  {
    slug: 'deepseek',
    url: 'https://chat.deepseek.com/a/chat/s/dreamwalk-local',
    expectedAdapter: 'DeepSeekAdapter',
    formHtml: `<div class="aaff8b8f chat-input-container">
  <textarea placeholder="Message DeepSeek"></textarea>
  <div class="ec4f5d61">
    <div class="ds-toggle-button" role="button">Search</div>
    <div class="bf38813a"><input type="file" multiple hidden /></div>
    <div role="button" class="ds-button ds-button--primary">Send</div>
  </div>
</div>
<script>
  window.uploads = [];
  window.submissions = [];
  const textarea = document.querySelector('textarea');
  const upload = document.querySelector('input[type="file"]');
  const sendBtn = document.querySelector('.ds-button--primary');
  upload.onchange = () => {
    if (upload.files) window.uploads.push(...upload.files);
  };
  sendBtn.onclick = () => {
    window.submissions.push(textarea.value);
    textarea.value = '';
  };
</script>`,
  },
];

test.describe('DeclarativeHostAdapter Brave smoke tests', () => {
  test.skip(isFirefox, 'Chromium CDP-only: Playwright Firefox does not expose Runtime.enable / Performance.getMetrics');
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  for (const host of HOST_FIXTURES) {
    test(`${host.slug}: mounts MCP button, reports healthy/degraded, runs sample.echo, delivers once with zero page errors`, async ({
      lab,
    }, info) => {
      await lab.connect();

      const page = host.slug === 'chatgpt' ? lab.page : await lab.page.context().newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', err => pageErrors.push(err.message));

      if (host.slug !== 'chatgpt') {
        const html = buildHostHtml(host);
        await page.route(host.url, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
        await page.goto(host.url);
      }

      // Verify MCP button mounts next to composer
      await expect(page.getByRole('button', { name: /MCP Settings -/ })).toBeVisible({ timeout: 10000 });

      // Verify adapter health via isolated world CDP read
      await expect
        .poll(
          async () => {
            const report = await readAdapterHealth(page);
            return report?.overall ?? null;
          },
          { timeout: 10000 },
        )
        .toMatch(/^(healthy|degraded)$/);

      const health = await readAdapterHealth(page);
      expect(health?.adapterName).toBe(host.expectedAdapter);

      // Run sample.echo and confirm single execution + attachment or text insertion + submission
      const marker = `declarative-${host.slug}`;
      if (host.slug === 'deepseek') {
        await page.locator('main').evaluate(
          (main, text) => {
            const stale = document.createElement('div');
            stale.className = 'function-block function-loading';
            const pre = document.createElement('pre');
            pre.textContent = text;
            main.append(stale, pre);
          },
          call('echo', 1, marker),
        );
        await page.locator('main .function-block').last().getByRole('button', { name: 'Run', exact: true }).click();
      } else {
        await turnAndRun(page, call('echo', 1, marker));
      }
      await expect.poll(() => lab.calls().length, { timeout: 12000 }).toBe(1);
      expect(lab.calls()[0].args.message).toBe(marker);

      await expect
        .poll(
          async () => {
            const subs = await page.evaluate(() => window.submissions.length);
            return subs;
          },
          { timeout: 12000 },
        )
        .toBe(1);

      const uploadedTexts = await page.evaluate(() => Promise.all(window.uploads.map(f => f.text())));
      const submissions = await page.evaluate(() => window.submissions);
      if (submissions[0].includes('dw-result-')) attachmentPrompt(submissions[0]);
      const delivered = uploadedTexts.some(t => t.includes(marker)) || submissions.some(s => s.includes(marker));
      expect(delivered).toBe(true);

      // Allow a brief settle window to detect duplicate submissions
      await page.waitForTimeout(800);
      expect(await page.evaluate(() => window.submissions.length)).toBe(1);
      expect(lab.calls()).toHaveLength(1);
      expect(pageErrors).toEqual([]);

      await page.screenshot({ path: info.outputPath(`${host.slug}-adapter.png`) });
    });
  }
});
