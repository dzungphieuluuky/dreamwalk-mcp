import { expect, it } from 'vitest';
import { resultFilename } from '../../pages/content/src/services/result-filename';
import { ResultArtifactStore } from '../../pages/content/src/services/result-artifacts';

it.each([
  ['pnpm build 2>&1 | tail -30', 'dw-result-013-pnpm-build.txt'],
  ['cd /repo && git diff --stat', 'dw-result-013-git-diff-stat.txt'],
  ['cargo test --workspace', 'dw-result-013-cargo-test-workspace.txt'],
  ['cat src/main.rs', 'dw-result-013-read-main-rs.txt'],
  ['rg -n "TODO" packages/', 'dw-result-013-search-todo.txt'],
  ['python train.py --epochs 100', 'dw-result-013-python-train.txt'],
  ['git status && pnpm build', 'dw-result-013-batch.txt'],
  ['TOKEN=private curl https://example.com', 'dw-result-013-bash.txt'],
])('names shell results for %s', (command, name) => {
  expect(resultFilename('desktop.start_process', '13', { command })).toBe(name);
});

it('keeps the ID, failure and extension and excludes directories and URL parameters', () => {
  expect(resultFilename('read_file', '14', { path: '/user/package.json' })).toBe('dw-result-014-read-package-json.txt');
  expect(resultFilename('browser_read', '15', { url: 'https://github.com/?token=private' })).toBe(
    'dw-result-015-browser-github-com.txt',
  );
  const name = resultFilename('x'.repeat(100), 'Ab_16', {}, true);
  expect(name).toHaveLength(64);
  expect(name).toMatch(/^dw-result-Ab_16-FAILED-x+\.txt$/);
});

it('pads numeric IDs only and keeps failure labels visible on long names', () => {
  expect(resultFilename('echo', '1')).toBe('dw-result-001-echo.txt');
  expect(resultFilename('echo', '1000')).toBe('dw-result-1000-echo.txt');
  expect(resultFilename('echo', 'A')).toBe('dw-result-A-echo.txt');
  expect(resultFilename('bash', '17', { command: 'cargo test' }, true)).toBe('dw-result-017-FAILED-cargo-test.txt');
  const name = resultFilename('sample.echo', '../' + 'x'.repeat(100), {}, true);
  expect(name).toMatch(/^dw-result-x+-FAILED-[a-z]+\.txt$/);
  expect(name.length).toBeLessThanOrEqual(64);
});

it('resolves a named attachment by filename or call ID', () => {
  const store = new ResultArtifactStore();
  store.register('13', 'dw-result-013-pnpm-build.txt', 'output');
  expect(store.getRange('dw-result-013-pnpm-build.txt')?.callId).toBe('13');
  expect(store.getRange('13')?.text).toBe('output');
});
