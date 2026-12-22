#!/usr/bin/env node
/**
 * Release-readiness verification gate.
 * Pure Node 22+ ESM with zero external dependencies.
 *
 * Usage:
 *   node scripts/verify-release.mjs [--checks-only | --fast]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const FORBIDDEN_DEP = '@srbhptl39/mcp-superassistant-proxy';
const REQUIRED_PACKAGE_FILES = ['scripts/dreamwalk.mjs', 'scripts/terminal.mjs', 'scripts/proxy'];
const BUNDLE_BUDGETS = [
  { file: 'dist/content/index.iife.js', maxBytes: 1_350_000 },
  { file: 'dist/background.js', maxBytes: 780_000 },
];

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

export function checkVersionConsistency(rootDir = DEFAULT_ROOT) {
  const errors = [];
  const rootPkgPath = join(rootDir, 'package.json');
  const extPkgPath = join(rootDir, 'chrome-extension/package.json');
  const manifestPath = join(rootDir, 'dist/manifest.json');

  let rootVersion = null;
  try {
    rootVersion = readJson(rootPkgPath).version ?? null;
  } catch (err) {
    errors.push(`Failed to read package.json: ${err.message}`);
  }

  if (typeof rootVersion !== 'string' || !SEMVER_RE.test(rootVersion)) {
    errors.push(`Invalid semver version in package.json: ${String(rootVersion)}`);
  }

  try {
    const extVersion = readJson(extPkgPath).version;
    if (typeof extVersion !== 'string' || !SEMVER_RE.test(extVersion)) {
      errors.push(`Invalid semver version in chrome-extension/package.json: ${String(extVersion)}`);
    } else if (rootVersion && extVersion !== rootVersion) {
      errors.push(`Version mismatch: chrome-extension/package.json (${extVersion}) !== package.json (${rootVersion})`);
    }
  } catch (err) {
    errors.push(`Failed to read chrome-extension/package.json: ${err.message}`);
  }

  if (existsSync(manifestPath)) {
    try {
      const manifestVersion = readJson(manifestPath).version;
      if (typeof manifestVersion !== 'string' || !SEMVER_RE.test(manifestVersion)) {
        errors.push(`Invalid semver version in dist/manifest.json: ${String(manifestVersion)}`);
      } else if (rootVersion && manifestVersion !== rootVersion) {
        errors.push(`Version mismatch: dist/manifest.json (${manifestVersion}) !== package.json (${rootVersion})`);
      }
    } catch (err) {
      errors.push(`Failed to read dist/manifest.json: ${err.message}`);
    }
  }

  return { ok: errors.length === 0, version: rootVersion, errors };
}

export function checkNoForbiddenDeps(rootDir = DEFAULT_ROOT) {
  const errors = [];
  const pkgPath = join(rootDir, 'package.json');
  const lockPath = join(rootDir, 'pnpm-lock.yaml');

  let pkg;
  try {
    pkg = readJson(pkgPath);
  } catch (err) {
    errors.push(`Failed to read package.json: ${err.message}`);
    return { ok: false, errors };
  }

  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg[field];
    if (deps && typeof deps === 'object' && FORBIDDEN_DEP in deps) {
      errors.push(`Forbidden dependency ${FORBIDDEN_DEP} found in package.json#${field}`);
    }
  }

  const files = Array.isArray(pkg.files) ? pkg.files : [];
  for (const required of REQUIRED_PACKAGE_FILES) {
    if (!files.includes(required)) {
      errors.push(`package.json#files is missing required entry: ${required}`);
    }
  }

  if (existsSync(lockPath)) {
    try {
      const lockContent = readFileSync(lockPath, 'utf8');
      if (lockContent.includes(FORBIDDEN_DEP)) {
        errors.push(`Forbidden dependency ${FORBIDDEN_DEP} found in pnpm-lock.yaml`);
      }
    } catch (err) {
      errors.push(`Failed to read pnpm-lock.yaml: ${err.message}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

const WORKFLOW_REQUIREMENTS = [
  {
    file: '.github/workflows/build-zip.yml',
    checks: [
      { label: 'pnpm test:rust', match: text => text.includes('pnpm test:rust') },
      { label: 'pnpm typecheck', match: text => text.includes('pnpm typecheck') },
      { label: 'pnpm exec vitest run', match: text => text.includes('pnpm exec vitest run') },
      { label: 'pnpm build:chrome', match: text => text.includes('pnpm build:chrome') },
      { label: 'pnpm check:bundle', match: text => text.includes('pnpm check:bundle') },
      { label: 'verify-release.mjs --checks-only', match: text => text.includes('verify-release.mjs --checks-only') },
    ],
  },
  {
    file: '.github/workflows/pr-brave.yml',
    checks: [
      { label: 'pull_request trigger', match: text => /\bpull_request\s*:/.test(text) },
      { label: 'push trigger', match: text => /\bpush\s*:/.test(text) },
      { label: 'brave-browser install', match: text => text.includes('brave-browser') },
      { label: 'pnpm build:chrome', match: text => text.includes('pnpm build:chrome') },
      {
        label: 'tests/brave/playwright.config.ts',
        match: text => text.includes('tests/brave/playwright.config.ts'),
      },
      { label: 'test-results/brave artifact upload', match: text => text.includes('test-results/brave') },
    ],
  },
  {
    file: '.github/workflows/nightly-stress.yml',
    checks: [
      { label: 'schedule trigger', match: text => /\bschedule\s*:/.test(text) },
      { label: 'cron expression', match: text => /\bcron\s*:/.test(text) },
      { label: 'workflow_dispatch trigger', match: text => /\bworkflow_dispatch\s*:/.test(text) },
      { label: 'DW_STRESS', match: text => text.includes('DW_STRESS') },
      { label: 'tests/brave/stress.spec.ts', match: text => text.includes('tests/brave/stress.spec.ts') },
      {
        label: 'tests/brave/reliability-stress.spec.ts',
        match: text => text.includes('tests/brave/reliability-stress.spec.ts'),
      },
      { label: 'optional DW_SOAK', match: text => text.includes('soak') && text.includes('DW_SOAK') },
      { label: 'test-results/brave artifact upload', match: text => text.includes('test-results/brave') },
    ],
  },
];

export function checkWorkflowFiles(rootDir = DEFAULT_ROOT) {
  const errors = [];

  for (const spec of WORKFLOW_REQUIREMENTS) {
    const filePath = join(rootDir, spec.file);
    if (!existsSync(filePath)) {
      errors.push(`Missing workflow file: ${spec.file}`);
      continue;
    }

    let content;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch (err) {
      errors.push(`Failed to read ${spec.file}: ${err.message}`);
      continue;
    }

    for (const check of spec.checks) {
      if (!check.match(content)) {
        errors.push(`${spec.file} is missing required check: ${check.label}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function checkBundleSizes(rootDir = DEFAULT_ROOT) {
  const errors = [];
  const results = [];

  for (const { file, maxBytes } of BUNDLE_BUDGETS) {
    const filePath = join(rootDir, file);
    let size;
    try {
      size = statSync(filePath).size;
    } catch {
      errors.push(`MISSING ${file} — build first (pnpm build:chrome)`);
      results.push({ file, maxBytes, ok: false });
      continue;
    }

    const ok = size <= maxBytes;
    results.push({ file, size, maxBytes, ok });
    if (!ok) {
      errors.push(`OVER budget: ${file} is ${size} B (budget ${maxBytes} B)`);
    }
  }

  return { ok: errors.length === 0, results, errors };
}

function defaultRunCommand(command, options = {}) {
  const result = spawnSync(command, {
    cwd: options.cwd ?? DEFAULT_ROOT,
    env: options.env ?? process.env,
    shell: true,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  const status = result.status ?? 1;
  return { ok: status === 0, status };
}

function isCommandFailure(outcome) {
  if (!outcome || typeof outcome !== 'object') return false;
  if (outcome.ok === false) return true;
  if (typeof outcome.status === 'number' && outcome.status !== 0) return true;
  if (typeof outcome.code === 'number' && outcome.code !== 0) return true;
  return false;
}

export async function runReleaseChecks({ rootDir = DEFAULT_ROOT, mode = 'full', runCommand = defaultRunCommand } = {}) {
  const steps = [];

  const recordSync = (name, result) => {
    steps.push({
      name,
      ok: result.ok,
      ...(result.ok ? {} : { error: result.errors.join('; ') }),
    });
    return result.ok;
  };

  const versionOk = recordSync('version-consistency', checkVersionConsistency(rootDir));
  const depsOk = recordSync('no-forbidden-deps', checkNoForbiddenDeps(rootDir));
  const workflowsOk = recordSync('workflow-files', checkWorkflowFiles(rootDir));

  if (mode === 'checks-only') {
    const bundleOk = recordSync('bundle-sizes', checkBundleSizes(rootDir));
    return { ok: versionOk && depsOk && workflowsOk && bundleOk, steps };
  }

  if (!versionOk || !depsOk || !workflowsOk) {
    return { ok: false, steps };
  }

  const fastCommands = ['pnpm test:rust', 'pnpm typecheck', 'pnpm exec vitest run', 'pnpm build:chrome'];
  const fullCommands = [
    ...fastCommands,
    'pnpm exec playwright test',
    'pnpm exec playwright test --config tests/brave/playwright.config.ts',
    'DW_STRESS=1 pnpm exec playwright test --config tests/brave/playwright.config.ts tests/brave/stress.spec.ts tests/brave/reliability-stress.spec.ts',
  ];

  const commands = mode === 'fast' ? fastCommands : fullCommands;

  for (const command of commands) {
    try {
      const outcome = await runCommand(command, { cwd: rootDir, env: process.env });
      if (isCommandFailure(outcome)) {
        const status = outcome.status ?? outcome.code ?? 'non-zero';
        steps.push({ name: command, ok: false, error: `Command failed with status ${status}` });
        return { ok: false, steps };
      }
      steps.push({ name: command, ok: true });
    } catch (err) {
      steps.push({ name: command, ok: false, error: err instanceof Error ? err.message : String(err) });
      return { ok: false, steps };
    }

    if (command === 'pnpm build:chrome') {
      const bundleOk = recordSync('bundle-sizes', checkBundleSizes(rootDir));
      if (!bundleOk) {
        return { ok: false, steps };
      }
    }
  }

  return { ok: true, steps };
}

function parseMode(argv) {
  if (argv.includes('--checks-only')) return 'checks-only';
  if (argv.includes('--fast')) return 'fast';
  return 'full';
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = parseMode(process.argv.slice(2));
  const result = await runReleaseChecks({ rootDir: DEFAULT_ROOT, mode });
  for (const step of result.steps) {
    const label = step.ok ? 'PASS' : 'FAIL';
    const detail = step.error ? ` — ${step.error}` : '';
    console.log(`${label} ${step.name}${detail}`);
  }
  process.exit(result.ok ? 0 : 1);
}
