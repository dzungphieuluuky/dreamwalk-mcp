import { expect, type Page } from '@playwright/test';
import { call, test, turn, turnAndRun } from './fixture';

const submissions = (page: Page) => page.evaluate(() => (window as any).submissions as string[]);
const composerValue = (page: Page) => page.locator('#prompt-textarea').inputValue();

async function turnWithProseAndCall(page: Page, proseHtml: string, codeText: string) {
  await page.locator('main').evaluate(
    (main, { proseHtml, codeText }) => {
      const assistant = document.createElement('div');
      assistant.dataset.messageAuthorRole = 'assistant';
      const prose = document.createElement('div');
      prose.innerHTML = proseHtml;
      assistant.append(prose);
      if (codeText) {
        const pre = document.createElement('pre');
        pre.textContent = codeText;
        assistant.append(pre);
      }
      main.append(assistant);
    },
    { proseHtml, codeText },
  );
  return page.locator('main > div').last().locator('.function-block:visible');
}

async function openInstructionsTab(page: Page) {
  await page
    .getByRole('radio', { name: 'Instructions' })
    .or(page.getByRole('tab', { name: 'Instructions' }))
    .click();
}

test.describe('self-reflection failure recovery loop', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  test('Scenario 1: multi-turn red-error loop accumulates reflections in sidebar and clears them', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    // Turn 1: fail -> auto-submits recovery #1
    const firstCards = await turnAndRun(page, call('fail', 1, 'bad-json'));
    await expect(firstCards.first()).toHaveClass(/exec-error/);
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(1);
    const recovery1 = (await submissions(page))[0];
    expect(recovery1).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
    expect(recovery1).toContain('[SELF-REFLECTION]: the tool call must');
    expect(recovery1).toContain('# How to call the tools');

    // Turn 2: simulated model replies with reflection #1 + second failure -> recovery #2 carries reflection #1
    const secondCards = await turnWithProseAndCall(
      page,
      '<p>[SELF-REFLECTION]: the tool call must pass valid JSON arguments.</p>',
      call('fail', 2, 'still-bad'),
    );
    await expect(secondCards.first()).toHaveClass(/exec-error/);
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(2);
    const recovery2 = (await submissions(page))[1];
    expect(recovery2).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 2/3]');
    expect(recovery2).toContain('the tool call must pass valid JSON arguments.');

    // Turn 3: model replies with reflection #2 + valid sample.echo -> succeeds
    const thirdCards = await turnWithProseAndCall(
      page,
      '<p>[SELF-REFLECTION]: the tool call must use the echo tool for verified output.</p>',
      call('echo', 3, 'recovered-ok'),
    );
    await expect(thirdCards.first().getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(3);

    // Open Instructions tab and inspect Self-Reflections (2/6)
    await openInstructionsTab(page);
    await expect(page.getByText('Self-Reflections (2/6)')).toBeVisible();
    const list = page.locator('ul[aria-label="Learned self-reflections"]');
    await expect(list).toContainText('the tool call must pass valid JSON arguments.');
    await expect(list).toContainText('the tool call must use the echo tool for verified output.');
    await page.screenshot({ path: info.outputPath('reflections-populated.png') });

    // Clear reflections -> empty state (0/6)
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(page.getByText('Self-Reflections (0/6)')).toBeVisible();
    await expect(page.getByText('No self-reflections recorded for this conversation')).toBeVisible();
    await page.screenshot({ path: info.outputPath('reflections-cleared.png') });
  });

  test('Scenario 2: plain-text unparseable tool call settles, auto-recovers, and executes valid follow-up', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    // Arm automation with an initial valid run or user click first
    await turnAndRun(page, call('echo', 1, 'arm-session'));
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(1);

    // Simulated model emits an unparseable plain-text JSON tool call (0 cards)
    await turnWithProseAndCall(page, '<p>{"id":2,"tool":"sample.echo","args":{"message":"plain-text"}}</p>', '');
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(2);
    const recovery = (await submissions(page))[1];
    expect(recovery).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
    expect(recovery).toContain('Plain-text tool call could not be parsed');
    await page.screenshot({ path: info.outputPath('plain-text-recovery.png') });

    // Follow-up with reflection + valid sample.echo succeeds
    const cards = await turnWithProseAndCall(
      page,
      '<p>[SELF-REFLECTION]: the tool call must be wrapped in a fenced block.</p>',
      call('echo', 3, 'after-plain-text'),
    );
    await expect(cards.first().getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(3);
  });

  test('Scenario 3: duplicate_completed auto-retries, approval_required is excluded, 3-retry cap halts on 4th failure', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    // Trigger 3 consecutive automated failures to verify 1/3 -> 2/3 -> 3/3 and cap on 4th
    await turnAndRun(page, call('fail', 1, 'cap-1'));
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(1);
    expect((await submissions(page))[0]).toContain('AUTO RECOVERY 1/3');

    // Duplicate of completed call #1 triggers recovery 2/3
    await turn(page, call('fail', 1, 'cap-1'));
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(2);
    expect((await submissions(page))[1]).toContain('AUTO RECOVERY 2/3');

    await turn(page, call('fail', 2, 'cap-2'));
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(3);
    expect((await submissions(page))[2]).toContain('AUTO RECOVERY 3/3');

    // 4th consecutive failure hits cap -> must NOT auto-submit a 4th recovery prompt
    const fourth = await turn(page, call('fail', 3, 'cap-3'));
    await expect(fourth.first()).toHaveClass(/exec-error/);
    await page.waitForTimeout(1500);
    const afterFourth = await submissions(page);
    expect(afterFourth.filter(s => s.includes('AUTO RECOVERY 4/3'))).toHaveLength(0);
    await page.screenshot({ path: info.outputPath('recovery-capped.png') });

    // Excluded approval_required guardrail check: enable Command Guardrail, start_process pauses without recovery prompt
    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    const guardrail = page.locator('#command-guardrail-toggle');
    if (await guardrail.isVisible()) {
      if (!(await guardrail.isChecked())) await guardrail.click();
    }
    await page.keyboard.press('Escape');

    const countBeforeGuardrail = (await submissions(page)).length;
    await turn(page, call('start_process', 4, 'echo guarded'));
    await page.waitForTimeout(1000);
    const afterGuardrail = await submissions(page);
    expect(afterGuardrail).toHaveLength(countBeforeGuardrail);
    await page.screenshot({ path: info.outputPath('guardrail-excluded.png') });
  });

  test('Scenario 3b: autoSubmit false inserts recovery prompt into composer without submitting', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    // Disable autoSubmit via popover
    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    await page.locator('#auto-submit-toggle').press('Space');
    await expect(page.locator('#auto-submit-toggle')).not.toBeChecked();
    await page.keyboard.press('Escape');

    await turnAndRun(page, call('fail', 1, 'no-autosubmit'));
    const chips = page.locator('#mcp-input-chips-host .chip');
    await expect(chips).toHaveCount(1);
    expect(await submissions(page)).toHaveLength(0);
    await page.screenshot({ path: info.outputPath('autosubmit-off-composer.png') });

    await page.locator('[data-testid="send-button"]').click();
    await expect.poll(() => submissions(page), { timeout: 10_000 }).toHaveLength(1);
    const manualSubmitted = (await submissions(page))[0];
    expect(manualSubmitted).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
    expect(manualSubmitted).toContain('[SELF-REFLECTION]: the tool call must');
  });
});
