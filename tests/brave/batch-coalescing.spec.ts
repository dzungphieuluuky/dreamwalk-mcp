import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { test, turn } from './fixture';

type MetricsTool = { name: string; calls: number };
type MetricsSnapshot = { tools?: MetricsTool[] };

async function toolCallCount(origin: string, toolName: string): Promise<number> {
  const res = await fetch(`${origin}/metrics`);
  if (!res.ok) throw new Error(`GET /metrics failed with ${res.status}`);
  const data = (await res.json()) as MetricsSnapshot;
  return data.tools?.find(t => t.name === toolName)?.calls ?? 0;
}

test.describe('batch_call read-wave coalescing and dedup', () => {
  test.use({ automation: { autoExecute: false } });

  test('executes one batch_call card, dedupes coerced duplicates, merges overlapping reads, and slices exact ranges', async ({
    lab,
  }, info) => {
    const { page, origin } = lab;
    await lab.connect();

    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toBeVisible();
    await expect(pre).toContainText('batch_call');
    await expect(pre).toContainText('dreamwalk.read');
    await expect(pre).toContainText('dreamwalk.search');

    const instructions = (await pre.textContent()) ?? '';
    const token = instructions.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1]!;
    expect(token).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-coalesce-'));
    const targetFile = join(dir, 'lines.txt');
    const lines = Array.from({ length: 12 }, (_, i) => {
      const n = i + 1;
      return n === 6 ? `line-${n} COALESCE_NEEDLE` : `line-${n}`;
    });
    writeFileSync(targetFile, lines.join('\n') + '\n');

    const draft = page.getByPlaceholder('Message');
    await draft.fill('Preserve coalesce draft');

    try {
      const readBefore = await toolCallCount(origin, 'dreamwalk.read');
      const searchBefore = await toolCallCount(origin, 'dreamwalk.search');

      const cards = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({
            id: 1,
            tool: 'batch_call',
            calls: [
              { name: 'dreamwalk.read', arguments: { path: targetFile, start: '1', end: '5' } },
              { name: 'dreamwalk.read', arguments: { path: targetFile, start: 1, end: 5 } },
              { name: 'dreamwalk.read', arguments: { path: targetFile, start: 4, end: 8 } },
              { name: 'dreamwalk.search', arguments: { query: 'COALESCE_NEEDLE', path: dir, fixed_strings: true } },
            ],
          })}`,
          `@@DW_END ${token} 1`,
          '~~~',
        ].join('\n'),
      );

      await expect(cards).toHaveCount(1);
      const batchCard = cards.first();
      await batchCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(batchCard.getByRole('status')).toHaveText('batch_call finished', { timeout: 15_000 });
      await batchCard.getByRole('button', { name: 'Show details', exact: true }).click();

      const out = (await batchCard.locator('.result-pre').textContent()) ?? '';
      expect(out).toContain('Batch of 4 calls (4 ok, 0 failed):');

      const sections = out.split(/\n\n(?=## \d+\. )/);
      expect(sections).toHaveLength(5);

      // Section 1 & 2: exact sliced lines 1..5 (string vs numeric coerced duplicate)
      for (const idx of [1, 2]) {
        expect(sections[idx]).toContain('lines 1-5 of 12');
        expect(sections[idx]).toContain('1: line-1');
        expect(sections[idx]).toContain('5: line-5');
        expect(sections[idx]).not.toContain('6: line-6');
      }

      // Section 3: exact sliced lines 4..8 (merged read sliced cleanly)
      expect(sections[3]).toContain('lines 4-8 of 12');
      expect(sections[3]).toContain('4: line-4');
      expect(sections[3]).toContain('6: line-6 COALESCE_NEEDLE');
      expect(sections[3]).toContain('8: line-8');
      expect(sections[3]).not.toContain('3: line-3');
      expect(sections[3]).not.toContain('9: line-9');

      // Section 4: search match
      expect(sections[4]).toContain('dreamwalk.search — ok');
      expect(sections[4]).toContain('lines.txt:6:');
      expect(sections[4]).toContain('COALESCE_NEEDLE');

      // Verify minimal proxy RPC calls: 3 logical reads -> 1 physical dreamwalk.read, 1 search.
      const readAfter = await toolCallCount(origin, 'dreamwalk.read');
      const searchAfter = await toolCallCount(origin, 'dreamwalk.search');
      expect(readAfter - readBefore).toBe(1);
      expect(searchAfter - searchBefore).toBe(1);

      await expect(draft).toHaveValue('Preserve coalesce draft');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      await page.screenshot({ path: info.outputPath('batch-coalescing.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
