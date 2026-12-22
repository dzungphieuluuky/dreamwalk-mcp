import { expect, type Page } from '@playwright/test';
import { call, openTrace, test, turn, turnAndRun } from './fixture';

type CapabilityStatus = 'healthy' | 'degraded_fallback' | 'broken' | 'unsupported';
type HealthCapability = 'composer' | 'attachment' | 'submit';

type CapabilityReport = {
  capability: HealthCapability;
  status: CapabilityStatus;
  reason: string;
  matchedTier?: 'primary' | 'fallback' | 'legacy';
  presentButUnavailable?: boolean;
  message: string;
  recovery: string;
};

type AdapterHealthReport = {
  version: 1;
  adapterName: string;
  checkedAt: number;
  restriction: 'none' | 'logged_out' | 'captcha' | 'readonly' | 'unsupported_mode';
  overall: 'healthy' | 'degraded' | 'broken' | 'restricted';
  capabilities: Record<HealthCapability, CapabilityReport>;
  effectiveAutomation: {
    allowAutoInsert: boolean;
    allowAutoAttach: boolean;
    allowAutoSubmit: boolean;
    allowManualRun: boolean;
  };
  summary: string;
  recovery: string;
} | null;

async function getContentContext(page: Page) {
  const session = await page.context().newCDPSession(page);
  let contextId = 0;
  session.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.origin.startsWith('chrome-extension://')) contextId = context.id;
  });
  await session.send('Runtime.enable');
  await expect.poll(() => contextId, { timeout: 5000 }).toBeGreaterThan(0);

  const evalInContent = async <T>(expression: string): Promise<T> => {
    const res = await session.send('Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result.value as T;
  };

  return {
    session,
    readHealth: () => evalInContent<AdapterHealthReport>('window.__mcpAdapterHealth ?? null'),
  };
}

const popoverTrigger = (page: Page) => page.getByRole('button', { name: /MCP Settings -/ });
const warningBox = (page: Page) => page.locator('.mcp-popover .dw-warning[role="note"]');
const recheckButton = (page: Page) => page.getByRole('button', { name: 'Re-check page controls' });
const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));
const submissions = (page: Page) => page.evaluate(() => window.submissions);

async function openPopoverAndRecheck(page: Page) {
  if (!(await page.locator('.mcp-popover').isVisible())) {
    await popoverTrigger(page).click();
  }
  await expect(recheckButton(page)).toBeVisible();
  await recheckButton(page).click();
}

test.describe('Phase 4 adapter health and recovery', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  test('1. healthy baseline shows no warning and fallback selectors recover with Trace event', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    const panel = await openTrace(lab);
    const { readHealth } = await getContentContext(page);

    // Healthy baseline
    await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');
    await popoverTrigger(page).click();
    await expect(page.locator('.mcp-popover')).toBeVisible();
    await expect(warningBox(page)).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Mutate primary composer & send button to fallback tier selectors
    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('#prompt-textarea')!;
      ta.id = 'mobile-composer-prompt';
      const send = document.querySelector<HTMLButtonElement>('[data-testid="send-button"]')!;
      send.removeAttribute('data-testid');
      send.setAttribute('aria-label', 'Send prompt');
    });

    await turnAndRun(page, call('echo', 1, 'fallback-recovery'));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    expect(lab.calls()).toHaveLength(1);
    expect(await uploads(page)).toEqual([expect.stringContaining('fallback-recovery')]);

    const degraded = await readHealth();
    expect(degraded?.overall).toBe('degraded');
    expect(degraded?.capabilities.composer.status).toBe('degraded_fallback');
    expect(degraded?.capabilities.composer.matchedTier).toBe('fallback');
    expect(degraded?.capabilities.submit.status).toBe('degraded_fallback');
    expect(degraded?.capabilities.submit.matchedTier).toBe('fallback');
    expect(degraded?.effectiveAutomation).toEqual({
      allowAutoInsert: true,
      allowAutoAttach: true,
      allowAutoSubmit: true,
      allowManualRun: true,
    });

    await expect(panel.getByText(/Fallback selector used/)).toBeVisible();
  });

  test('2. broken submit button disables ONLY Auto Submit and recovers via Re-check page controls', async ({
    lab,
  }, info) => {
    await lab.connect();
    const { page } = lab;
    const panel = await openTrace(lab);
    const { readHealth } = await getContentContext(page);

    await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');

    // Remove Send button while keeping composer & attachment controls intact
    await page.evaluate(() => {
      const send = document.querySelector<HTMLButtonElement>('[data-testid="send-button"]')!;
      (window as any).__removedSend = send;
      send.remove();
    });

    await turnAndRun(page, call('echo', 1, 'broken-submit-turn'));
    await expect.poll(() => lab.calls().length, { timeout: 12000 }).toBe(1);
    await expect.poll(() => uploads(page), { timeout: 12000 }).toHaveLength(1);
    await page.waitForTimeout(1500);
    expect(await submissions(page)).toEqual([]);

    const brokenHealth = await readHealth();
    expect(brokenHealth?.overall).toBe('degraded');
    expect(brokenHealth?.capabilities.composer.status).toBe('healthy');
    expect(brokenHealth?.capabilities.attachment.status).toBe('healthy');
    expect(brokenHealth?.capabilities.submit.status).toBe('broken');
    expect(brokenHealth?.effectiveAutomation).toEqual({
      allowAutoInsert: true,
      allowAutoAttach: true,
      allowAutoSubmit: false,
      allowManualRun: true,
    });

    await expect(panel.getByText(/Page control not found/)).toBeVisible();

    await popoverTrigger(page).click();
    await expect(warningBox(page)).toBeVisible();
    await expect(warningBox(page)).toHaveAttribute('data-adapter-health', 'degraded');
    await expect(recheckButton(page)).toBeVisible();
    await page.screenshot({ path: info.outputPath('broken-submit-popover.png') });

    // Restore Send button and recover via Re-check page controls
    await page.evaluate(() => {
      const form = document.querySelector('form')!;
      form.append((window as any).__removedSend);
    });
    await recheckButton(page).click();

    await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');
    await expect(warningBox(page)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('recovered-popover.png') });
    await page.keyboard.press('Escape');

    // Clear stale draft from prior unsubmitted turn and confirm next turn auto-submits
    await page.getByPlaceholder('Message').fill('');
    await turn(page, call('echo', 2, 'recovered-submit-turn'));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    expect(lab.calls()).toHaveLength(2);
  });

  test('3. broken attachment controls disable ONLY attachment and fall back to text insertion', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    const panel = await openTrace(lab);
    const { readHealth } = await getContentContext(page);

    // Remove all ChatGPT attachment selectors
    await page.evaluate(() => {
      document
        .querySelectorAll(
          'input[type="file"], [data-testid="composer-plus-btn"], button[aria-label^="Add files"], [data-composer-body], .composer-parent',
        )
        .forEach(el => el.remove());
    });

    await turnAndRun(page, call('echo', 1, 'text-fallback-result'));
    await expect.poll(() => lab.calls().length, { timeout: 12000 }).toBe(1);
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    expect(await uploads(page)).toEqual([]);
    expect((await submissions(page))[0]).toContain('text-fallback-result');

    const health = await readHealth();
    expect(health?.overall).toBe('degraded');
    expect(health?.capabilities.composer.status).toBe('healthy');
    expect(health?.capabilities.attachment.status).toBe('broken');
    expect(health?.effectiveAutomation.allowAutoAttach).toBe(false);
    expect(health?.effectiveAutomation.allowAutoInsert).toBe(true);
    await expect(panel.getByText(/Page control not found/)).toBeVisible();
  });

  test.describe('broken composer with manual Run', () => {
    test.use({ automation: { autoExecute: false, autoInsert: true, autoSubmit: true } });

    test('4. broken composer disables Auto Insert + Auto Submit while manual Run continues', async ({ lab }) => {
      await lab.connect();
      const { page } = lab;
      const { readHealth } = await getContentContext(page);

      await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');
      await page.evaluate(() => {
        document.querySelector('#prompt-textarea')?.remove();
      });

      await popoverTrigger(page).click();
      await page.waitForTimeout(100);
      // Probe via re-check button if warning is already shown, or trigger a turn below
      if (await recheckButton(page).isVisible()) {
        await recheckButton(page).click();
      }
      await page.keyboard.press('Escape');

      const cards = await turn(page, call('echo', 1, 'manual-run-ok'));
      await cards.first().getByRole('button', { name: 'Run', exact: true }).click();
      await expect(cards.first().getByRole('status')).toContainText('sample.echo finished');
      expect(lab.calls()).toHaveLength(1);
      expect(await submissions(page)).toEqual([]);

      await expect.poll(async () => (await readHealth())?.capabilities.composer.status).toBe('broken');
      const health = await readHealth();
      expect(health?.overall).toBe('broken');
      expect(health?.effectiveAutomation).toEqual({
        allowAutoInsert: false,
        allowAutoAttach: false,
        allowAutoSubmit: false,
        allowManualRun: true,
      });
    });
  });

  test('5. host restriction detection (CAPTCHA and auth wall) pauses delivery and recovers', async ({ lab }, info) => {
    await lab.connect();
    const { page } = lab;
    const panel = await openTrace(lab);
    const { readHealth } = await getContentContext(page);

    await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');

    // A. CAPTCHA iframe restriction
    await page.evaluate(() => {
      const iframe = document.createElement('iframe');
      iframe.id = 'test-recaptcha';
      iframe.src = 'https://www.google.com/recaptcha/api2/anchor';
      iframe.width = '300';
      iframe.height = '78';
      document.body.append(iframe);
    });

    await turnAndRun(page, call('echo', 1, 'blocked-by-captcha'));
    await page.waitForTimeout(1500);
    expect(await submissions(page)).toEqual([]);

    const captchaHealth = await readHealth();
    expect(captchaHealth?.overall).toBe('restricted');
    expect(captchaHealth?.restriction).toBe('captcha');
    expect(captchaHealth?.effectiveAutomation).toEqual({
      allowAutoInsert: false,
      allowAutoAttach: false,
      allowAutoSubmit: false,
      allowManualRun: true,
    });
    await expect(panel.getByText(/Website restricted automation/)).toBeVisible();

    await popoverTrigger(page).click();
    await expect(warningBox(page)).toBeVisible();
    await expect(warningBox(page)).toHaveAttribute('data-adapter-health', 'restricted');
    await page.screenshot({ path: info.outputPath('restricted-popover.png') });

    // Remove CAPTCHA and recover
    await page.evaluate(() => document.getElementById('test-recaptcha')?.remove());
    await recheckButton(page).click();
    await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');
    expect((await readHealth())?.restriction).toBe('none');
    await expect(warningBox(page)).toHaveCount(0);

    // B. Auth wall restriction
    await page.evaluate(() => {
      const gate = document.createElement('div');
      gate.id = 'test-auth-gate';
      gate.setAttribute('data-auth-required', 'true');
      gate.textContent = 'Sign in required';
      document.body.append(gate);
    });

    await turn(page, call('echo', 2, 'blocked-by-auth'));
    await page.waitForTimeout(1500);
    expect(await submissions(page)).toEqual([]);

    const authHealth = await readHealth();
    expect(authHealth?.overall).toBe('restricted');
    expect(authHealth?.restriction).toBe('logged_out');

    // Clear auth wall and recover via Re-check page controls
    await page.evaluate(() => document.getElementById('test-auth-gate')?.remove());
    await openPopoverAndRecheck(page);
    await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');
    expect((await readHealth())?.restriction).toBe('none');
  });

  test('6. Gemini and Google AI Mode degrade surgically without breaking ordinary Google Search isolation', async ({
    lab,
  }) => {
    const { page } = lab;
    const { readHealth } = await getContentContext(page);

    // A. Gemini fallback & broken submit recovery
    await page.route('https://gemini.google.com/**', route => route.fulfill({ path: 'tests/brave/chat.html' }));
    await page.goto('https://gemini.google.com/app/health-test');
    await page.evaluate(() => {
      const form = document.querySelector('form')!;
      form.innerHTML = `
        <div contenteditable="true" role="textbox" class="ql-editor textarea new-input-ui"><p><br></p></div>
        <div class="leading-actions-wrapper">
          <button type="button" aria-label="Add files">Add files</button>
        </div>
        <input type="file" multiple hidden>
        <button data-test-id="send-button" aria-label="Send message">Send</button>
      `;
    });
    await expect(popoverTrigger(page)).toBeVisible();
    await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');

    // Mutate Gemini primary selectors to fallbacks
    await page.evaluate(() => {
      const editor = document.querySelector<HTMLElement>('.ql-editor')!;
      editor.classList.remove('new-input-ui');
      const send = document.querySelector<HTMLButtonElement>('[data-test-id="send-button"]')!;
      send.removeAttribute('data-test-id');
    });
    await popoverTrigger(page).click();
    await expect(warningBox(page)).toBeVisible();
    await recheckButton(page).click();
    await expect.poll(async () => (await readHealth())?.overall).toBe('degraded');
    expect((await readHealth())?.capabilities.composer.status).toBe('degraded_fallback');
    expect((await readHealth())?.capabilities.submit.status).toBe('degraded_fallback');

    // Remove Gemini send button -> surgical submit breakage
    await page.evaluate(() => {
      const send = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
      (window as any).__geminiSend = send;
      send.remove();
    });
    await recheckButton(page).click();
    await expect.poll(async () => (await readHealth())?.capabilities.submit.status).toBe('broken');
    expect((await readHealth())?.effectiveAutomation.allowAutoSubmit).toBe(false);
    expect((await readHealth())?.effectiveAutomation.allowAutoInsert).toBe(true);

    // B. Google AI Mode fallback & broken submit + ordinary Google Search isolation
    await page.route('https://www.google.com/**', route => route.fulfill({ path: 'tests/brave/google-ai-mode.html' }));
    await page.goto('https://www.google.com/search?q=fixture');
    await expect(popoverTrigger(page)).toBeVisible();
    await expect.poll(async () => (await readHealth())?.overall).toBe('healthy');

    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('textarea.ITIRGe')!;
      ta.classList.remove('ITIRGe');
      const send = document.querySelector<HTMLButtonElement>('button[data-xid="input-plate-send-button"]')!;
      (window as any).__aimSend = send;
      send.removeAttribute('data-xid');
    });
    await openPopoverAndRecheck(page);
    await expect.poll(async () => (await readHealth())?.overall).toBe('degraded');
    expect((await readHealth())?.capabilities.composer.status).toBe('degraded_fallback');
    expect((await readHealth())?.capabilities.submit.status).toBe('degraded_fallback');

    await page.evaluate(() => (window as any).__aimSend.remove());
    await recheckButton(page).click();
    await expect.poll(async () => (await readHealth())?.capabilities.submit.status).toBe('broken');
    expect((await readHealth())?.effectiveAutomation.allowAutoSubmit).toBe(false);
    expect((await readHealth())?.effectiveAutomation.allowAutoInsert).toBe(true);

    // Ordinary Google Search stays completely isolated
    await page.goto('https://www.google.com/search?q=ordinary');
    await page.waitForTimeout(800);
    await expect(popoverTrigger(page)).toHaveCount(0);
    await expect(page.locator('#mcp-sidebar-shadow-host, .function-block')).toHaveCount(0);
  });

  test('7. privacy boundary keeps SECRET_PHASE4_SENTINEL out of health report, storage, Trace UI, popover, and copied diagnostics', async ({
    lab,
  }) => {
    const secret = 'SECRET_PHASE4_SENTINEL';
    const panel = await openTrace(lab);
    await lab.connect();
    const { page } = lab;
    const { readHealth } = await getContentContext(page);

    // Load fixture with sentinel in URL query string
    await page.route('https://chatgpt.com/c/dreamwalk-local*', route =>
      route.fulfill({ path: 'tests/brave/chat.html' }),
    );
    await page.goto(`https://chatgpt.com/c/dreamwalk-local?q=${secret}&token=${secret}`);
    await expect(popoverTrigger(page)).toBeVisible();

    // Inject sentinel into page HTML, composer text, and break send so warning + Trace fire
    await page.evaluate(token => {
      const marker = document.createElement('div');
      marker.dataset.secret = token;
      marker.textContent = token;
      document.body.append(marker);
      document.querySelector('[data-testid="send-button"]')?.remove();
    }, secret);
    await page.getByPlaceholder('Message').fill(secret);

    await turnAndRun(page, call('echo', 1, secret));
    await expect.poll(() => lab.calls().length, { timeout: 12000 }).toBe(1);
    await expect(panel.getByText(/Page control not found/)).toBeVisible();

    // 1. window.__mcpAdapterHealth
    const healthJson = JSON.stringify(await readHealth());
    expect(healthJson).not.toContain(secret);
    expect(healthJson).not.toContain('sample.echo');

    // 2. chrome.storage.session automationTrace
    const stored = JSON.stringify(await lab.worker.evaluate(() => chrome.storage.session.get('automationTrace')));
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain('sample.echo');

    // 3. Trace UI
    await expect(panel.locator('body')).not.toContainText(secret);

    // 4. Popover warning text
    await popoverTrigger(page).click();
    await expect(warningBox(page)).toBeVisible();
    await expect(warningBox(page)).not.toContainText(secret);

    // 5. Copied diagnostics
    await panel.bringToFront();
    await panel.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            window.name = text;
          },
        },
      }),
    );
    await panel.getByRole('button', { name: 'Copy diagnostics' }).click();
    await expect(panel.getByText('Diagnostics copied.')).toBeVisible();
    const copied = await panel.evaluate(() => window.name);
    expect(copied).not.toContain(secret);
    expect(copied).not.toContain('sample.echo');
  });
});
