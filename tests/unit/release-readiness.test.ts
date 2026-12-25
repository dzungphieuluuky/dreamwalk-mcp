import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface VersionConsistencyResult {
  ok: boolean;
  version?: string | null;
  errors: string[];
}

interface ForbiddenDepsResult {
  ok: boolean;
  errors: string[];
}

interface WorkflowFilesResult {
  ok: boolean;
  errors: string[];
}

interface BundleSizeEntry {
  file: string;
  size?: number;
  maxBytes: number;
  ok: boolean;
}

interface BundleSizesResult {
  ok: boolean;
  results: BundleSizeEntry[];
  errors: string[];
}

interface ReleaseStepResult {
  name: string;
  ok: boolean;
  error?: string;
}

interface ReleaseCheckRunResult {
  ok: boolean;
  steps: ReleaseStepResult[];
}

type RunCommandFn = (command: string, options?: { cwd?: string; env?: Record<string, string | undefined> }) => unknown;

interface VerifyReleaseModule {
  checkVersionConsistency(rootDir: string): VersionConsistencyResult;
  checkNoForbiddenDeps(rootDir: string): ForbiddenDepsResult;
  checkWorkflowFiles(rootDir: string): WorkflowFilesResult;
  checkBundleSizes(rootDir: string): BundleSizesResult;
  runReleaseChecks(options: {
    rootDir?: string;
    mode?: 'checks-only' | 'fast' | 'full';
    runCommand?: RunCommandFn;
  }): Promise<ReleaseCheckRunResult>;
}

async function loadVerifyRelease(): Promise<VerifyReleaseModule> {
  return (await import(pathToFileURL(resolve('scripts/verify-release.mjs')).href)) as VerifyReleaseModule;
}

const VALID_BUILD_ZIP_YML = `name: Build ZIP
on:
  push:
    branches: [main]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test:rust
      - run: pnpm typecheck
      - run: pnpm exec vitest run
      - run: pnpm build:chrome
      - run: pnpm check:bundle
      - run: node scripts/verify-release.mjs --checks-only
`;

const VALID_PR_BRAVE_YML = `name: PR Brave Tests
on:
  pull_request:
  push:
    branches: [main, dev]
jobs:
  brave:
    runs-on: ubuntu-latest
    steps:
      - run: sudo apt-get install -y brave-browser
      - run: pnpm build:chrome
      - run: node_modules/.bin/playwright test --config tests/brave/playwright.config.ts
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: brave-results
          path: test-results/brave
`;

const VALID_NIGHTLY_STRESS_YML = `name: Nightly Stress
on:
  schedule:
    - cron: '0 3 * * *'
  workflow_dispatch:
    inputs:
      soak:
        type: boolean
        default: false
jobs:
  stress:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm build:chrome
      - run: DW_STRESS=1 node_modules/.bin/playwright test --config tests/brave/playwright.config.ts tests/brave/stress.spec.ts tests/brave/reliability-stress.spec.ts
      - if: inputs.soak == true
        run: DW_SOAK=1 node_modules/.bin/playwright test --config tests/brave/playwright.config.ts tests/brave/stress.spec.ts
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: nightly-results
          path: test-results/brave
`;

const tempDirs: string[] = [];

function writeFile(rootDir: string, relativePath: string, content: string | Buffer): void {
  const fullPath = join(rootDir, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function createValidRepoFixture(options: { includeDistManifest?: boolean; version?: string } = {}): string {
  const rootDir = mkdtempSync(join(tmpdir(), 'dw-release-'));
  tempDirs.push(rootDir);
  const version = options.version ?? '0.7.3';

  writeFile(
    rootDir,
    'package.json',
    JSON.stringify(
      {
        name: 'dreamwalk-mcp',
        version,
        files: ['scripts/dreamwalk.mjs', 'scripts/terminal.mjs', 'scripts/proxy'],
        dependencies: {},
        devDependencies: { vitest: '^3.2.6' },
      },
      null,
      2,
    ),
  );
  writeFile(rootDir, 'chrome-extension/package.json', JSON.stringify({ name: 'chrome-extension', version }, null, 2));
  writeFile(rootDir, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\nimporters:\n  .:\n    devDependencies: {}\n');

  if (options.includeDistManifest !== false) {
    writeFile(rootDir, 'dist/manifest.json', JSON.stringify({ name: 'Dreamwalk MCP', version }, null, 2));
  }

  writeFile(rootDir, 'dist/content/index.iife.js', Buffer.alloc(1024, 0x61));
  writeFile(rootDir, 'dist/background.js', Buffer.alloc(512, 0x62));

  writeFile(rootDir, '.github/workflows/build-zip.yml', VALID_BUILD_ZIP_YML);
  writeFile(rootDir, '.github/workflows/pr-brave.yml', VALID_PR_BRAVE_YML);
  writeFile(rootDir, '.github/workflows/nightly-stress.yml', VALID_NIGHTLY_STRESS_YML);

  return rootDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('checkVersionConsistency', () => {
  it('passes when package.json, chrome-extension/package.json, and dist/manifest.json share a valid semver', async () => {
    const { checkVersionConsistency } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture({ version: '1.2.3' });

    const result = checkVersionConsistency(rootDir);
    expect(result.ok).toBe(true);
    expect(result.version).toBe('1.2.3');
    expect(result.errors).toEqual([]);
  });

  it('passes when dist/manifest.json is absent and package versions match', async () => {
    const { checkVersionConsistency } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture({ version: '0.8.0', includeDistManifest: false });

    const result = checkVersionConsistency(rootDir);
    expect(result.ok).toBe(true);
    expect(result.version).toBe('0.8.0');
    expect(result.errors).toEqual([]);
  });

  it('fails when chrome-extension/package.json version mismatches package.json', async () => {
    const { checkVersionConsistency } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture({ version: '0.7.3' });
    writeFile(rootDir, 'chrome-extension/package.json', JSON.stringify({ name: 'chrome-extension', version: '0.7.4' }));

    const result = checkVersionConsistency(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/chrome-extension|mismatch|version/i);
  });

  it('fails when dist/manifest.json version mismatches package.json', async () => {
    const { checkVersionConsistency } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture({ version: '0.7.3' });
    writeFile(rootDir, 'dist/manifest.json', JSON.stringify({ name: 'Dreamwalk MCP', version: '0.6.0' }));

    const result = checkVersionConsistency(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/manifest|mismatch|version/i);
  });

  it('fails when version is not valid semver', async () => {
    const { checkVersionConsistency } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture({ version: 'not-semver' });

    const result = checkVersionConsistency(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/semver|invalid|version/i);
  });
});

describe('checkNoForbiddenDeps', () => {
  it('passes for a clean repo fixture', async () => {
    const { checkNoForbiddenDeps } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();

    const result = checkNoForbiddenDeps(rootDir);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('fails when forbidden proxy package appears in package.json dependencies', async () => {
    const { checkNoForbiddenDeps } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    writeFile(
      rootDir,
      'package.json',
      JSON.stringify({
        name: 'dreamwalk-mcp',
        version: '0.7.3',
        files: ['scripts/dreamwalk.mjs', 'scripts/terminal.mjs', 'scripts/proxy'],
        dependencies: { '@srbhptl39/mcp-superassistant-proxy': '1.0.0' },
        devDependencies: {},
      }),
    );

    const result = checkNoForbiddenDeps(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('@srbhptl39/mcp-superassistant-proxy');
  });

  it('fails when forbidden proxy package appears in package.json devDependencies', async () => {
    const { checkNoForbiddenDeps } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    writeFile(
      rootDir,
      'package.json',
      JSON.stringify({
        name: 'dreamwalk-mcp',
        version: '0.7.3',
        files: ['scripts/dreamwalk.mjs', 'scripts/terminal.mjs', 'scripts/proxy'],
        dependencies: {},
        devDependencies: { '@srbhptl39/mcp-superassistant-proxy': '1.0.0' },
      }),
    );

    const result = checkNoForbiddenDeps(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('@srbhptl39/mcp-superassistant-proxy');
  });

  it('fails when forbidden proxy package appears in pnpm-lock.yaml', async () => {
    const { checkNoForbiddenDeps } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    writeFile(
      rootDir,
      'pnpm-lock.yaml',
      "lockfileVersion: 9.0\npackages:\n  '@srbhptl39/mcp-superassistant-proxy@1.0.0': {}\n",
    );

    const result = checkNoForbiddenDeps(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('@srbhptl39/mcp-superassistant-proxy');
  });

  it('fails when scripts/proxy is missing from package.json#files', async () => {
    const { checkNoForbiddenDeps } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    writeFile(
      rootDir,
      'package.json',
      JSON.stringify({
        name: 'dreamwalk-mcp',
        version: '0.7.3',
        files: ['scripts/dreamwalk.mjs', 'scripts/terminal.mjs'],
        dependencies: {},
        devDependencies: {},
      }),
    );

    const result = checkNoForbiddenDeps(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('scripts/proxy');
  });
});

describe('checkWorkflowFiles', () => {
  it('passes when build-zip.yml, pr-brave.yml, and nightly-stress.yml meet all requirements', async () => {
    const { checkWorkflowFiles } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();

    const result = checkWorkflowFiles(rootDir);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('fails when pr-brave.yml is missing', async () => {
    const { checkWorkflowFiles } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    rmSync(join(rootDir, '.github/workflows/pr-brave.yml'));

    const result = checkWorkflowFiles(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('pr-brave.yml');
  });

  it('fails when nightly-stress.yml is missing', async () => {
    const { checkWorkflowFiles } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    rmSync(join(rootDir, '.github/workflows/nightly-stress.yml'));

    const result = checkWorkflowFiles(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('nightly-stress.yml');
  });

  it('fails when build-zip.yml is missing test:rust', async () => {
    const { checkWorkflowFiles } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    writeFile(rootDir, '.github/workflows/build-zip.yml', VALID_BUILD_ZIP_YML.replace('pnpm test:rust', 'echo skip'));

    const result = checkWorkflowFiles(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/test:rust/);
  });

  it('fails when build-zip.yml is missing verify-release.mjs --checks-only', async () => {
    const { checkWorkflowFiles } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    writeFile(
      rootDir,
      '.github/workflows/build-zip.yml',
      VALID_BUILD_ZIP_YML.replace('verify-release.mjs --checks-only', 'echo skip'),
    );

    const result = checkWorkflowFiles(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/verify-release\.mjs --checks-only/);
  });

  it('fails when nightly-stress.yml is missing DW_STRESS', async () => {
    const { checkWorkflowFiles } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    writeFile(
      rootDir,
      '.github/workflows/nightly-stress.yml',
      VALID_NIGHTLY_STRESS_YML.replace('DW_STRESS=1', 'echo skip'),
    );

    const result = checkWorkflowFiles(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/DW_STRESS/);
  });

  it('fails when pr-brave.yml is missing brave-browser or tests/brave/playwright.config.ts', async () => {
    const { checkWorkflowFiles } = await loadVerifyRelease();
    const rootDirNoBrave = createValidRepoFixture();
    writeFile(
      rootDirNoBrave,
      '.github/workflows/pr-brave.yml',
      VALID_PR_BRAVE_YML.replace('brave-browser', 'chromium'),
    );
    const missingBrave = checkWorkflowFiles(rootDirNoBrave);
    expect(missingBrave.ok).toBe(false);
    expect(missingBrave.errors.join(' ')).toMatch(/brave-browser/);

    const rootDirNoConfig = createValidRepoFixture();
    writeFile(
      rootDirNoConfig,
      '.github/workflows/pr-brave.yml',
      VALID_PR_BRAVE_YML.replace('tests/brave/playwright.config.ts', 'playwright.config.ts'),
    );
    const missingConfig = checkWorkflowFiles(rootDirNoConfig);
    expect(missingConfig.ok).toBe(false);
    expect(missingConfig.errors.join(' ')).toMatch(/tests\/brave\/playwright\.config\.ts/);
  });
});

describe('checkBundleSizes', () => {
  it('passes when content and background bundles are within budget', async () => {
    const { checkBundleSizes } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();

    const result = checkBundleSizes(rootDir);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.results).toHaveLength(2);
  });

  it('fails when a bundle exceeds its budget', async () => {
    const { checkBundleSizes } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    writeFile(rootDir, 'dist/background.js', Buffer.alloc(780_001, 0x62));

    const result = checkBundleSizes(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/background\.js|budget|over/i);
  });

  it('fails when a bundle file is missing', async () => {
    const { checkBundleSizes } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();
    rmSync(join(rootDir, 'dist/content/index.iife.js'));

    const result = checkBundleSizes(rootDir);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/index\.iife\.js|missing/i);
  });
});

describe('runReleaseChecks', () => {
  it('passes in checks-only mode on a valid fixture and fails on an invalid fixture', async () => {
    const { runReleaseChecks } = await loadVerifyRelease();
    const validRoot = createValidRepoFixture();
    const validResult = await runReleaseChecks({ rootDir: validRoot, mode: 'checks-only' });
    expect(validResult.ok).toBe(true);
    expect(validResult.steps.length).toBeGreaterThanOrEqual(4);
    expect(validResult.steps.every(step => step.ok)).toBe(true);

    const invalidRoot = createValidRepoFixture();
    rmSync(join(invalidRoot, '.github/workflows/pr-brave.yml'));
    const invalidResult = await runReleaseChecks({ rootDir: invalidRoot, mode: 'checks-only' });
    expect(invalidResult.ok).toBe(false);
    expect(invalidResult.steps.some(step => !step.ok)).toBe(true);
  });

  it('runs expected commands in fast mode and stops cleanly on failure', async () => {
    const { runReleaseChecks } = await loadVerifyRelease();
    const rootDir = createValidRepoFixture();

    const executed: string[] = [];
    const runCommand = vi.fn((command: string) => {
      executed.push(command);
      return { ok: true, status: 0 };
    });

    const okResult = await runReleaseChecks({ rootDir, mode: 'fast', runCommand });
    expect(okResult.ok).toBe(true);
    const combined = executed.join('\n');
    expect(combined).toContain('pnpm test:rust');
    expect(combined).toContain('pnpm typecheck');
    expect(combined).toContain('vitest run');
    expect(combined).toContain('pnpm build:chrome');

    const failExecuted: string[] = [];
    const failingRunCommand = vi.fn((command: string) => {
      failExecuted.push(command);
      if (command.includes('typecheck')) {
        throw new Error('typecheck failed');
      }
      return { ok: true, status: 0 };
    });

    const failResult = await runReleaseChecks({ rootDir, mode: 'fast', runCommand: failingRunCommand });
    expect(failResult.ok).toBe(false);
    expect(failExecuted.some(cmd => cmd.includes('typecheck'))).toBe(true);
    expect(failExecuted.some(cmd => cmd.includes('build:chrome'))).toBe(false);
    expect(failResult.steps.some(step => !step.ok)).toBe(true);
  });
});

interface ReleaseNotesModule {
  extractChangelogSection(changelogText: string, tag: string): string | null;
  formatQuickStart(tag: string): string;
  formatReleaseNotes(tag: string, changelogText: string): string | null;
}

async function loadReleaseNotes(): Promise<ReleaseNotesModule> {
  return (await import(pathToFileURL(resolve('scripts/release-notes.mjs')).href)) as ReleaseNotesModule;
}

describe('release-notes', () => {
  it('extracts v0.9.3 and v0.9.4 from CHANGELOG.md with matching archive names', async () => {
    const { formatReleaseNotes } = await loadReleaseNotes();
    const changelog = readFileSync(resolve('CHANGELOG.md'), 'utf8');

    for (const tag of ['v0.9.3', 'v0.9.4']) {
      const notes = formatReleaseNotes(tag, changelog);
      expect(notes).not.toBeNull();
      expect(notes).toContain('## Highlights\n\n');
      expect(notes).toContain('## Quick start\n\n');
      expect(notes).toContain(`dreamwalk-mcp-${tag}-chrome.zip`);
      expect(notes).toContain(`dreamwalk-mcp-${tag}-firefox.xpi`);
      expect(notes!.endsWith('\n')).toBe(true);
    }

    expect(formatReleaseNotes('v0.9.3', changelog)).toContain('Liquid Glass UI integration');
    expect(formatReleaseNotes('v0.9.4', changelog)).toContain('Google AI Mode auto-submit');
  });

  it('handles CRLF, enforces version boundaries, and returns null for unknown tags', async () => {
    const { extractChangelogSection, formatReleaseNotes } = await loadReleaseNotes();
    const changelog = [
      '# Changelog',
      '',
      '## v0.9.40 (2026-12-30)',
      '',
      '- Later minor patch.',
      '',
      '## v0.9.4-rc.1 (2026-12-24)',
      '',
      '- Pre-release note.',
      '',
      '## v0.9.4 (2026-12-25)',
      '',
      '- Exact release note.',
      '',
      '## v0.9.3 (2026-12-25)',
      '',
      '- Previous note.',
    ].join('\r\n');

    expect(extractChangelogSection(changelog, 'v0.9.4')).toBe('- Exact release note.');
    expect(extractChangelogSection(changelog, '0.9.4-rc.1')).toBe('- Pre-release note.');
    expect(extractChangelogSection(changelog, 'v0.9.9')).toBeNull();
    expect(formatReleaseNotes('v0.9.9', changelog)).toBeNull();
  });
});

describe('release workflow', () => {
  it('triggers on version tags and publishes both archives with release notes', () => {
    const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');

    expect(workflow).toMatch(/\bpush\s*:/);
    expect(workflow).toMatch(/\btags\s*:/);
    expect(workflow).toContain('contents: write');
    expect(workflow).toContain('pnpm zip:firefox');
    expect(workflow).toContain('pnpm zip');
    expect(workflow).toContain('scripts/release-notes.mjs');
    expect(workflow).toContain('gh release create');
  });
});
