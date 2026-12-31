import { readFileSync, writeFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoExecute: false } });

async function instructions(page: Page, hashline: boolean) {
  await page
    .getByRole('radio', { name: 'Instructions' })
    .or(page.getByRole('tab', { name: 'Instructions' }))
    .click();
  const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
  await expect(pre).toContainText('dreamwalk.edit');
  if (hashline) {
    await expect(pre).toContainText('"hashline":true');
    await expect(pre).toContainText('"mode":"hashline"');
  } else {
    await expect(pre).not.toContainText('hashline');
    await expect(pre).toContainText(/@@DW_PART \w+ old/);
  }
  return (await pre.innerText()).match(/@@DW_CALL (\w+) /)![1];
}

test('delivers a tagged partial read after a failed read without submitting the draft', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  await page.reload();
  const path = info.outputPath('snapshot.txt');
  const draft = page.getByPlaceholder('Message');
  await draft.pressSequentially('Keep this draft');
  await draft.press('Control+a');
  await draft.press('Control+x');
  await draft.press('Control+v');
  await expect(draft).toHaveValue('Keep this draft');
  const read = (id: number) =>
    turnAndRun(
      page,
      [
        `@@DW_CALL HSHRD1 ${JSON.stringify({ id, tool: 'dreamwalk.read', path, hashline: true, start: 2 })}`,
        `@@DW_END HSHRD1 ${id}`,
      ].join('\n'),
    );

  const missing = await read(1);
  await expect(missing.getByRole('status')).toHaveText('dreamwalk.read failed');
  await expect(draft).toHaveValue('Keep this draft');
  writeFileSync(path, 'omitted row\n  café\n');
  const card = await read(2);
  await expect(card.getByRole('status')).toHaveText('dreamwalk.read finished');
  await card.getByRole('button', { name: 'Insert', exact: true }).click();
  await expect(page.locator('.chip')).toHaveCount(1);
  await page.locator('.chip').click();
  const preview = await page.locator('.preview-body').innerText();
  expect(preview).toMatch(/#[A-F0-9]{12} · lines 2-2 of 2\]\n2: {3}café/);
  expect(preview).not.toContain('omitted row');
  await expect(draft).toHaveValue('Keep this draft');
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
  expect(readFileSync(info.outputPath('proxy.log'), 'utf8').match(/RUN\s+dreamwalk\.read/g)).toHaveLength(2);
  await page.screenshot({ path: info.outputPath('hashline-read.png') });
});

test('applies original coordinates once and recovers after a stale snapshot', async ({ lab }, info) => {
  await lab.connect();
  const { page } = lab;
  const path = info.outputPath('source.txt');
  writeFileSync(path, 'same\r\nsame\r\nthird\r\nfourth');
  const draft = page.getByPlaceholder('Message');
  await draft.fill('Unsent draft');
  const token = await instructions(page, true);
  let id = 0;
  const run = (
    tool: string,
    { patch, ...args }: { patch?: string; hashline?: boolean; mode?: string; snapshot?: string },
  ) => {
    id++;
    const header = JSON.stringify({ id, tool: 'dreamwalk.' + tool, path, ...args });
    return turnAndRun(
      page,
      [
        '~~~text',
        `@@DW_CALL ${token} ${header}`,
        ...(patch ? [`@@DW_PART ${token} patch`, patch] : []),
        `@@DW_END ${token} ${id}`,
        '~~~',
      ].join('\n'),
    );
  };
  const read = async () => {
    const card = await run('read', { hashline: true });
    await expect(card.getByRole('status')).toHaveText('dreamwalk.read finished');
    await card.getByRole('button', { name: 'Show details' }).click();
    return (await card.locator('.result-pre').innerText()).match(/#([A-F0-9]{12}) /)![1];
  };
  const edit = (snapshot: string, patch: string) => run('edit', { mode: 'hashline', snapshot, patch });
  const before = await read();
  const incomplete = await turn(
    page,
    [
      `@@DW_CALL ${token} ${JSON.stringify({ id: 99, tool: 'dreamwalk.edit', path, mode: 'hashline', snapshot: before })}`,
      `@@DW_PART ${token} patch`,
      'CUT 1.=4',
    ].join('\n'),
  );
  await expect(incomplete).toBeVisible();
  await expect(incomplete.getByRole('button', { name: 'Run', exact: true })).toHaveCount(0);
  expect(readFileSync(path, 'utf8')).toBe('same\r\nsame\r\nthird\r\nfourth');
  const applied = await edit(before, 'PUT 2.=2:\n+  café\nPUT <3:\n+added\nCUT 4.=4');
  await expect(applied.getByRole('status')).toHaveText('dreamwalk.edit finished');
  expect(readFileSync(path, 'utf8')).toBe('same\r\n  café\r\nadded\r\nthird');
  const tag = await read();
  writeFileSync(path, 'external\n');
  const stale = await edit(tag, 'PUT >$:\n+tail');
  await expect(stale.getByRole('status')).toHaveText('dreamwalk.edit failed');
  await expect(stale).toContainText('EDIT_STALE_SNAPSHOT');
  await expect(stale).not.toContainText('Expected input_schema');
  await expect(stale).not.toContainText('Expected signature:');
  await expect(stale).toContainText('No changes were written.');
  await expect(stale).toContainText('Read the affected lines again and rebuild the patch.');
  const current = (await stale.innerText()).match(/changed from ([A-F0-9]{12}) to ([A-F0-9]{12})/);
  expect(current?.[1]).toBe(tag);
  expect(readFileSync(path, 'utf8')).toBe('external\n');
  const unissued = await edit(current![2], 'PUT >$:\n+tail');
  await expect(unissued.getByRole('status')).toHaveText('dreamwalk.edit failed');
  await expect(unissued).toContainText('EDIT_UNKNOWN_SNAPSHOT');
  expect(readFileSync(path, 'utf8')).toBe('external\n');
  await expect(draft).toHaveValue('Unsent draft');
  const fresh = await read();
  expect(fresh).toBe(current![2]);
  const retry = await edit(fresh, 'PUT >$:\n+tail');
  await expect(retry.getByRole('status')).toHaveText('dreamwalk.edit finished');
  await retry.getByRole('button', { name: 'Insert', exact: true }).click();
  await page.locator('.chip').click();
  await expect(page.locator('.preview-body')).toContainText('+tail');
  expect(readFileSync(path, 'utf8')).toBe('external\ntail\n');
  await expect(draft).toHaveValue('Unsent draft');
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
  const log = readFileSync(info.outputPath('proxy.log'), 'utf8');
  expect(log.match(/RUN\s+dreamwalk\.read/g)).toHaveLength(3);
  expect(log.match(/RUN\s+dreamwalk\.edit/g)).toHaveLength(4);
  await page.screenshot({ path: info.outputPath('hashline-edit.png') });
});

test.describe('Phase 5 instructions, verbatim delivery, and contextual nudges', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });

  const STALE_NUDGE = 'Read the affected region again and rebuild the patch.';
  const INVALID_RANGE_NUDGE = 'Use line numbers from the latest read.';
  const OVERLAP_NUDGE = 'Combine or separate conflicting ranges.';
  const EDIT_NUDGE =
    'Verify the changed behavior against the original request and check for regressions before concluding.';

  const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));
  const submissions = (page: Page) => page.evaluate(() => window.submissions);

  async function readToken(page: Page) {
    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toContainText('"mode":"hashline"');
    return (await pre.innerText()).match(/@@DW_CALL (\w+) /)![1];
  }

  function hashlineCall(token: string, id: number, tool: 'read' | 'edit', fields: object, patch?: string) {
    return [
      '~~~text',
      `@@DW_CALL ${token} ${JSON.stringify({ id, tool: 'dreamwalk.' + tool, ...fields })}`,
      ...(patch ? [`@@DW_PART ${token} patch`, patch] : []),
      `@@DW_END ${token} ${id}`,
      '~~~',
    ].join('\n');
  }

  async function multiTurn(page: Page, blocks: string[]) {
    await page.locator('main').evaluate((main, texts) => {
      const assistant = document.createElement('div');
      assistant.dataset.messageAuthorRole = 'assistant';
      for (const text of texts) {
        const pre = document.createElement('pre');
        pre.textContent = text;
        assistant.append(pre);
      }
      main.append(assistant);
    }, blocks);
  }

  test('Instructions tab with real proxy teaches all Hashline operations and rules', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toContainText('"hashline":true');
    const handoff = 'When finishing a task, ask if the user wants a session handoff (env specs & current task state).';
    const text = await pre.innerText();
    expect(text).toContain('PUT N.=M:');
    expect(text).toContain('PUT <N:');
    expect(text).toContain('PUT >N:');
    expect(text).toContain('PUT >$:');
    expect(text).toContain('CUT N.=M');
    expect(text).toMatch(/copy.*snapshot/i);
    expect(text).toMatch(/(?:never|don't|do not) invent/i);
    expect(text).toMatch(/original.*line numbers/i);
    expect(text).toMatch(/prefix.*new lines.*\+/i);
    expect(text).toMatch(/indent/i);
    expect(text).toMatch(/re-?read.*stale/i);
    expect(text).toContain(handoff);
    await page.screenshot({ path: info.outputPath('instructions-handoff.png'), fullPage: false });

    const insertBtn = page.getByRole('button', { name: 'Insert', exact: true });
    if (!(await insertBtn.isVisible())) {
      const trigger = page.getByRole('button', { name: /MCP Settings -/ });
      await expect(trigger).toBeVisible({ timeout: 5_000 });
      await trigger.hover({ timeout: 5_000 });
    }
    await insertBtn.click();
    const chip = page.locator('.chip').first();
    await expect(chip).toBeVisible({ timeout: 5_000 });
    await chip.locator('.chip-eye').click();
    await expect(page.locator('.preview-body')).toContainText(handoff, { timeout: 5_000 });
    await page.locator('.preview-close').click({ timeout: 5_000 });
  });

  test('delivers 120-line Hashline reads verbatim across initial, identical, and 1-line-edited re-reads', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();
    const token = await readToken(page);
    const filePath = info.outputPath('hazards.txt');
    const buildLines = (edited: boolean) =>
      Array.from({ length: 120 }, (_, i) => {
        if (i === 0) return '=== HEADING ===';
        if (i === 1) return 'has finished execution';
        if (i === 2) return 'test result: ok. 10 passed; 0 failed';
        if (i === 3) return '  leading and trailing whitespace  ';
        if (i === 59 && edited) return 'EDITED_ROW_60';
        return `line content ${i + 1}`;
      });
    const content1 = buildLines(false).join('\n') + '\n';
    const content2 = buildLines(true).join('\n') + '\n';
    writeFileSync(filePath, content1);

    const expectVerbatim = (uploaded: string, lines: string[]) => {
      expect(uploaded).toMatch(
        new RegExp(`\\[${filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}#[A-F0-9]{12} · lines 1-120 of 120\\]`),
      );
      expect(uploaded).not.toContain('Duplicate of');
      expect(uploaded).not.toContain('Near-duplicate of');
      expect(uploaded).not.toContain('## Heading');
      expect(uploaded).not.toContain('passing tests collapsed');
      for (const line of lines.slice(0, 4)) expect(uploaded).toContain(line);
      expect(uploaded).toContain(`1: === HEADING ===`);
      expect(uploaded).toContain(`2: has finished execution`);
      expect(uploaded).toContain(`3: test result: ok. 10 passed; 0 failed`);
      expect(uploaded).toContain(`4:   leading and trailing whitespace  `);
      expect(uploaded).toContain(`60: ${lines[59]}`);
      expect(uploaded).toContain(`120: line content 120`);
    };

    // 1. Initial read (click Run on the first turn to arm auto-execution, matching delivery.spec.ts)
    await turnAndRun(page, hashlineCall(token, 1, 'read', { path: filePath, hashline: true }));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(1);
    expectVerbatim((await uploads(page))[0]!, buildLines(false));

    // 2. Identical re-read (must bypass ResultDedup)
    await turn(page, hashlineCall(token, 2, 'read', { path: filePath, hashline: true }));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(2);
    expectVerbatim((await uploads(page))[1]!, buildLines(false));

    // 3. 1-line-edited re-read (must bypass ResultDeltaTracker)
    writeFileSync(filePath, content2);
    await turn(page, hashlineCall(token, 3, 'read', { path: filePath, hashline: true }));
    await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(3);
    const read3 = (await uploads(page))[2]!;
    expectVerbatim(read3, buildLines(true));
    const tag1 = (await uploads(page))[0]!.match(/#([A-F0-9]{12}) · lines 1-120 of 120/)![1];
    const tag3 = read3.match(/#([A-F0-9]{12}) · lines 1-120 of 120/)![1];
    expect(tag3).not.toBe(tag1);
  });

  test('delivers structured contextual nudges and enforces one highest-priority nudge per turn', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();
    const token = await readToken(page);
    const filePath = info.outputPath('nudges.ts');
    const otherPath = info.outputPath('other.ts');
    writeFileSync(filePath, Array.from({ length: 10 }, (_, i) => `row ${i + 1}`).join('\n') + '\n');
    writeFileSync(otherPath, 'alpha\nbeta\n');

    let nextId = 1;
    const send = async (blocks: string[], expectedSubmissions: number) => {
      await multiTurn(page, blocks);
      if (expectedSubmissions === 1) {
        await page
          .locator('main > div')
          .last()
          .locator('.function-block:visible')
          .first()
          .getByRole('button', { name: 'Run', exact: true })
          .click();
      }
      await expect.poll(() => submissions(page), { timeout: 12000 }).toHaveLength(expectedSubmissions);
      return (await submissions(page))[expectedSubmissions - 1]!;
    };
    const tagFromUpload = async (index: number) => (await uploads(page))[index]!.match(/#([A-F0-9]{12}) · lines/)![1];

    // Partial read lines 1-2 to trigger EDIT_UNSEEN_RANGE later.
    await send([hashlineCall(token, nextId++, 'read', { path: filePath, hashline: true, start: 1, end: 2 })], 1);
    const partialTag = await tagFromUpload(0);

    // EDIT_UNSEEN_RANGE
    const unseenReceipt = await send(
      [hashlineCall(token, nextId++, 'edit', { path: filePath, mode: 'hashline', snapshot: partialTag }, 'CUT 5.=5')],
      2,
    );
    expect(unseenReceipt).toContain(INVALID_RANGE_NUDGE);

    // EDIT_INVALID_RANGE
    const invalidReceipt = await send(
      [hashlineCall(token, nextId++, 'edit', { path: filePath, mode: 'hashline', snapshot: partialTag }, 'CUT 99.=99')],
      3,
    );
    expect(invalidReceipt).toContain(INVALID_RANGE_NUDGE);
    const invalidCard = page.locator('.function-block:visible').filter({ hasText: 'EDIT_INVALID_RANGE' }).last();
    await expect(invalidCard).toBeVisible();
    await expect(invalidCard).not.toContainText('Expected input_schema');
    await expect(invalidCard).not.toContainText('Expected signature:');

    // Full read to enable overlap + stale + success tests.
    await send([hashlineCall(token, nextId++, 'read', { path: filePath, hashline: true })], 4);
    const fullTag = await tagFromUpload(3);

    // EDIT_OVERLAP
    const overlapReceipt = await send(
      [
        hashlineCall(
          token,
          nextId++,
          'edit',
          { path: filePath, mode: 'hashline', snapshot: fullTag },
          'CUT 1.=3\nCUT 2.=4',
        ),
      ],
      5,
    );
    expect(overlapReceipt).toContain(OVERLAP_NUDGE);

    // Successful Hashline edit -> EDIT_NUDGE
    const okReceipt = await send(
      [
        hashlineCall(
          token,
          nextId++,
          'edit',
          { path: filePath, mode: 'hashline', snapshot: fullTag },
          'PUT 1.=1:\n+row 1 updated',
        ),
      ],
      6,
    );
    expect(okReceipt).toContain(EDIT_NUDGE);

    // EDIT_STALE_SNAPSHOT (fullTag is now stale after the edit above)
    const staleReceipt = await send(
      [
        hashlineCall(
          token,
          nextId++,
          'edit',
          { path: filePath, mode: 'hashline', snapshot: fullTag },
          'PUT >$:\n+tail',
        ),
      ],
      7,
    );
    expect(staleReceipt).toContain(STALE_NUDGE);

    // Read otherPath for a multi-call turn: valid edit + stale edit in ONE turn -> only STALE_NUDGE
    await send([hashlineCall(token, nextId++, 'read', { path: otherPath, hashline: true })], 8);
    const otherTag = await tagFromUpload(7);
    const multiReceipt = await send(
      [
        hashlineCall(
          token,
          nextId++,
          'edit',
          { path: otherPath, mode: 'hashline', snapshot: otherTag },
          'PUT 1.=1:\n+alpha updated',
        ),
        hashlineCall(
          token,
          nextId++,
          'edit',
          { path: filePath, mode: 'hashline', snapshot: fullTag },
          'PUT >$:\n+tail',
        ),
      ],
      9,
    );
    expect(multiReceipt).toContain(STALE_NUDGE);
    expect(multiReceipt).not.toContain(EDIT_NUDGE);
    expect(multiReceipt).not.toContain(INVALID_RANGE_NUDGE);
    expect(multiReceipt).not.toContain(OVERLAP_NUDGE);

    await page.screenshot({ path: info.outputPath('hashline-phase5-nudges.png') });
  });
});

test.describe('Phase 6 attachment-driven workflow, stale recovery, and replay protection', () => {
  test.use({ automation: { autoExecute: false, autoInsert: true, autoSubmit: false, resultDelivery: 'attachment' } });

  const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));

  test('Phase 6 attachment-driven workflow, stale recovery, and replay protection', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    const token = await instructions(page, true);
    const filePath = info.outputPath('phase6.ts');
    const initial = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].join('\n') + '\n';
    writeFileSync(filePath, initial);

    const draft = page.getByPlaceholder('Message');
    await draft.fill('Phase 6 unsent draft');

    const callBlock = (
      id: number,
      tool: 'read' | 'edit',
      fields: { hashline?: boolean; mode?: string; snapshot?: string },
      patch?: string,
    ) =>
      [
        '~~~text',
        `@@DW_CALL ${token} ${JSON.stringify({ id, tool: 'dreamwalk.' + tool, path: filePath, ...fields })}`,
        ...(patch ? [`@@DW_PART ${token} patch`, patch] : []),
        `@@DW_END ${token} ${id}`,
        '~~~',
      ].join('\n');

    const readTagFromUpload = async (expectedCount: number) => {
      await expect.poll(async () => (await uploads(page)).length, { timeout: 12000 }).toBe(expectedCount);
      const text = (await uploads(page))[expectedCount - 1]!;
      const match = text.match(/#([A-F0-9]{12}) · lines/);
      expect(match?.[1]).toMatch(/^[A-F0-9]{12}$/);
      return match![1]!;
    };

    // 1. Read with hashline: true and extract snapshot tag from delivered upload.
    const read1 = await turnAndRun(page, callBlock(1, 'read', { hashline: true }));
    await expect(read1.getByRole('status')).toHaveText('dreamwalk.read finished');
    const tag1 = await readTagFromUpload(1);

    // 2. Single-line replace via literal @@DW_CALL Hashline patch.
    const edit1Block = callBlock(2, 'edit', { mode: 'hashline', snapshot: tag1 }, 'PUT 2.=2:\n+beta updated');
    const edit1 = await turnAndRun(page, edit1Block);
    await expect(edit1.getByRole('status')).toHaveText('dreamwalk.edit finished');
    const afterEdit1 = ['alpha', 'beta updated', 'gamma', 'delta', 'epsilon'].join('\n') + '\n';
    expect(readFileSync(filePath, 'utf8')).toBe(afterEdit1);
    await expect.poll(async () => (await uploads(page)).length, { timeout: 12000 }).toBe(2);

    // 3. Replay exact same completed Hashline edit call (same id + identical args) in a new turn.
    const replay = await turn(page, edit1Block);
    await expect(replay).toContainText(/Already executed|Completed/i);
    await page.waitForTimeout(600);
    expect(readFileSync(filePath, 'utf8')).toBe(afterEdit1);
    expect(readFileSync(info.outputPath('proxy.log'), 'utf8').match(/RUN\s+dreamwalk\.edit/g)).toHaveLength(1);

    // 4. Fresh read -> multi-range insert + delete (PUT <, PUT >, CUT) using snapshot from upload.
    const read2 = await turnAndRun(page, callBlock(3, 'read', { hashline: true }));
    await expect(read2.getByRole('status')).toHaveText('dreamwalk.read finished');
    const tag2 = await readTagFromUpload(3);
    const edit2 = await turnAndRun(
      page,
      callBlock(4, 'edit', { mode: 'hashline', snapshot: tag2 }, 'PUT <1:\n+header\nPUT >3:\n+after-gamma\nCUT 5.=5'),
    );
    await expect(edit2.getByRole('status')).toHaveText('dreamwalk.edit finished');
    expect(readFileSync(filePath, 'utf8')).toBe(
      ['header', 'alpha', 'beta updated', 'gamma', 'after-gamma', 'delta'].join('\n') + '\n',
    );
    await expect.poll(async () => (await uploads(page)).length, { timeout: 12000 }).toBe(4);

    // 5. Externally modify the file -> stale Hashline edit rejected cleanly without schema hint.
    const external = 'externally replaced\nline two\n';
    writeFileSync(filePath, external);
    const stale = await turnAndRun(page, callBlock(5, 'edit', { mode: 'hashline', snapshot: tag2 }, 'PUT >$:\n+tail'));
    await expect(stale.getByRole('status')).toHaveText('dreamwalk.edit failed');
    await expect(stale).toContainText('EDIT_STALE_SNAPSHOT');
    await expect(stale).not.toContainText('Expected input_schema');
    await expect(stale).not.toContainText('Expected signature:');
    expect(readFileSync(filePath, 'utf8')).toBe(external);
    await expect.poll(async () => (await uploads(page)).length, { timeout: 12000 }).toBe(5);

    // 6. Re-read, extract fresh snapshot from upload, retry successfully.
    const read3 = await turnAndRun(page, callBlock(6, 'read', { hashline: true }));
    await expect(read3.getByRole('status')).toHaveText('dreamwalk.read finished');
    const tag3 = await readTagFromUpload(6);
    const retry = await turnAndRun(page, callBlock(7, 'edit', { mode: 'hashline', snapshot: tag3 }, 'PUT >$:\n+tail'));
    await expect(retry.getByRole('status')).toHaveText('dreamwalk.edit finished');
    expect(readFileSync(filePath, 'utf8')).toBe('externally replaced\nline two\ntail\n');

    await expect(draft).toHaveValue('Phase 6 unsent draft');
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    const log = readFileSync(info.outputPath('proxy.log'), 'utf8');
    expect(log.match(/RUN\s+dreamwalk\.read/g)).toHaveLength(3);
    expect(log.match(/RUN\s+dreamwalk\.edit/g)).toHaveLength(4);
    await page.screenshot({ path: info.outputPath('hashline-phase6-workflow.png') });
  });
});

test.describe('edit harness chained snapshots', () => {
  test.use({ automation: { autoExecute: false } });

  test('chains #tag from edit diff without re-reading and rejects unseen lines below after shift', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();
    const token = await instructions(page, true);
    const filePath = info.outputPath('chained.txt');
    writeFileSync(filePath, Array.from({ length: 40 }, (_, i) => `line-${i + 1}`).join('\n') + '\n');

    const draft = page.getByPlaceholder('Message');
    await draft.fill('Keep chained draft');

    let id = 0;
    const run = (
      tool: 'read' | 'edit',
      { patch, ...args }: { patch?: string; hashline?: boolean; mode?: string; snapshot?: string },
    ) => {
      id++;
      return turnAndRun(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id, tool: 'dreamwalk.' + tool, path: filePath, ...args })}`,
          ...(patch ? [`@@DW_PART ${token} patch`, patch] : []),
          `@@DW_END ${token} ${id}`,
          '~~~',
        ].join('\n'),
      );
    };

    const readCard = await run('read', { hashline: true });
    await expect(readCard.getByRole('status')).toHaveText('dreamwalk.read finished');
    await readCard.getByRole('button', { name: 'Show details', exact: true }).click();
    const initialTag = (await readCard.locator('.result-pre').innerText()).match(/#([A-F0-9]{12}) /)![1];

    // 1. 0-delta edit -> extract chained #tag directly from diff header.
    const edit1 = await run('edit', { mode: 'hashline', snapshot: initialTag, patch: 'PUT 5.=5:\n+line-5-updated' });
    await expect(edit1.getByRole('status')).toHaveText('dreamwalk.edit finished');
    await edit1.getByRole('button', { name: 'Show details', exact: true }).click();
    const edit1Text = await edit1.locator('.result-pre').innerText();
    const tagAfterZero = edit1Text.match(/Edited .*?#([A-F0-9]{12}) /)?.[1];
    expect(tagAfterZero).toMatch(/^[A-F0-9]{12}$/);

    // 2. Shifted edit (+2 lines at line 10) using chained #tag without an intermediate read.
    const edit2 = await run('edit', {
      mode: 'hashline',
      snapshot: tagAfterZero!,
      patch: 'PUT 10.=10:\n+ten-a\n+ten-b\n+ten-c',
    });
    await expect(edit2.getByRole('status')).toHaveText('dreamwalk.edit finished');
    await edit2.getByRole('button', { name: 'Show details', exact: true }).click();
    const edit2Text = await edit2.locator('.result-pre').innerText();
    const tagAfterShift = edit2Text.match(/Edited .*?#([A-F0-9]{12}) /)?.[1];
    expect(tagAfterShift).toMatch(/^[A-F0-9]{12}$/);
    expect(edit2Text).toContain('shifted by +2');

    // 3. Editing unseen line 30 below shifted hunk MUST fail with EDIT_UNSEEN_RANGE and no schema hint.
    const rejected = await run('edit', {
      mode: 'hashline',
      snapshot: tagAfterShift!,
      patch: 'PUT 30.=30:\n+should-fail',
    });
    await expect(rejected.getByRole('status')).toHaveText('dreamwalk.edit failed');
    await expect(rejected).toContainText('EDIT_UNSEEN_RANGE');
    await expect(rejected).not.toContainText('Expected input_schema');
    await expect(rejected).not.toContainText('Expected signature:');

    // 4. Editing unshifted line 2 above the shifted hunk MUST still succeed with the same tag.
    const above = await run('edit', {
      mode: 'hashline',
      snapshot: tagAfterShift!,
      patch: 'PUT 2.=2:\n+line-2-updated',
    });
    await expect(above.getByRole('status')).toHaveText('dreamwalk.edit finished');

    const finalContent = readFileSync(filePath, 'utf8');
    expect(finalContent).toContain('line-2-updated');
    expect(finalContent).toContain('line-5-updated');
    expect(finalContent).toContain('ten-a\nten-b\nten-c');
    expect(finalContent).not.toContain('should-fail');

    await expect(draft).toHaveValue('Keep chained draft');
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    const log = readFileSync(info.outputPath('proxy.log'), 'utf8');
    expect(log.match(/RUN\s+dreamwalk\.read/g)).toHaveLength(1);
    expect(log.match(/RUN\s+dreamwalk\.edit/g)).toHaveLength(4);
    await page.screenshot({ path: info.outputPath('hashline-chained-snapshots.png') });
  });
});

test.describe('Phase 7 — semantic hashline edit compression', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'inline' } });

  test('compresses large inline hashline edit, recovers diff across 200-line pages, and chains next edit', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();
    const tok = await instructions(page, true);

    const filePath = info.outputPath('p7-compress.ts');
    const initialLines = Array.from({ length: 240 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
    writeFileSync(filePath, `${initialLines.join('\n')}\n`);

    // 1. Read the file to obtain a valid hashline snapshot
    const readCmd = [
      '~~~text',
      `@@DW_CALL ${tok} {"id":700,"tool":"dreamwalk.read","path":${JSON.stringify(filePath)},"start":1,"end":240,"hashline":true}`,
      `@@DW_END ${tok} 700`,
      '~~~',
    ].join('\n');
    const readCards = await turnAndRun(page, readCmd);
    await expect(readCards.last().getByRole('status')).toHaveText('dreamwalk.read finished');
    await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(1);
    const readSub = await page.evaluate(() => window.submissions[0] as string);
    const snap1 = readSub.match(/#([A-F0-9]{12}) · lines/)?.[1];
    expect(snap1).toMatch(/^[A-F0-9]{12}$/);

    // 2. Edit 110 lines to produce a >200-line, >4 KiB diff in automatic inline mode
    const replacement = Array.from(
      { length: 110 },
      (_, i) => `+export const v${i + 11} = ${i + 1011}; // updated`,
    ).join('\n');
    const edit1Cmd = [
      '~~~text',
      `@@DW_CALL ${tok} {"id":701,"tool":"dreamwalk.edit","path":${JSON.stringify(filePath)},"mode":"hashline","snapshot":"${snap1}"}`,
      `@@DW_PART ${tok} patch`,
      'PUT 11.=120:',
      replacement,
      `@@DW_END ${tok} 701`,
      '~~~',
    ].join('\n');
    const edit1Cards = await turnAndRun(page, edit1Cmd);
    await expect(edit1Cards.last().getByRole('status')).toHaveText('dreamwalk.edit finished');
    await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(2);

    const edit1Sub = await page.evaluate(() => window.submissions[1] as string);
    const newTag = edit1Sub.match(/Edited .*?#([A-F0-9]{12}) /)?.[1];
    expect(newTag).toMatch(/^[A-F0-9]{12}$/);
    expect(edit1Sub).toContain(filePath);
    expect(edit1Sub).toContain('[Diff omitted');
    expect(edit1Sub).toContain('get_tool_result_range');
    expect(edit1Sub).toContain('"call_id":"701"');
    expect(edit1Sub).not.toContain('export const v50 = 50;');

    // Full card inspection still shows the complete diff
    await edit1Cards.last().getByRole('button', { name: 'Show details', exact: true }).click();
    const fullCardText = await edit1Cards.last().locator('.result-pre').innerText();
    expect(fullCardText).toContain('export const v50 = 50;');
    expect(fullCardText).toContain('export const v80 = 80;');
    expect(Buffer.byteLength(edit1Sub, 'utf8')).toBeLessThan(Buffer.byteLength(fullCardText, 'utf8') * 0.5);

    // Verify file changed once on disk
    const afterEdit1 = readFileSync(filePath, 'utf8');
    expect(afterEdit1).toContain('export const v11 = 1011; // updated');
    expect(readFileSync(info.outputPath('proxy.log'), 'utf8').match(/RUN\s+dreamwalk\.edit/g)).toHaveLength(1);

    // 3. Fetch omitted diff lines across page boundaries using get_tool_result_range
    const page1Cmd = [
      '~~~text',
      `@@DW_CALL ${tok} {"id":702,"tool":"get_tool_result_range","call_id":"701","start_line":2,"end_line":41}`,
      `@@DW_END ${tok} 702`,
      '~~~',
    ].join('\n');
    const page1Cards = await turnAndRun(page, page1Cmd);
    await expect(page1Cards.last().getByRole('status')).toContainText('get_tool_result_range');
    await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(3);
    const page1Sub = await page.evaluate(() => window.submissions[2] as string);
    expect(page1Sub).toContain('lines 2-41 of');
    expect(page1Sub).toContain('export const v20 = 20;');
    expect(page1Sub).toContain('More below: call get_tool_result_range');

    const page2Cmd = [
      '~~~text',
      `@@DW_CALL ${tok} {"id":703,"tool":"get_tool_result_range","call_id":"701","start_line":42,"end_line":241}`,
      `@@DW_END ${tok} 703`,
      '~~~',
    ].join('\n');
    const page2Cards = await turnAndRun(page, page2Cmd);
    await expect(page2Cards.last().getByRole('status')).toContainText('get_tool_result_range');
    await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(4);
    const page2Sub = await page.evaluate(() => window.submissions[3] as string);
    expect(page2Sub).toContain('export const v80 = 80;');
    expect(page2Sub).not.toContain('More below:');

    // Range calls caused zero writes
    expect(readFileSync(info.outputPath('proxy.log'), 'utf8').match(/RUN\s+dreamwalk\.edit/g)).toHaveLength(1);
    // 4. Perform a second edit using the snapshot returned in the compressed summary
    const edit2Cmd = [
      '~~~text',
      `@@DW_CALL ${tok} {"id":704,"tool":"dreamwalk.edit","path":${JSON.stringify(filePath)},"mode":"hashline","snapshot":"${newTag}"}`,
      `@@DW_PART ${tok} patch`,
      'PUT 2.=2:',
      '+export const v2 = 9999;',
      `@@DW_END ${tok} 704`,
      '~~~',
    ].join('\n');
    const edit2Cards = await turnAndRun(page, edit2Cmd);
    await expect(edit2Cards.last().getByRole('status')).toHaveText('dreamwalk.edit finished');
    await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 12000 }).toBe(5);

    const finalDisk = readFileSync(filePath, 'utf8');
    expect(finalDisk).toContain('export const v2 = 9999;');
    expect(finalDisk).toContain('export const v120 = 1120; // updated');
    expect(readFileSync(info.outputPath('proxy.log'), 'utf8').match(/RUN\s+dreamwalk\.edit/g)).toHaveLength(2);
    await page.screenshot({ path: info.outputPath('p7-semantic-compression.png') });
  });
});
