// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { displayResult } from '../../pages/content/src/render_prescript/src/renderer/components';

function mountResultCard(adapter: Record<string, any>) {
  (window as any).mcpAdapter = adapter;
  const host = document.createElement('div');
  const resultsPanel = document.createElement('div');
  resultsPanel.className = 'function-results-panel';
  resultsPanel.setAttribute('data-call-id', '7');
  resultsPanel.setAttribute('data-function-name', 'sample.echo');
  const loading = document.createElement('div');
  host.append(resultsPanel);
  document.body.append(host);
  displayResult(resultsPanel, loading, true, { content: [{ type: 'text', text: 'hello' }] }, 10, false);
  return {
    host,
    insertBtn: host.querySelector<HTMLButtonElement>('.insert-result-button')!,
    attachBtn: host.querySelector<HTMLButtonElement>('.attach-file-button'),
  };
}

describe('manual delivery buttons (#7)', () => {
  const completions: CustomEvent[] = [];
  const onComplete = (ev: Event) => completions.push(ev as CustomEvent);

  beforeEach(() => {
    document.body.innerHTML = '';
    completions.length = 0;
    document.addEventListener('mcp:tool-execution-complete', onComplete);
  });

  afterEach(() => {
    document.removeEventListener('mcp:tool-execution-complete', onComplete);
    delete (window as any).mcpAdapter;
    delete (window as any).pluginRegistry;
  });

  it('does not flash Attached or emit a receipt when attachFile returns false or throws', async () => {
    for (const attachFile of [
      vi.fn().mockResolvedValue(false),
      vi.fn().mockRejectedValue(new Error('upload rejected')),
    ]) {
      document.body.innerHTML = '';
      completions.length = 0;
      const insertText = vi.fn().mockResolvedValue(true);
      const { attachBtn } = mountResultCard({
        capabilities: ['text-insertion', 'file-attachment'],
        attachFile,
        insertText,
      });

      attachBtn!.click();
      await new Promise(r => setTimeout(r, 20));

      expect(attachFile).toHaveBeenCalledTimes(1);
      expect(attachBtn!.textContent).toContain('Failed');
      expect(attachBtn!.classList.contains('attach-error')).toBe(true);
      expect(attachBtn!.classList.contains('attach-success')).toBe(false);
      expect(insertText).not.toHaveBeenCalled();
      expect(completions).toHaveLength(0);
    }
  });

  it('actually calls insertTextIntoInput fallback and reports failure when it fails', async () => {
    const insertText = vi.fn().mockResolvedValue(false);
    const insertTextIntoInput = vi.fn().mockResolvedValue(true);
    const { insertBtn } = mountResultCard({
      capabilities: ['text-insertion'],
      insertText,
      insertTextIntoInput,
    });

    insertBtn.click();
    await new Promise(r => setTimeout(r, 20));

    expect(insertText).toHaveBeenCalledTimes(1);
    expect(insertTextIntoInput).toHaveBeenCalledTimes(1);
    expect(insertTextIntoInput.mock.calls[0]?.[0]).toContain('<function_result call_id="7">\nhello\n</function_result>');
    expect(insertBtn.classList.contains('insert-success')).toBe(true);
    expect(completions).toHaveLength(1);

    // When both insertText and insertTextIntoInput fail, do NOT mark inserted or dispatch completion.
    document.body.innerHTML = '';
    completions.length = 0;
    const failInsert = vi.fn().mockResolvedValue(false);
    const failFallback = vi.fn().mockResolvedValue(false);
    const second = mountResultCard({
      capabilities: ['text-insertion'],
      insertText: failInsert,
      insertTextIntoInput: failFallback,
    });

    second.insertBtn.click();
    await new Promise(r => setTimeout(r, 20));

    expect(failFallback).toHaveBeenCalledTimes(1);
    expect(second.insertBtn.textContent).toContain('Failed');
    expect(second.insertBtn.classList.contains('insert-error')).toBe(true);
    expect(second.insertBtn.classList.contains('insert-success')).toBe(false);
    expect(completions).toHaveLength(0);
  });
});
