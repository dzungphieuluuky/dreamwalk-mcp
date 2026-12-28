// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { updateToolEnablement } from '../../chrome-extension/src/background/tool-enablement';

let data: Record<string, unknown>;
let changed: (changes: object, area: string) => void;

beforeEach(() => {
  vi.resetModules();
  data = { mcp_tool_enablement: ['a'], mcp_tool_known: ['a', 'b'] };
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async () => ({ ...data }),
        set: vi.fn(async (values: Record<string, unknown>) => {
          Object.assign(data, values);
          changed?.({ mcp_tool_enablement: { newValue: values.mcp_tool_enablement } }, 'local');
        }),
      },
      onChanged: {
        addListener: (listener: typeof changed) => {
          changed = listener;
        },
      },
    },
    runtime: {
      sendMessage: ({ change }: { change: unknown }) =>
        updateToolEnablement(change).then(
          enabled => ({ enabled }),
          error => ({ error: String(error) }),
        ),
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('serializes edits from stale tabs and a concurrent catalog refresh', async () => {
  const { useToolStore } = await import('../../pages/content/src/stores/appState');
  await Promise.all([
    updateToolEnablement({ names: ['a'], enabled: false }),
    updateToolEnablement({ hashes: { a: 'a'.repeat(16), b: 'b'.repeat(16), c: 'c'.repeat(16) } }),
    updateToolEnablement({ names: ['b'], enabled: true }),
  ]);
  expect(data.mcp_tool_enablement).toEqual(['c', 'b']);
  expect(useToolStore.getState().enabledTools).toEqual(new Set(['c', 'b']));
  await updateToolEnablement({ hashes: { b: 'd'.repeat(16) } });
  expect(data.mcp_tool_enablement).toEqual(['c']);
});

it('keeps explicit disables before discovery and rejects malformed edits', async () => {
  data = {};
  await updateToolEnablement({ names: ['a'], enabled: false });
  await expect(updateToolEnablement({ names: ['a'], enabled: 'yes' })).rejects.toThrow();
  expect(await updateToolEnablement({ hashes: { a: 'a'.repeat(16), b: 'b'.repeat(16) } })).toEqual(['b']);
});

it('keeps the saved checkbox state on write failure and accepts the next edit', async () => {
  const { useToolStore } = await import('../../pages/content/src/stores/appState');
  useToolStore.setState({ enabledTools: new Set(['a']) });
  vi.mocked(chrome.storage.local.set).mockRejectedValueOnce(new Error('Quota exceeded'));
  const saving = useToolStore.getState().setToolsEnabled(['a'], false);
  expect(useToolStore.getState().isToolEnabled('a')).toBe(true);
  await saving;
  expect(data.mcp_tool_enablement).toEqual(['a']);
  expect(useToolStore.getState().isToolEnabled('a')).toBe(true);
  expect(useToolStore.getState().enablementError).toMatch(/could not save/i);
  await useToolStore.getState().setToolsEnabled(['a'], false);
  expect(data.mcp_tool_enablement).toEqual([]);
  expect(useToolStore.getState().isToolEnabled('a')).toBe(false);
  expect(useToolStore.getState().enablementError).toBeNull();
});
