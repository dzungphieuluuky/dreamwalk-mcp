import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';

it('serves built-ins while a slow upstream starts, then exposes its tools', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dreamwalk-start-'));
  const config = join(home, 'config.json');
  const args = ['-e', "setTimeout(() => import('./tests/brave/server.mjs'), 2000)", 'fixture', home];
  writeFileSync(config, JSON.stringify({ mcpServers: { slow: { command: process.execPath, args } } }));
  const start = performance.now();
  const child = spawn(process.execPath, ['scripts/dreamwalk.mjs', '--config', config, '--no-rtk', '--port', '0'], {
    env: { ...process.env, DREAMWALK_TOKEN: '', NO_COLOR: '1' },
  });
  const closed = once(child, 'close');
  let logs = '';
  child.stderr.on('data', chunk => {
    logs += chunk;
  });
  try {
    await vi.waitFor(() => expect(logs).toContain('Listening on'), { timeout: 5000 });
    const origin = logs.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/)![1];
    const list = async (params = {}) => {
      const res = await fetch(origin + '/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params }),
      });
      return (await res.json()).result;
    };
    const early = await list();
    expect(early.tools).toContainEqual(expect.objectContaining({ name: 'dreamwalk.run' }));
    expect(performance.now() - start).toBeLessThan(2000);
    await vi.waitFor(
      async () => {
        expect((await list({ cursor: 'deferred' })).tools).toContainEqual(
          expect.objectContaining({ name: 'slow.echo' }),
        );
      },
      { timeout: 5000 },
    );
  } finally {
    child.kill();
    await closed;
    rmSync(home, { recursive: true, force: true });
  }
}, 12000);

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
    const autoConfig = JSON.parse(readFileSync(config, 'utf8'));
    expect(autoConfig).toEqual({ builtinTools: true, mcpServers: {} });
    expect(readFileSync(config, 'utf8')).not.toContain('desktop-commander');
    expect(readFileSync(config, 'utf8')).not.toContain('npx');
    const help = spawnSync(process.execPath, ['scripts/dreamwalk.mjs', '--help'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    expect(help.stdout + help.stderr).toContain('--no-builtin');
    expect(help.stdout + help.stderr).toContain('--no-rtk');
    const custom = '{"mcpServers":{}}';
    writeFileSync(config, custom);
    run('--port', '4000');
    expect(readFileSync(config, 'utf8')).toBe(custom);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it('summarizes list requests once each in verbose mode without exposing session or payload data', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { createTerminal } from './scripts/terminal.mjs';
    import { DreamwalkServerManager } from './scripts/proxy/server-manager.mjs';
    const logger = createTerminal({ verbose: true });
    const manager = new DreamwalkServerManager({ logger });
    manager.servers.set('sample', { connected: true, tools: [{ name: 'private' }], resources: [] });
    for (const [id, method] of [[140, 'tools/list'], [141, 'resources/list']]) {
      const request = { jsonrpc: '2.0', id, method };
      logger.info('POST to SSE transport (session secret)');
      logger.info('SSE → Servers (session secret): ' + JSON.stringify(request));
      await manager.handleRequest(request);
      logger.info('Servers → SSE (session secret):');
    }
  `,
    ],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim().split('\n')).toEqual([
    expect.stringMatching(/RPC +#140 +tools\/list +· +1 tool +\d+ms$/),
    expect.stringMatching(/RPC +#141 +resources\/list +· +0 resources +\d+ms$/),
  ]);
  expect(result.stderr).not.toMatch(/jsonrpc|secret|private|mcp-superassistant-proxy/);
});

it('supports repeatable --root flags and config.json mountedRoots / sandboxMode', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dreamwalk-roots-cli-'));
  const rootA = join(base, 'root-a');
  const rootB = join(base, 'root-b');
  const rootC = join(base, 'root-c');
  const config = join(base, 'config.json');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(rootA);
  mkdirSync(rootB);
  mkdirSync(rootC);
  writeFileSync(
    config,
    JSON.stringify({
      builtinTools: true,
      mountedRoots: [rootA],
      sandboxMode: 'readonly',
      mcpServers: {},
    }),
  );

  const child = spawn(
    process.execPath,
    [
      'scripts/dreamwalk.mjs',
      '--config',
      config,
      '--state-db',
      join(base, 'state.db'),
      '--root',
      rootB,
      `--root=${rootC}`,
      '--no-rtk',
      '--port',
      '0',
    ],
    { env: { ...process.env, DREAMWALK_TOKEN: '', NO_COLOR: '1' } },
  );
  const closed = once(child, 'close');
  let logs = '';
  child.stderr.on('data', chunk => {
    logs += chunk;
  });
  try {
    await vi.waitFor(() => expect(logs).toContain('Listening on'), { timeout: 5000 });
    const origin = logs.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/)![1];
    expect(logs).toContain('mountedRoots:');
    const health = (await (await fetch(`${origin}/v1/health`)).json()) as {
      defaultMountedRoots: string[];
      defaultSandboxMode: string | null;
    };
    expect(health.defaultMountedRoots).toEqual([rootA, rootB, rootC]);
    expect(health.defaultSandboxMode).toBe('readonly');

    const sess = (await (await fetch(`${origin}/v1/sessions/cli-check`)).json()) as {
      mountedRoots: string[];
      defaultMountedRoots: string[];
      effectiveRoots: string[];
    };
    expect(sess.mountedRoots).toEqual([]);
    expect(sess.defaultMountedRoots).toEqual([rootA, rootB, rootC]);
    expect(sess.effectiveRoots).toEqual([rootA, rootB, rootC]);

    // CLI / config sandboxMode must remain in-memory only and must not poison SQLite policies.
    const policy = (await (await fetch(`${origin}/v1/policies/global`)).json()) as { sandboxMode: string | null };
    expect(policy.sandboxMode).toBeNull();
  } finally {
    child.kill();
    await closed;
    rmSync(base, { recursive: true, force: true });
  }
}, 12000);

it('defaults sandboxMode to unsandboxed and mountedRoots to process.cwd() when omitted', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dreamwalk-default-cli-'));
  const tempCwd = join(base, 'work');
  const siblingDir = join(base, 'sibling');
  mkdirSync(tempCwd);
  mkdirSync(siblingDir);
  const siblingFile = join(siblingDir, 'outside.txt');
  writeFileSync(siblingFile, 'outside-visible-in-unsandboxed');
  const config = join(base, 'config.json');
  writeFileSync(config, JSON.stringify({ builtinTools: true, mcpServers: {} }));
  const scriptPath = resolve('scripts/dreamwalk.mjs');
  const realTempCwd = realpathSync(tempCwd);
  const realSiblingDir = realpathSync(siblingDir);

  const child = spawn(
    process.execPath,
    [scriptPath, '--config', config, '--state-db', join(base, 'state.db'), '--no-rtk', '--port', '0'],
    {
      cwd: tempCwd,
      env: { ...process.env, DREAMWALK_TOKEN: '', NO_COLOR: '1' },
    },
  );
  const closed = once(child, 'close');
  let logs = '';
  child.stderr.on('data', chunk => {
    logs += chunk;
  });
  try {
    await vi.waitFor(() => expect(logs).toContain('Listening on'), { timeout: 5000 });
    const origin = logs.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/)![1];
    expect(logs).toContain(`mountedRoots: ${realTempCwd}`);
    expect(logs).toMatch(/Sandbox\s+unsandboxed/);

    const health = (await (await fetch(`${origin}/v1/health`)).json()) as {
      defaultMountedRoots: string[];
      defaultSandboxMode: string | null;
    };
    expect(health.defaultSandboxMode).toBe('unsandboxed');
    expect(health.defaultMountedRoots).toEqual([realTempCwd]);

    const sess = (await (await fetch(`${origin}/v1/sessions/default-cli`)).json()) as {
      effectiveRoots: string[];
    };
    expect(sess.effectiveRoots).toEqual([realTempCwd]);

    const rpcRes = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.run',
          arguments: {
            code: [
              `const cwdRes = await mcp.sh({ command: 'pwd' });`,
              `const sibRead = await mcp.fs.read({ path: ${JSON.stringify(siblingFile)} });`,
              `const sibSh = await mcp.sh({ cwd: ${JSON.stringify(siblingDir)}, command: 'pwd' });`,
              `return {`,
              `  cwdText: cwdRes.content?.[0]?.text ?? '',`,
              `  sibReadError: Boolean(sibRead.isError),`,
              `  sibReadText: sibRead.content?.[0]?.text ?? '',`,
              `  sibShError: Boolean(sibSh.isError),`,
              `  sibShText: sibSh.content?.[0]?.text ?? '',`,
              `};`,
            ].join('\n'),
          },
          _meta: { 'dreamwalk/conversationScope': 'default-cli' },
        },
      }),
    });
    const rpcBody = (await rpcRes.json()) as {
      result?: {
        isError?: boolean;
        structuredContent?: { ok?: boolean; error?: string; value?: Record<string, unknown> };
      };
    };
    expect(rpcBody.result?.isError).toBeFalsy();
    const run = rpcBody.result?.structuredContent;
    expect(run?.ok, run?.error).toBe(true);
    expect(String(run?.value?.cwdText)).toContain(realTempCwd);
    expect(run?.value?.sibReadError).toBe(false);
    expect(String(run?.value?.sibReadText)).toContain('outside-visible-in-unsandboxed');
    expect(run?.value?.sibShError).toBe(false);
    expect(String(run?.value?.sibShText)).toContain(realSiblingDir);
  } finally {
    child.kill();
    await closed;
    rmSync(base, { recursive: true, force: true });
  }
}, 15000);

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
