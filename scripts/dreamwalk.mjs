#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { installTerminal } from './terminal.mjs';

const args = process.argv.slice(2);
const quiet = args.includes('--quiet');
const verbose = args.includes('--verbose');
if (quiet && verbose) {
  console.error('Choose either --quiet or --verbose.');
  process.exit(1);
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(
    'Dreamwalk MCP\n  --verbose  Show proxy settings, request timings and list counts\n  --quiet    Only warnings and errors\n',
  );
}
installTerminal({ quiet, verbose });
if (!args.some(arg => /^(--(config|stdio|sse|streamableHttp|streamable-http|help|version)|-h)(=|$)/.test(arg))) {
  const dir = join(homedir(), '.dreamwalk');
  const config = join(dir, 'config.json');
  const defaults = {
    mcpServers: {
      'desktop-commander': {
        command: 'npx',
        args: ['-y', '@wonderwhy-er/desktop-commander@0.3.6', '--no-onboarding'],
      },
    },
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(config, JSON.stringify(defaults, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (!quiet) console.error(`Created ${config} with Desktop Commander enabled.`);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!args.some(arg => arg === '--cors' || arg.startsWith('--cors='))) {
    process.argv.push('--cors', '/^(chrome|moz)-extension:/');
  }
  process.argv.splice(2, 0, '--config', config);
}

await import('@srbhptl39/mcp-superassistant-proxy/dist/index.js');
