import { expect, it } from 'vitest';
import { resultFilename } from '../../pages/content/src/services/result-filename';
import { ResultArtifactStore } from '../../pages/content/src/services/result-artifacts';

it.each([
  ['pnpm build 2>&1 | tail -30', 'bash-pnpm-build-13.txt'],
  ['cd /repo && git diff --stat', 'bash-git-diff-stat-13.txt'],
  ['cargo test --workspace', 'bash-cargo-test-workspace-13.txt'],
  ['cat src/main.rs', 'bash-read-main-rs-13.txt'],
  ['rg -n "TODO" packages/', 'bash-search-todo-13.txt'],
  ['python train.py --epochs 100', 'bash-python-train-13.txt'],
  ['git status && pnpm build', 'bash-batch-13.txt'],
  ['TOKEN=private curl https://example.com', 'bash-13.txt'],
])('names shell results for %s', (command, name) => {
  expect(resultFilename('desktop.start_process', '13', { command })).toBe(name);
});

it('keeps the ID, failure and extension and excludes directories and URL parameters', () => {
  expect(resultFilename('read_file', '14', { path: '/user/package.json' })).toBe('read-file-package-json-14.txt');
  expect(resultFilename('browser_read', '15', { url: 'https://github.com/?token=private' })).toBe('browser-read-github-com-15.txt');
  const name = resultFilename('x'.repeat(100), 'Ab_16', {}, true);
  expect(name).toHaveLength(64);
  expect(name).toMatch(/-failed-Ab_16\.txt$/);
});

it('resolves a named attachment by filename or call ID', () => {
  const store = new ResultArtifactStore();
  store.register('13', 'bash-pnpm-build-13.txt', 'output');
  expect(store.getRange('bash-pnpm-build-13.txt')?.callId).toBe('13');
  expect(store.getRange('13')?.text).toBe('output');
});
