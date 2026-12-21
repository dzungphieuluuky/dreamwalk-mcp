import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('creates the home config once and respects explicit config paths', () => {
  const home = mkdtempSync(join(tmpdir(), 'dreamwalk home '));
  const config = join(home, '.dreamwalk', 'config.json');
  const run = (...args: string[]) => {
    // Stop at argument validation before opening a port or starting Desktop Commander.
    const result = spawnSync(process.execPath, ['scripts/dreamwalk.mjs', ...args, '--outputTransport', 'invalid'], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: 'utf8',
      timeout: 3000,
    });
    expect(result.stderr).toContain('Argument: outputTransport');
  };
  try {
    run('--config', 'custom.json');
    run('--config=custom.json');
    expect(existsSync(config)).toBe(false);
    run();
    expect(JSON.parse(readFileSync(config, 'utf8')).mcpServers['desktop-commander'].command).toBe('npx');
    const custom = '{"mcpServers":{}}';
    writeFileSync(config, custom);
    run('--port', '4000');
    expect(readFileSync(config, 'utf8')).toBe(custom);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('summarizes list requests once each in verbose mode without exposing session or payload data', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { installTerminal } from './scripts/terminal.mjs';
    import { getLogger } from '@srbhptl39/mcp-superassistant-proxy/dist/lib/getLogger.js';
    import { McpServerManager } from '@srbhptl39/mcp-superassistant-proxy/dist/lib/mcpServerManager.js';
    installTerminal({ verbose: true });
    const logger = getLogger({ logLevel: 'info', outputTransport: 'sse' });
    const manager = new McpServerManager(logger);
    manager.servers.set('sample', { connected: true, tools: [{ name: 'private' }], resources: [] });
    for (const [id, method] of [[140, 'tools/list'], [141, 'resources/list']]) {
      const request = { jsonrpc: '2.0', id, method };
      logger.info('POST to SSE transport (session secret)');
      logger.info('SSE → Servers (session secret): ' + JSON.stringify(request));
      await manager.handleRequest(request);
      logger.info('Servers → SSE (session secret):');
    }
  `], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim().split('\n')).toEqual([
    expect.stringMatching(/RPC +#140 +tools\/list +· +1 tool +\d+ms$/),
    expect.stringMatching(/RPC +#141 +resources\/list +· +0 resources +\d+ms$/),
  ]);
  expect(result.stderr).not.toMatch(/jsonrpc|secret|private|mcp-superassistant-proxy/);
});

it('keeps terminal modes separate and hides malformed config content', () => {
  const home = mkdtempSync(join(tmpdir(), 'dreamwalk-logs-'));
  const config = join(home, 'config.json');
  const run = (...flags: string[]) =>
    spawnSync(process.execPath, ['scripts/dreamwalk.mjs', '--config', config, ...flags], {
      encoding: 'utf8',
      timeout: 5000,
    });
  try {
    writeFileSync(config, 'secret-value');
    const quiet = run('--quiet');
    expect(quiet.status).toBe(1);
    expect(quiet.stdout).toBe('');
    expect(quiet.stderr.trim().split('\n')).toHaveLength(1);
    expect(quiet.stderr).toContain('Invalid JSON');
    const verbose = run('--verbose');
    expect(verbose.stderr).toContain('DREAMWALK MCP');
    expect(verbose.stderr).toContain('host:');
    expect(verbose.stderr + quiet.stderr).not.toContain('secret-value');
    expect(run('--quiet', '--verbose').stderr).toContain('Choose either');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
