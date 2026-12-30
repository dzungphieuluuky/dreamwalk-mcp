import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { runSearch } from '../../scripts/proxy/search.mjs';

const { safeTerminate, spawnManaged } = vi.hoisted(() => ({ safeTerminate: vi.fn(), spawnManaged: vi.fn() }));

vi.mock(import('../../scripts/proxy/tool-utils.mjs'), async importOriginal => ({
  ...(await importOriginal()),
  spawnManaged,
  safeTerminate,
}));

function searchChunks(chunks: (string | Buffer)[]) {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout });
  spawnManaged.mockReturnValueOnce({
    spawn() {
      stdout.once('end', () => child.emit('close', 0));
      queueMicrotask(() => {
        for (const chunk of chunks) stdout.write(chunk);
        stdout.end();
      });
      return child;
    },
  });
  return runSearch({ query: 'hit', max_results: 3 }, { searchBackend: 'rg' });
}

const match = (line: number, text = 'hit') =>
  JSON.stringify({ type: 'match', data: { path: { text: 'a.ts' }, line_number: line, lines: { text } } });

it('reassembles large ripgrep records across UTF-8 splits and flushes the last record once', async () => {
  const first = Buffer.from(match(1, 'hit雪' + 'x'.repeat(1024 * 1024)));
  const split = first.indexOf('雪') + 1;
  const chunks: (Buffer | string)[] = [first.subarray(0, split)];
  for (let i = split; i < first.length; i += 8192) chunks.push(first.subarray(i, i + 8192));
  chunks.push('\r', '\n\nbad', ' json\n' + match(2, 'hit\r\n') + '\n' + match(3).slice(0, 4), match(3).slice(4));
  const result = await searchChunks(chunks);
  expect(result.structuredContent).toMatchObject({
    totalMatches: 3,
    matches: [
      { path: 'a.ts', line: 1, snippet: 'hit雪' + 'x'.repeat(236) + '…' },
      { path: 'a.ts', line: 2, snippet: 'hit' },
      { path: 'a.ts', line: 3, snippet: 'hit' },
    ],
  });
});

it('stops once when a split match crosses the 500-match cap and ignores trailing output', async () => {
  const prefix = Array.from({ length: 500 }, (_, i) => match(i + 1)).join('\n');
  const result = await searchChunks([prefix + '\n' + match(501), '\n' + match(502) + '\n', match(503)]);
  expect(safeTerminate).toHaveBeenCalledTimes(1);
  expect(result.structuredContent).toMatchObject({ totalMatches: 500, overflowCapped: true });
  expect(result.structuredContent.matches.map((hit: { line: number }) => hit.line)).toEqual([1, 2, 3]);
});
