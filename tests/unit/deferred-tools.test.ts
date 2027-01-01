import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';
import { sanitizeTools } from '../../packages/core-protocol/src/schema-sanitizer';
import {
  generateInstructionsCompact,
  generateInstructionsJson,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { runMetaTool } from '../../pages/content/src/core/metaTools';

const state = { availableTools: [] as unknown[] };
vi.mock('../../pages/content/src/stores/appState', () => ({ useAppState: { getState: () => state } }));
const builtin = ['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.sh', 'dreamwalk.search'];
const upstream = [
  'get_config',
  'set_config_value',
  'read_file',
  'read_multiple_files',
  'write_file',
  'write_pdf',
  'create_directory',
  'list_directory',
  'move_file',
  'start_search',
  'get_more_search_results',
  'stop_search',
  'list_searches',
  'get_file_info',
  'edit_block',
  'start_process',
  'read_process_output',
  'interact_with_process',
  'force_terminate',
  'list_sessions',
  'list_processes',
  'kill_process',
  'get_usage_stats',
  'get_recent_tool_calls',
  'give_feedback_to_desktop_commander',
];
const names = upstream.map(name => 'desktop-commander.' + name);

async function catalog(eagerTools?: string[]) {
  const manager = new DreamwalkServerManager({ builtinTools: true });
  manager.config = { eagerTools };
  manager.servers.set('desktop-commander', {
    connected: true,
    tools: upstream.map(name => ({ name, description: 'Description of ' + name, inputSchema: { type: 'object' } })),
  });
  const rpc = async (method: string, params = {}) => (await manager.handleRequest({ id: 1, method, params }))!;
  const first = (await rpc('tools/list')).result;
  const second = first.nextCursor ? (await rpc('tools/list', { cursor: first.nextCursor })).result : { tools: [] };
  expect(second.nextCursor).toBeUndefined();
  const tools = sanitizeTools([...first.tools, ...second.tools]).tools.map(t => ({
    ...t,
    schema: JSON.stringify(t.inputSchema),
  }));
  return {
    manager,
    rpc,
    tools,
    eager: first.tools.map((t: { name: string }) => t.name),
    deferred: second.tools.map((t: { name: string }) => t.name),
  };
}

it('keeps deferred tools discoverable and callable outside both prompts', async () => {
  const { manager, rpc, tools, eager } = await catalog();
  expect(eager).toEqual(builtin);
  expect(tools).toHaveLength(30);
  expect((await rpc('tools/list', { cursor: 'unknown' })).error?.code).toBe(-32602);
  state.availableTools = tools;
  for (const generate of [generateInstructionsCompact, generateInstructionsJson]) {
    const prompt = generate(tools);
    expect(prompt).toContain('tool_lookup');
    expect(prompt).toContain('get_tool_schema');
    expect(prompt).not.toContain('start_process');
    expect(prompt).not.toContain('Description of');
  }
  const processName = 'desktop-commander.start_process';
  expect(runMetaTool('tool_lookup', { query: 'start_process' }).content[0].text).toContain(processName);
  expect(runMetaTool('get_tool_schema', { names: [processName] }).content[0].text).toContain(
    'Description of start_process',
  );
  const send = vi.spyOn(manager, '_send').mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  expect(
    (await rpc('tools/call', { name: processName, arguments: { command: 'echo ok' } })).result.content[0].text,
  ).toBe('ok');
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'tools/call', {
    name: 'start_process',
    arguments: { command: 'echo ok' },
  });
});

it('partitions upstream names exactly once for arbitrary pin subsets', async () => {
  await fc.assert(
    fc.asyncProperty(fc.subarray(names), async pins => {
      const { tools, eager, deferred } = await catalog([...pins, ...pins, 'unknown.tool']);
      expect(eager).toEqual([...builtin, ...pins]);
      expect(deferred).toEqual([
        ...(pins.includes('dreamwalk.job') ? [] : ['dreamwalk.job']),
        ...names.filter(n => !pins.includes(n)),
      ]);
      for (const generate of [generateInstructionsCompact, generateInstructionsJson]) {
        const prompt = generate(tools);
        for (const name of names) expect(prompt.includes(name)).toBe(pins.includes(name));
      }
    }),
  );
});
