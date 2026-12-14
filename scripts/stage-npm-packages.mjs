#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRAPPER_PKG_PATH = path.join(ROOT, 'npm', 'dreamwalk-mcp', 'package.json');
const REPO_URL = 'https://github.com/dzungphieuluuky/dreamwalk-mcp.git';

const PLATFORMS = {
  'linux-x64': { os: 'linux', cpu: 'x64', ext: '' },
  'linux-arm64': { os: 'linux', cpu: 'arm64', ext: '' },
  'darwin-arm64': { os: 'darwin', cpu: 'arm64', ext: '' },
  'darwin-x64': { os: 'darwin', cpu: 'x64', ext: '' },
  'win32-x64': { os: 'win32', cpu: 'x64', ext: '.exe' },
};

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version') opts.version = argv[++i];
    else if (arg === '--artifacts-dir') opts.artifactsDir = argv[++i];
    else if (arg === '--local-bin') opts.localBin = argv[++i];
    else if (arg === '--target') opts.target = argv[++i];
    else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.version) throw new Error('--version <semver> is required');
  if (!opts.artifactsDir && !(opts.localBin && opts.target)) {
    throw new Error('Provide either --artifacts-dir <dir> or --local-bin <path> --target <key>');
  }
  return opts;
}

function stagePlatform(key, srcBin, version) {
  const meta = PLATFORMS[key];
  if (!meta) {
    throw new Error(`Unsupported target '${key}'. Expected one of: ${Object.keys(PLATFORMS).join(', ')}`);
  }
  if (!fs.existsSync(srcBin)) {
    throw new Error(`Binary not found: ${srcBin}`);
  }

  const pkgDir = path.join(ROOT, 'npm', 'platforms', key);
  const binDir = path.join(pkgDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const destBin = path.join(binDir, `dreamwalk-daemon${meta.ext}`);
  fs.copyFileSync(srcBin, destBin);
  if (meta.os !== 'win32') {
    fs.chmodSync(destBin, 0o755);
  }

  const pkgJson = {
    name: `@dzungphieuluuky/dreamwalk-mcp-${key}`,
    version,
    description: `Platform binary for @dzungphieuluuky/dreamwalk-mcp (${key})`,
    license: 'MIT',
    repository: { type: 'git', url: REPO_URL },
    os: [meta.os],
    cpu: [meta.cpu],
    files: ['bin/'],
  };
  fs.writeFileSync(path.join(pkgDir, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`);
  console.log(`staged ${pkgJson.name}@${version} -> ${path.relative(ROOT, destBin)}`);
}

const opts = parseCli(process.argv.slice(2));

if (opts.artifactsDir) {
  for (const [key, meta] of Object.entries(PLATFORMS)) {
    const src = path.join(opts.artifactsDir, `dreamwalk-daemon-${key}${meta.ext}`);
    stagePlatform(key, src, opts.version);
  }
} else {
  stagePlatform(opts.target, path.resolve(opts.localBin), opts.version);
}

const wrapperPkg = JSON.parse(fs.readFileSync(WRAPPER_PKG_PATH, 'utf8'));
wrapperPkg.version = opts.version;
for (const dep of Object.keys(wrapperPkg.optionalDependencies ?? {})) {
  wrapperPkg.optionalDependencies[dep] = opts.version;
}
fs.writeFileSync(WRAPPER_PKG_PATH, `${JSON.stringify(wrapperPkg, null, 2)}\n`);
console.log(`updated ${wrapperPkg.name} -> ${opts.version}`);
