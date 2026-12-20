#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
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
    console.error(`Created ${config} with Desktop Commander enabled.`);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!args.some(arg => arg === '--cors' || arg.startsWith('--cors='))) {
    process.argv.push('--cors', '/^(chrome|moz)-extension:/');
  }
  process.argv.splice(2, 0, '--config', config);
}

await import('@srbhptl39/mcp-superassistant-proxy/dist/index.js');
