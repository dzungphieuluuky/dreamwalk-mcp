#!/usr/bin/env node
/**
 * Generates or verifies zero-dependency JSON schema artifacts from the
 * TypeBox authoring modules under packages/core-protocol/src/schemas/.
 *
 * Usage:
 *   node scripts/sync-tool-schemas.mjs --write
 *   node scripts/sync-tool-schemas.mjs --check  (default)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GATE_TARGET = 'scripts/proxy/tool-args-gate.mjs';
const JOB_REGISTRY_TARGET = 'scripts/proxy/job-registry.mjs';

const TARGETS = [
  'scripts/proxy/builtin-schemas.json',
  'packages/core-protocol/src/schemas/generated/envelope-keys.json',
  'packages/core-protocol/src/schemas/generated/browser-schemas.json',
  'packages/core-protocol/src/schemas/generated/meta-schemas.json',
  GATE_TARGET,
  JOB_REGISTRY_TARGET,
];

function serializeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function buildExpectedArtifacts() {
  const entry = `
    import { BUILTIN_TOOL_SCHEMAS, deriveBuiltinEnvelopeKeys } from './packages/core-protocol/src/schemas/builtin-tools.ts';
    import { READ_BROWSER_TOOL_SCHEMAS, ACT_BROWSER_TOOL_SCHEMAS } from './packages/core-protocol/src/schemas/browser-tools.ts';
    import { META_TOOL_SCHEMAS } from './packages/core-protocol/src/schemas/meta-tools.ts';

    process.stdout.write(JSON.stringify({
      'scripts/proxy/builtin-schemas.json': BUILTIN_TOOL_SCHEMAS,
      'packages/core-protocol/src/schemas/generated/envelope-keys.json': deriveBuiltinEnvelopeKeys(),
      'packages/core-protocol/src/schemas/generated/browser-schemas.json': {
        read: READ_BROWSER_TOOL_SCHEMAS,
        act: ACT_BROWSER_TOOL_SCHEMAS,
      },
      'packages/core-protocol/src/schemas/generated/meta-schemas.json': META_TOOL_SCHEMAS,
    }));
  `;

  const result = esbuild.buildSync({
    stdin: {
      contents: entry,
      resolveDir: ROOT,
      sourcefile: 'sync-tool-schemas-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });

  const code = result.outputFiles[0]?.text ?? '';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-sync-schemas-'));
  const tmpFile = path.join(tmpDir, 'bundle.mjs');
  try {
    fs.writeFileSync(tmpFile, code, 'utf8');
    const stdout = execFileSync(process.execPath, [tmpFile], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout);
    const gateBundle = esbuild.buildSync({
      entryPoints: [path.join(ROOT, 'packages/core-protocol/src/tool-args.ts')],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      minify: false,
      banner: {
        js: '// Generated from packages/core-protocol/src/tool-args.ts via pnpm sync:schemas — do not edit directly.\n',
      },
      write: false,
    });
    const jobRegistryBundle = esbuild.buildSync({
      entryPoints: [path.join(ROOT, 'packages/core-protocol/src/job-registry.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      minify: false,
      banner: {
        js: '// Generated from packages/core-protocol/src/job-registry.ts via pnpm sync:schemas — do not edit directly.\n',
      },
      write: false,
    });
    const out = Object.fromEntries(
      TARGETS.filter(rel => rel !== GATE_TARGET && rel !== JOB_REGISTRY_TARGET).map(rel => [
        rel,
        serializeJson(parsed[rel]),
      ]),
    );
    out[GATE_TARGET] = gateBundle.outputFiles[0]?.text ?? '';
    out[JOB_REGISTRY_TARGET] = jobRegistryBundle.outputFiles[0]?.text ?? '';
    return out;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function writeToolSchemas() {
  const expected = buildExpectedArtifacts();
  const written = [];
  for (const rel of TARGETS) {
    const abs = path.join(ROOT, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, expected[rel], 'utf8');
    written.push(rel);
  }
  return written;
}

export function runSchemaSyncCheck() {
  const expected = buildExpectedArtifacts();
  const errors = [];
  const summary = [];

  for (const rel of TARGETS) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      errors.push(`${rel}: missing generated artifact (run pnpm sync:schemas)`);
      summary.push(`${rel}: missing`);
      continue;
    }
    const actual = fs.readFileSync(abs, 'utf8');
    if (actual !== expected[rel]) {
      errors.push(`${rel}: out of sync with TypeBox source (run pnpm sync:schemas)`);
      summary.push(`${rel}: drifted`);
    } else {
      summary.push(`${rel}: ok (${Buffer.byteLength(actual, 'utf8')} B)`);
    }
  }

  return { ok: errors.length === 0, errors, files: [...TARGETS], summary };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv.includes('--write') ? 'write' : 'check';
  if (mode === 'write') {
    const files = writeToolSchemas();
    for (const rel of files) console.log(`[sync:schemas] wrote ${rel}`);
    process.exit(0);
  }

  const res = runSchemaSyncCheck();
  for (const line of res.summary) console.log(`[check:schemas] ${line}`);
  if (!res.ok) {
    console.error('[check:schemas] FAILED:');
    for (const err of res.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log('[check:schemas] OK — all generated tool schemas match TypeBox sources');
}
