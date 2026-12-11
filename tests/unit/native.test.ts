import { expect, it } from 'vitest';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';

it('launches the configured stdio server and translates native framing in both directions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-native-'));
  try {
    const host = join(dir, 'host.mjs');
    const config = join(dir, 'native.json');
    await build({ entryPoints: ['apps/native-host/src/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile: host });
    await writeFile(config, JSON.stringify({command: process.execPath, args: ['-e',
      "require('node:readline').createInterface({input:process.stdin}).on('line', line => {const m=JSON.parse(line);console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{method:m.method}}));});"]}));
    const child = spawn(process.execPath, [host], {env:{...process.env, MCP_NATIVE_CONFIG:config}, stdio:'pipe'});
    const exited = once(child, 'exit');
    try {
      const body = Buffer.from(JSON.stringify({jsonrpc:'2.0',id:42,method:'tools/list',params:{}}));
      const header = Buffer.alloc(4);
      if (endianness() === 'LE') header.writeUInt32LE(body.length); else header.writeUInt32BE(body.length);
      child.stdin.write(header.subarray(0, 2));
      child.stdin.write(Buffer.concat([header.subarray(2), body]));
      let buffer = Buffer.alloc(0);
      for await (const chunk of child.stdout) {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) continue;
        const length = endianness() === 'LE' ? buffer.readUInt32LE() : buffer.readUInt32BE();
        if (buffer.length >= length + 4) break;
      }
      expect(JSON.parse(buffer.subarray(4).toString())).toEqual({jsonrpc:'2.0',id:42,result:{method:'tools/list'}});
    } finally { child.stdin.end(); await exited; }
  } finally { await rm(dir,{recursive:true,force:true}); }
});
