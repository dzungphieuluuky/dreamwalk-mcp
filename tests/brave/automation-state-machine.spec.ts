import { expect, type Page } from '@playwright/test';
import { call, openTrace, test, turn, turnAndRun } from './fixture';

type LifecycleSnapshot = {
  turnId: string;
  conversationKey: string;
  generation: number;
  deliveryStage: string;
  outcome?: string;
  reason?: string;
  calls: Array<{ callKey: string; stage: string; outcome?: string; reason?: string }>;
  history: Array<{ stage: string; outcome?: string; reason?: string; at: number; elapsedMs?: number }>;
  attachmentQueueLength: number;
  circuitBreakerBlocked: boolean;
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
    readSnapshot: () => evalInContent<LifecycleSnapshot>('window.__mcpAutomationSnapshot ?? null'),
    evalInContent,
  };
}

const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));
const submissions = (page: Page) => page.evaluate(() => window.submissions);

test.describe('Phase 3 automation state machine', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  for (const mode of ['cleared', 'removed', 'delayed'] as const) {
    test(`submission evidence when composer is ${mode}`, async ({ lab }, info) => {
      await lab.connect();
      const { page } = lab;
      const { readSnapshot } = await getContentContext(page);
      await page.evaluate(mode => {
        const form = document.querySelector('form')!;
        form.onsubmit = event => {
          event.preventDefault();
          window.submissions.push(form.querySelector('textarea')!.value);
          form.reset();
          if (mode === 'removed') form.remove();
          if (mode === 'delayed') {
            setTimeout(() => {
              const receipt = document.createElement('article');
              receipt.dataset.messageAuthorRole = 'user';
              document.querySelector('main')!.append(receipt);
            }, 400);
          }
        };
      }, mode);
      await turnAndRun(page, call('echo', 901, 'receipt-probe'));
      await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
      if (mode === 'delayed') {
        await expect.poll(async () => (await readSnapshot())?.outcome).toBe('completed');
        expect(await page.locator('[data-message-author-role="user"]').count()).toBe(1);
      } else if (mode === 'cleared') {
        await expect.poll(async () => (await readSnapshot())?.outcome).toBe('completed');
      } else {
        await expect.poll(async () => (await readSnapshot())?.outcome).toBe('failed');
        expect((await readSnapshot())?.deliveryStage).not.toBe('completed');
      }
      await page.screenshot({ path: info.outputPath(mode + '.png') });
      expect(await submissions(page)).toHaveLength(1);
      expect(lab.calls()).toHaveLength(1);
      expect(await uploads(page)).toHaveLength(1);
    });
  }

  test('1. full 10-stage lifecycle for single and multi-call turns', async ({ lab }, info) => {
    await lab.connect();
    const { page } = lab;
    const { readSnapshot } = await getContentContext(page);

    // Single-call turn
    await turnAndRun(page, call('echo', 1, 'single-lifecycle'));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    await expect.poll(async () => (await readSnapshot())?.deliveryStage).toBe('completed');

    const singleSnap = await readSnapshot();
    expect(singleSnap).not.toBeNull();
    expect(singleSnap!.calls).toHaveLength(1);
    expect(singleSnap!.calls[0].stage).toBe('processed');
    const singleStages = singleSnap!.history.map(h => h.stage);
    expect(singleStages).toContain('attaching');
    expect(singleStages).toContain('verified');
    expect(singleStages).toContain('submitting');
    expect(singleStages).toContain('submitted');
    expect(singleStages).toContain('completed');
    expect(singleStages.indexOf('attaching')).toBeLessThan(singleStages.indexOf('verified'));
    expect(singleStages.indexOf('verified')).toBeLessThan(singleStages.indexOf('submitting'));
    expect(singleStages.indexOf('submitting')).toBeLessThan(singleStages.indexOf('submitted'));
    expect(singleStages.indexOf('submitted')).toBeLessThan(singleStages.indexOf('completed'));

    // Multi-call turn
    await turn(page, [call('echo', 2, 'multi-one'), call('echo', 3, 'multi-two')].join('\n'));
    await expect.poll(() => submissions(page), { timeout: 14000 }).toHaveLength(2);
    await expect
      .poll(async () => {
        const snap = await readSnapshot();
        return snap && snap.calls.length === 2 ? snap.deliveryStage : null;
      })
      .toBe('completed');

    const multiSnap = await readSnapshot();
    expect(multiSnap!.calls.every(c => c.stage === 'processed')).toBe(true);
    expect(lab.calls().map(c => c.name)).toEqual(['echo', 'echo', 'echo']);
    expect(await uploads(page)).toHaveLength(3);
    const sent = await submissions(page);
    expect(sent).toHaveLength(2);
    expect(sent.map(text => text.match(/dw-result-[\w-]+\.txt/g)?.length)).toEqual([1, 2]);
    await page.screenshot({ path: info.outputPath('completed.png') });
  });

  test('2. simultaneous slow + echo calls serialize attachments with zero collisions and one submission', async ({
    lab,
  }) => {
    await lab.connect();
    const { page } = lab;
    const { readSnapshot } = await getContentContext(page);

    const armCard = await turnAndRun(page, call('echo', 999, 'arm-session'));
    await expect(armCard.getByRole('status')).toHaveText('sample.echo finished');
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    await page.evaluate(() => {
      window.uploads.length = 0;
      window.submissions.length = 0;
      document.querySelector('main > div')?.remove();
    });
    await turn(page, [call('slow', 1, 'slow-item'), call('echo', 2, 'fast-item')].join('\n'));
    await expect.poll(() => submissions(page), { timeout: 14000 }).toHaveLength(1);
    await expect.poll(async () => (await readSnapshot())?.deliveryStage).toBe('completed');
    await page.waitForTimeout(1500);

    expect(
      lab
        .calls()
        .filter(c => c.args.message !== 'arm-session')
        .map(c => c.name),
    ).toEqual(['slow', 'echo']);
    const uploadedTexts = await uploads(page);
    expect(uploadedTexts).toHaveLength(2);
    expect(uploadedTexts).toEqual([expect.stringContaining('slow-item'), expect.stringContaining('fast-item')]);
    const sent = await submissions(page);
    expect(sent).toHaveLength(1);
    expect(sent[0].match(/dw-result-[\w-]+\.txt/g)).toHaveLength(2);
    expect((await readSnapshot())?.attachmentQueueLength).toBe(0);
  });

  test('3. conversation switching mid-execution and mid-submit-delay cancels cleanly and recovers', async ({
    lab,
  }, info) => {
    await lab.connect();
    const { page } = lab;
    const panel = await openTrace(lab);
    const { readSnapshot } = await getContentContext(page);
    const draft = page.getByPlaceholder('Message');

    // Mid-execution switch
    await turnAndRun(page, call('slow', 1, 'mid-exec-nav'));
    await expect.poll(() => lab.calls().length).toBe(1);
    await page.evaluate(() => window.history.pushState({}, '', '/c/other-conversation'));
    await expect
      .poll(async () => {
        const snap = await readSnapshot();
        return snap ? `${snap.outcome}:${snap.reason}` : null;
      })
      .toBe('cancelled:navigation');

    await page.waitForTimeout(2500);
    expect(await submissions(page)).toEqual([]);
    await expect(draft).toHaveValue('');
    await expect(panel.getByText(/Navigation/)).toBeVisible();
    await page.screenshot({ path: info.outputPath('cancelled.png') });

    // Fresh call in new conversation succeeds
    await turnAndRun(page, call('echo', 2, 'after-nav-exec'));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    expect((await uploads(page)).some(t => t.includes('after-nav-exec'))).toBe(true);
    await expect.poll(async () => (await readSnapshot())?.deliveryStage).toBe('completed');

    // Mid-submit-delay switch
    await turn(page, call('echo', 3, 'mid-delay-nav'));
    await expect.poll(() => uploads(page)).toHaveLength(2);
    await expect(page.locator('.chip').filter({ hasText: 'Tool result' }).last()).toBeVisible();
    await page.evaluate(() => window.history.pushState({}, '', '/c/third-conversation'));
    await expect
      .poll(async () => {
        const snap = await readSnapshot();
        return snap ? `${snap.outcome}:${snap.reason}` : null;
      })
      .toBe('cancelled:navigation');

    await page.waitForTimeout(2500);
    expect(await submissions(page)).toHaveLength(1);

    // Fresh call in third conversation succeeds
    await draft.fill('');
    await turnAndRun(page, call('echo', 4, 'third-conv-ok'));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(2);
    expect((await uploads(page)).some(t => t.includes('third-conv-ok'))).toBe(true);
  });

  test('4. background tab with suspended rAF and hidden visibility executes and delivers once on return', async ({
    lab,
  }) => {
    await lab.connect();
    const { page } = lab;
    const { session, evalInContent, readSnapshot } = await getContentContext(page);

    const otherTab = await page.context().newPage();
    await otherTab.goto('about:blank');
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await otherTab.bringToFront();

    // Suspend animation frames and simulate hidden visibility in the content-script world
    await evalInContent(`
      window.__origRaf = window.requestAnimationFrame;
      window.requestAnimationFrame = () => 0;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    `);

    const unfocused = () => page.evaluate(() => !document.hasFocus());
    await expect.poll(unfocused).toBe(true);

    await turnAndRun(page, call('slow', 1, 'background-resilient'));
    await expect.poll(() => lab.calls().length, { timeout: 12000 }).toBe(1);
    await page.waitForTimeout(1800);

    const hiddenSnap = await readSnapshot();
    expect(hiddenSnap?.outcome).not.toBe('review_needed');
    expect(hiddenSnap?.outcome).not.toBe('failed');

    // Return visibility and focus
    await evalInContent(`
      if (window.__origRaf) window.requestAnimationFrame = window.__origRaf;
      delete document.hidden;
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    `);
    await page.bringToFront();

    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    await page.waitForTimeout(2000);
    expect(lab.calls()).toHaveLength(1);
    expect(await submissions(page)).toHaveLength(1);
    expect(await uploads(page)).toEqual([expect.stringContaining('background-resilient')]);
    expect((await readSnapshot())?.deliveryStage).toBe('completed');
    await otherTab.close();
  });

  test('5. disabled or unresponsive Send button transitions to failed, preserves draft, and recovers', async ({
    lab,
  }, info) => {
    await lab.connect();
    const { page } = lab;
    const { readSnapshot } = await getContentContext(page);
    const sendButton = page.locator('[data-testid="send-button"]');
    const draft = page.getByPlaceholder('Message');

    // Case A: disabled Send button -> submitForm fails -> failed
    await sendButton.evaluate(btn => {
      (btn as HTMLButtonElement).disabled = true;
    });
    await turnAndRun(page, call('echo', 1, 'disabled-send'));
    await expect.poll(() => uploads(page)).toHaveLength(1);
    await expect.poll(async () => (await readSnapshot())?.outcome, { timeout: 12000 }).toBe('failed');
    expect(await submissions(page)).toEqual([]);
    await expect(draft).not.toHaveValue('');
    await page.screenshot({ path: info.outputPath('review-needed.png') });

    // Recovery after re-enabling Send button and clearing stale draft
    await sendButton.evaluate(btn => {
      (btn as HTMLButtonElement).disabled = false;
    });
    await draft.fill('');
    await turn(page, call('echo', 2, 'recovered-from-disabled'));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    await expect.poll(async () => (await readSnapshot())?.deliveryStage).toBe('completed');

    // Case B: unresponsive Send button (form submit leaves composer dirty) -> failed
    await page.evaluate(() => {
      const form = document.querySelector('form')!;
      (window as any).__origOnsubmit = form.onsubmit;
      form.onsubmit = event => {
        event.preventDefault();
        // Deliberately leave draft.value and upload.value untouched
      };
    });
    await turn(page, call('echo', 3, 'dirty-composer'));
    await expect.poll(() => uploads(page)).toHaveLength(3);
    await expect.poll(async () => (await readSnapshot())?.outcome, { timeout: 12000 }).toBe('failed');
    expect(await submissions(page)).toHaveLength(1);
    await expect(draft).not.toHaveValue('');

    // Restore form and recover
    await page.evaluate(() => {
      const form = document.querySelector('form')!;
      form.onsubmit = (window as any).__origOnsubmit;
    });
    await draft.fill('');
    await turn(page, call('echo', 4, 'recovered-from-dirty'));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(2);
    await expect.poll(async () => (await readSnapshot())?.deliveryStage).toBe('completed');
  });

  test('6. typing in composer during submit delay cancels with user_edit, preserves draft, and next turn succeeds', async ({
    lab,
  }) => {
    await lab.connect();
    const { page } = lab;
    const { readSnapshot } = await getContentContext(page);
    const draft = page.getByPlaceholder('Message');

    await turnAndRun(page, call('echo', 1, 'pause-for-edit'));
    await expect(page.locator('.chip').filter({ hasText: 'Tool result' })).toBeVisible();
    await draft.pressSequentially('My unsent draft');
    await expect
      .poll(async () => {
        const snap = await readSnapshot();
        return snap ? `${snap.outcome}:${snap.reason}` : null;
      })
      .toBe('cancelled:user_edit');

    await page.waitForTimeout(2500);
    await expect(draft).toHaveValue('My unsent draft');
    expect(await submissions(page)).toEqual([]);

    // Next healthy turn succeeds once composer is clear
    await draft.fill('');
    await turn(page, call('echo', 2, 'after-user-edit'));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    expect((await readSnapshot())?.deliveryStage).toBe('completed');
  });

  test('7. privacy boundary hides SECRET_PHASE3_SENTINEL from snapshot, storage, Trace UI, and copied diagnostics', async ({
    lab,
  }) => {
    const secret = 'SECRET_PHASE3_SENTINEL';
    const panel = await openTrace(lab);
    await lab.connect();
    const { page } = lab;
    const { readSnapshot } = await getContentContext(page);

    await turnAndRun(page, call('echo', 1, secret));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    await expect.poll(async () => (await readSnapshot())?.deliveryStage).toBe('completed');

    // 1. State machine snapshot
    const snapshotJson = JSON.stringify(await readSnapshot());
    expect(snapshotJson).not.toContain(secret);
    expect(snapshotJson).not.toContain('sample.echo');

    // 2. chrome.storage.session automationTrace
    const stored = JSON.stringify(await lab.worker.evaluate(() => chrome.storage.session.get('automationTrace')));
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain('sample.echo');

    // 3. Trace UI
    await expect(panel.locator('summary').first()).toBeVisible();
    await expect(panel.locator('body')).not.toContainText(secret);

    // 4. Copied diagnostics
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
