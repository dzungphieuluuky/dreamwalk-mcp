import { expect, it, vi } from 'vitest';

it('keeps rendering and tool fingerprints available when page policy blocks WASM', async () => {
  const module = vi.spyOn(WebAssembly, 'Module').mockImplementation(() => {
    throw new WebAssembly.CompileError('Blocked by page policy');
  });
  try {
    const { parameterScanner, toolHash, jsonObjects, callGroups, autoRun } =
      await import('../../packages/core-rust/src');
    const body = '🦀<parameter name="x">inner</parameter> tail';
    expect(parameterScanner(body + '</parameter>', true)(0)).toBe(body.length);
    expect(parameterScanner('x</invoke>', true)(0)).toBe(-1);
    expect(toolHash('🦀')).toBe('e5e50c0a24140dd3');
    const raw = JSON.stringify({ text: '}{ " 🦀' });
    expect(jsonObjects(raw + '{"type":', true)).toEqual([raw, '{"type":']);
    expect(jsonObjects(raw + '{"type":')).toEqual([raw]);
    const start = { parsed: { type: 'function_call_start', call_id: 1 } };
    const end = { parsed: { type: 'function_call_end', call_id: 1 } };
    expect(callGroups([start, start, end, start])).toMatchObject([
      { start: 0, end: 1, complete: false },
      { start: 1, end: 3, complete: true },
      { start: 3, end: 4, complete: false },
    ]);
    expect(autoRun('echo', true)).toBe(true);
    expect(autoRun('tool_lookup', false, true)).toBe(true);
    expect(autoRun('echo', false, true)).toBe(false);
    const { approvalPolicy } = await import('../../packages/core-automation/src/approval-policy');
    expect(approvalPolicy({ trusted: true, readOnlyHint: true, allowlisted: false })).toBe('auto_approve');
    expect(approvalPolicy({ trusted: false, readOnlyHint: false, allowlisted: true })).toBe('auto_approve');
    expect(approvalPolicy({ trusted: true, readOnlyHint: true, destructiveHint: true })).toBe('manual');
    expect(approvalPolicy({ trusted: false, readOnlyHint: true, allowlisted: false })).toBe('manual');
    const { renderDeltaMarkdown } = await import('../../pages/content/src/services/result-delta');
    expect(renderDeltaMarkdown('prior', '1', 1, ['a', 'b'], ['b', 'a'])).toContain('\n- a\n  b\n+ a\n');
    expect(module).toHaveBeenCalledTimes(1);
  } finally {
    module.mockRestore();
  }
});
