#!/usr/bin/env node
'use strict';

const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const requireFromHere = createRequire(__filename);

const TARGETS = {
  'linux-x64': '@dzungphieuluuky/dreamwalk-mcp-linux-x64/bin/dreamwalk-daemon',
  'linux-arm64': '@dzungphieuluuky/dreamwalk-mcp-linux-arm64/bin/dreamwalk-daemon',
  'darwin-arm64': '@dzungphieuluuky/dreamwalk-mcp-darwin-arm64/bin/dreamwalk-daemon',
  'darwin-x64': '@dzungphieuluuky/dreamwalk-mcp-darwin-x64/bin/dreamwalk-daemon',
  'win32-x64': '@dzungphieuluuky/dreamwalk-mcp-win32-x64/bin/dreamwalk-daemon.exe',
};

function resolveBinary() {
  if (process.env.DW_BIN_PATH) {
    return process.env.DW_BIN_PATH;
  }

  const key = `${process.platform}-${process.arch}`;
  const target = TARGETS[key];
  if (!target) {
    console.error(
      `dreamwalk-mcp: unsupported platform '${key}'. Supported: ${Object.keys(TARGETS).join(', ')}`
    );
    process.exit(1);
  }

  try {
    return requireFromHere.resolve(target);
  } catch {
    console.error(
      `dreamwalk-mcp: platform binary package '${target.split('/bin/')[0]}' is not installed.\n` +
        `Try reinstalling without --no-optional, or set DW_BIN_PATH to a local dreamwalk-daemon binary.`
    );
    process.exit(1);
  }
}

const bin = resolveBinary();
const child = spawn(bin, process.argv.slice(2), {
  stdio: 'inherit',
  windowsHide: false,
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (!child.killed) {
      child.kill(sig);
    }
  });
}

child.on('error', (err) => {
  console.error(`dreamwalk-mcp: failed to launch '${bin}': ${err.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  }
  process.exit(code ?? 1);
});
