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
