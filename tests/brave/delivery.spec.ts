import { NUDGES } from '../../pages/content/src/services/result-trailer';
import { expect, type Page } from '@playwright/test';
import { attachmentPrompt, call, test, turn, turnAndRun } from './fixture';

declare global {
  interface Window {
    uploads: File[];
    submissions: string[];
  }
}
const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));
const submissions = (page: Page) => page.evaluate(() => window.submissions);

test('missing daemon artifacts return null without dispatching upstream tool calls', async ({ lab }, info) => {
  await lab.connect();
  const { page } = lab;
  const request = [
    '// @dw:run BRVTST #811',
    'return await mcp.artifact("missing-artifact-id");',
    '// @dw:end BRVTST #811',
  ].join('\n');
  const card = await turnAndRun(page, request);
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
  await card.getByRole('button', { name: 'Show details', exact: true }).click();
  await expect(card.locator('.result-pre')).toHaveText('null');
  await page.screenshot({ path: info.outputPath('missing.png') });
  expect(lab.calls()).toEqual([]);
});

test.describe('attachment without host receipt', () => {
  test.use({ automation: { autoExecute: false, autoInsert: true, autoSubmit: false, resultDelivery: 'attachment' } });
  test('discarded uploads cannot become duplicate references', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    const rows = Array.from({ length: 100 }, (_, i) => `unseen row ${i} ${'z'.repeat(50)}`).join('\n');
    await turnAndRun(page, call('echo', 801, rows));
    await expect.poll(() => uploads(page)).toHaveLength(1);
    await expect(page.locator('.function-block').last().getByRole('status')).toHaveText('dreamwalk.run finished');
    await page.locator('form').evaluate(form => (form as HTMLFormElement).reset());
    await turnAndRun(page, call('echo', 802, rows));
    await expect.poll(() => uploads(page)).toHaveLength(2);
    const second = (await uploads(page))[1];
    expect(second).toContain('unseen row 50');
    expect(second).not.toContain('Near-duplicate of');
    expect(await submissions(page)).toEqual([]);
    expect(lab.calls()).toHaveLength(2);
  });
});

for (const autoExecute of [false, true]) {
  for (const autoInsert of [false, true]) {
    for (const autoSubmit of [false, true]) {
      test.describe(`execute=${autoExecute} attach=${autoInsert} submit=${autoSubmit}`, () => {
        test.use({ automation: { autoExecute, autoInsert, autoSubmit, resultDelivery: 'attachment' } });
        test('delivers only the requested actions', async ({ lab }) => {
          await lab.connect();
          const { page, calls } = lab;
          const draft = page.getByPlaceholder('Message');
          const sends = autoInsert && autoSubmit;
          if (!sends) await draft.fill('Unsent draft');
          const card = await turn(page, call('echo', 1, 'unique result'));
          const run = card.getByRole('button', { name: 'Run', exact: true });
          await expect(run).toBeVisible();
          await page.waitForTimeout(900);
          expect(calls()).toEqual([]);
          await run.click();
          await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
          if (autoInsert) await expect.poll(() => uploads(page)).toEqual([expect.stringContaining('unique result')]);
          if (sends)
            await expect
              .poll(() => submissions(page))
              .toEqual([expect.stringContaining('dw-result-001-dreamwalk-run.txt')]);
          // Include the submit timer and edit grace period even when no submit is expected.
          await page.waitForTimeout(2600);
          expect(calls()).toHaveLength(1);
          expect(await uploads(page)).toHaveLength(Number(autoInsert));
          expect(await submissions(page)).toHaveLength(Number(sends));
          if (!sends) await expect(draft).toHaveValue('Unsent draft');
        });
      });
    }
  }
}

test.describe('automatic conversation', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });
  test('two turns deliver three files, one submission per turn', async ({ lab }) => {
    await lab.connect();
    const { page, calls } = lab;
    await turnAndRun(page, call('echo', 1, 'first result'));
    await expect.poll(() => submissions(page)).toHaveLength(1);
    await turn(page, [call('slow', 2, 'second result'), call('echo', 3, 'third result')]);
    await expect.poll(() => submissions(page), { timeout: 14000 }).toHaveLength(2);
    await page.waitForTimeout(2500);
    expect(calls().map(c => c.name)).toEqual(['echo', 'slow', 'echo']);
    expect(await uploads(page)).toEqual(
      ['first', 'second', 'third'].map(word => expect.stringContaining(word + ' result')),
    );
    const sent = await submissions(page);
    expect(sent).toHaveLength(2);
    expect(sent[0].match(/dw-result-[\w-]+\.txt/g)).toEqual(['dw-result-001-dreamwalk-run.txt']);
    expect(sent[1].match(/dw-result-[\w-]+\.txt/g)).toEqual([
      'dw-result-002-dreamwalk-run.txt',
      'dw-result-003-dreamwalk-run.txt',
    ]);
    expect(attachmentPrompt(sent[1])).not.toBe(attachmentPrompt(sent[0]));
  });

  test('typing during the submit delay keeps the draft and cancels submission', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await turnAndRun(page, call('echo', 1, 'pause'));
    await expect(page.locator('.chip').filter({ hasText: 'Tool result' })).toBeVisible();
    const draft = page.getByPlaceholder('Message');
    await draft.pressSequentially('Wait for me');
    await page.waitForTimeout(2600);
    await expect(draft).toHaveValue('Wait for me');
    expect(await submissions(page)).toEqual([]);
  });

  test('a pre-existing unsent draft is never sent with an automatic result', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    const draft = page.getByPlaceholder('Message');
    await draft.fill('Private draft');
    await turnAndRun(page, call('echo', 1, 'staged result'));
    await expect.poll(() => uploads(page)).toHaveLength(1);
    await page.waitForTimeout(3500);
    expect(await submissions(page)).toEqual([]);
    await expect(draft).toHaveValue('Private draft');
  });

  test('a busy chat defers submission until streaming stops', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await page
      .locator('main')
      .evaluate(main =>
        main.insertAdjacentHTML('beforeend', '<button data-testid="stop-button">Stop generating</button>'),
      );
    await turnAndRun(page, call('echo', 1, 'wait for stream'));
    await expect.poll(() => uploads(page)).toHaveLength(1);
    await page.waitForTimeout(3500);
    expect(await submissions(page)).toEqual([]);
    await page.getByTestId('stop-button').evaluate(button => button.remove());
    await expect.poll(() => submissions(page)).toHaveLength(1);
    expect(lab.calls()).toHaveLength(1);
  });
});

test.describe('coding conversation', () => {
  test.use({ automation: { autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });
  test('write, test, diagnose and repair a calculator across seven replies', async ({ lab }) => {
    test.setTimeout(90000);
    await lab.connect();
    const steps = [
      ['save_calculator', 'subtract', 'Saved calculator.cjs'],
      ['save_test', 'addition', 'Saved addition.test.cjs'],
      ['run_tests', 'initial', '# fail 1'],
      ['read_calculator', 'inspect', 'a-b'],
      ['save_calculator', 'add', 'Saved calculator.cjs using add'],
      ['read_calculator', 'verify', 'a+b'],
      ['run_tests', 'final', '# pass 1'],
    ];
    let previousPrompt: string | undefined;
    for (const [i, [name, message, expected]] of steps.entries()) {
      const card = await turn(lab.page, call(name, i + 1, message));
      await card.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(card.getByRole('status')).toHaveText('dreamwalk.run ' + (i === 2 ? 'failed' : 'finished'));
      await expect.poll(() => submissions(lab.page)).toHaveLength(i + 1);
      const receipt = (await submissions(lab.page))[i];
      const filename = `dw-result-00${i + 1}-${i === 2 ? 'FAILED-' : ''}dreamwalk-run.txt`;
      expect(await lab.page.evaluate(index => window.uploads[index].name, i)).toBe(filename);
      expect(receipt).toContain(filename);
      const nudges = Object.values(NUDGES).filter(text => receipt.includes(text));
      expect(nudges).toEqual(i === 2 ? [NUDGES.failure] : []);
      const prompt = attachmentPrompt(receipt);
      expect(prompt).not.toBe(previousPrompt);
      previousPrompt = prompt;
      if (i === 2) {
        expect(receipt.replace(filename, '')).toMatch(/error|fail/i);
        expect(receipt).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
        expect(receipt).toContain('[SELF-REFLECTION]: the tool call must');
      } else {
        expect(receipt).not.toMatch(/timeout_ms/);
      }
      expect(receipt).not.toMatch(/function_call_start|parameter_start|END_COMMAND/);
      const results = await uploads(lab.page);
      expect(results).toHaveLength(i + 1);
      expect(results[i]).toContain(expected);
    }
    expect(lab.calls().map(c => c.name)).toEqual(steps.map(([name]) => name));
  });
});
