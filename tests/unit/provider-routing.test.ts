import { expect, it, vi } from 'vitest';
import { sanitizeTools } from '../../packages/core-protocol/src/schema-sanitizer';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { resolveToolName } from '../../pages/content/src/stores/toolEnablement';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';

function registry() {
  const manager = new DreamwalkServerManager();
  const send = vi.spyOn(manager, '_send').mockImplementation(async (entry, method, params) => ({
    owner: entry.name,
    method,
    params,
  }));
  function add(name: string, member: string, uri = 'test://shared') {
    const entry = {
      name,
      connected: true,
      tools: [{ name: member, inputSchema: { type: 'object' } }],
      prompts: [{ name: member }],
      resources: [{ uri }],
    };
    manager.servers.set(name, entry);
    return entry;
  }
  const rpc = async (method: string, params = {}) =>
    (await manager.handleRequest({ jsonrpc: '2.0', id: 1, method, params }))!;
  return { add, send, rpc };
}

it.each([true, false])('quarantines colliding aliases and URIs in either order (reverse %s)', async reverse => {
  const { add, rpc, send } = registry();
  const pairs = [
    ['a', 'b.c'],
    ['a.b', 'c'],
  ] as const;
  for (const [owner, member] of reverse ? [...pairs].reverse() : pairs) add(owner, member);
  add('safe', 'echo', 'test://unique');
  for (const kind of ['tools', 'prompts', 'resources']) {
    const list = (await rpc(kind + '/list')).result[kind];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject(kind === 'resources' ? { uri: 'test://unique' } : { name: 'safe.echo' });
  }
  for (const method of ['tools/call', 'prompts/get', 'resources/read']) {
    const params = method === 'resources/read' ? { uri: 'test://shared' } : { name: 'a.b.c' };
    expect((await rpc(method, params)).error?.code).toBe(-32602);
  }
  for (const name of ['b.c', 'c']) {
    expect((await rpc('tools/call', { name })).error).toBeDefined();
    expect((await rpc('prompts/get', { name })).error).toBeDefined();
  }
  expect(send).not.toHaveBeenCalled();
  expect((await rpc('resources/read', { uri: 'test://unique' })).result.owner).toBe('safe');
});

it('routes only advertised members and refreshes ownership after a catalog change', async () => {
  const { add, rpc, send } = registry();
  add('a', 'b.c');
  const second = add('a.b', 'other');
  for (const method of ['tools/call', 'prompts/get']) {
    expect((await rpc(method, { name: 'a.b.c' })).result).toMatchObject({ owner: 'a', params: { name: 'b.c' } });
    expect((await rpc(method, { name: 'a.b.other' })).result).toMatchObject({
      owner: 'a.b',
      params: { name: 'other' },
    });
    expect((await rpc(method, { name: 'a.b.unknown' })).error).toBeDefined();
  }
  expect(send).toHaveBeenCalledTimes(4);
  second.connected = false;
  expect((await rpc('tools/call', { name: 'a.b.other' })).error).toBeDefined();
  second.tools[0]!.name = 'c';
  second.connected = true;
  expect((await rpc('tools/call', { name: 'a.b.c' })).error?.code).toBe(-32602);
  expect(send).toHaveBeenCalledTimes(4);
});

it('prefers an advertised public key over another provider’s short alias', async () => {
  const { add, rpc } = registry();
  add('other', 'lab.echo');
  add('lab', 'echo');
  for (const method of ['tools/call', 'prompts/get']) {
    const reply = await rpc(method, { name: 'lab.echo' });
    expect(reply.result).toMatchObject({ owner: 'lab', params: { name: 'echo' } });
  }
});

it('preserves a dotted provider through discovery and rejects inconsistent provider hints', async () => {
  const { add, rpc } = registry();
  add('lab.team', 'echo');
  const raw = (await rpc('tools/list')).result.tools[0];
  const { tools } = sanitizeTools([raw]);
  expect(tools[0]).toMatchObject({ name: 'lab.team.echo', providerId: 'lab.team' });
  expect(resolveToolName('echo', tools)).toBe('lab.team.echo');
  const spoof = { ...raw, _meta: { 'dreamwalk/provider': 'different' }, providerId: 'different' };
  expect(sanitizeTools([spoof]).tools[0]?.providerId).toBeUndefined();
});

it('applies bridge policy to third-party browser-prefixed tools and exempts only registered local tools', () => {
  const gate = (toolName: string) =>
    evaluateCallGate({
      toolName,
      automated: true,
      commandGuardrail: true,
      bridgeMode: 'native',
      storedEnablement: [toolName],
    }).ok;
  expect(gate('browser_screenshot')).toBe(false);
  expect(gate('browser_read_tab')).toBe(true);
  expect(resolveToolName('browser_screenshot', [{ name: 'remote.browser_screenshot' }])).toBe(
    'remote.browser_screenshot',
  );
});
