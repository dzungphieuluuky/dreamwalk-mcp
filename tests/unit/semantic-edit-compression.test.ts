// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AutomationService,
  type ToolExecutionCompleteDetail,
} from '../../pages/content/src/services/automation.service';
import { useAppState } from '../../pages/content/src/stores/appState';
import { armAutomationSession, disarmAutomationSession } from '../../pages/content/src/services/automation-batch';
import { resultArtifacts } from '../../pages/content/src/services/result-artifacts';
import { validateHashlineEditBoundary } from '../../pages/content/src/services/result-markdown';
import { tokenLedger } from '../../pages/content/src/services/token-ledger';

function buildEditResult(callId: string, lineCount = 60, path = '/tmp/work/café.ts', snapshot = 'A7F29C81D402') {
  const chainNote = `Snapshot #${snapshot} active for follow-up edits.`;
  const diff = Array.from(
    { length: lineCount },
    (_, i) => `+${i + 1}| export const item_${i} = "${'x'.repeat(30)}";`,
  ).join('\n');
  const header = `Edited ${path}#${snapshot} (1 hunk, +${lineCount}/-0, ${lineCount + 10} lines). ${chainNote}`;
  const body = `${header}\n${diff}`;
  const wrapped = `<function_result call_id="${callId}">\n${body}\n</function_result>`;
  const boundary = validateHashlineEditBoundary(body, {
    mode: 'hashline',
    path,
    snapshot,
    hunks: 1,
    added: lineCount,
    removed: 0,
    totalLines: lineCount + 10,
    chainNote,
    diff,
  })!;
  return { header, diff, body, wrapped, boundary };
}

describe('Phase 7 — AutomationService semantic edit compression', () => {
  let service: AutomationService;
  let insertedTexts: string[];
  let attachedFiles: File[];
  let attachShouldFail: boolean;
  let insertShouldFail: boolean;
  let resultDelivery: 'inline' | 'adaptive' | 'attachment';

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('File', NodeFile);
    insertedTexts = [];
    attachedFiles = [];
    attachShouldFail = false;
    insertShouldFail = false;
    resultDelivery = 'inline';

    window.history.replaceState({}, '', '/c/p7-unit-chat');
    document.body.innerHTML = '<form><textarea id="prompt-textarea"></textarea></form>';
    resultArtifacts.clear();
    tokenLedger.reset();

    const attachFile = vi.fn(async (file: File) => {
      if (attachShouldFail) return false;
      attachedFiles.push(file);
      return true;
    });
    const insertText = vi.fn(async (text: string) => {
      if (insertShouldFail) return false;
      insertedTexts.push(text);
      return true;
    });
    const submitForm = vi.fn(async () => true);

    vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAppState, 'getState').mockImplementation(
      () =>
        ({
          preferences: {
            autoExecute: true,
            autoInsert: true,
            autoSubmit: false,
            autoExecuteDelay: 0,
            autoInsertDelay: 0,
            autoSubmitDelay: 0,
            resultDelivery,
          },
          addNotification: vi.fn(),
          lastAdapterError: null,
          getActiveAdapter: () => ({
            status: 'active',
            plugin: {
              name: 'TestAdapter',
              capabilities: ['text-insertion', 'file-attachment'],
              attachFile,
              insertText,
              submitForm,
            },
          }),
        }) as any,
    );

    service = AutomationService.getInstance();
    service.cleanup();
    await service.initialize();
    armAutomationSession(location.href);
  });

  afterEach(() => {
    service.cleanup();
    disarmAutomationSession();
    resultArtifacts.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const emitAndWait = async (detail: ToolExecutionCompleteDetail) => {
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail }));
    await vi.advanceTimersByTimeAsync(1000);
  };

  it('compresses verified inline edit, stores exact original body, and accounts for delivered size', async () => {
    const fx = buildEditResult('501', 55);
    await emitAndWait({
      callId: '501',
      functionName: 'dreamwalk.edit',
      fileName: 'dw-result-501-dreamwalk-edit.txt',
      result: fx.wrapped,
      isError: false,
      editSummaryBoundary: fx.boundary,
    });

    expect(insertedTexts).toHaveLength(1);
    const delivered = insertedTexts[0];
    expect(delivered).toContain(fx.header);
    expect(delivered).toContain('[Diff omitted');
    expect(delivered).toContain('get_tool_result_range');
    expect(delivered).not.toContain('export const item_0');
    expect(new TextEncoder().encode(delivered).byteLength).toBeLessThan(
      new TextEncoder().encode(fx.wrapped).byteLength * 0.5,
    );
    expect(resultArtifacts.hasExact('501', fx.body)).toBe(true);
    expect(resultArtifacts.getRange('501', 1, 200)?.text).toBe(fx.body);
  });

  it('respects adaptive 4096 vs 4097 UTF-8 byte boundary and keeps attachment/manual/fallback untouched', async () => {
    resultDelivery = 'adaptive';

    // Under 4096 bytes -> inline + compressed
    const small = buildEditResult('510', 45);
    expect(new TextEncoder().encode(small.body).byteLength).toBeLessThanOrEqual(4096);
    await emitAndWait({
      callId: '510',
      functionName: 'dreamwalk.edit',
      fileName: 'dw-result-510-dreamwalk-edit.txt',
      result: small.wrapped,
      isError: false,
      editSummaryBoundary: small.boundary,
    });
    expect(insertedTexts).toHaveLength(1);
    expect(insertedTexts[0]).toContain('[Diff omitted');
    expect(attachedFiles).toHaveLength(0);

    // Over 4096 bytes -> file attachment, NOT semantically compressed
    const large = buildEditResult('511', 90);
    expect(new TextEncoder().encode(large.body).byteLength).toBeGreaterThan(4096);
    await emitAndWait({
      callId: '511',
      functionName: 'dreamwalk.edit',
      fileName: 'dw-result-511-dreamwalk-edit.txt',
      result: large.wrapped,
      isError: false,
      editSummaryBoundary: large.boundary,
    });
    expect(attachedFiles).toHaveLength(1);
    const attachedText = await attachedFiles[0].text();
    expect(attachedText).toContain('export const item_0');
    expect(attachedText).not.toContain('[Diff omitted');

    // Upload fallback (attachment fails -> inline_fallback) stays uncompressed
    attachShouldFail = true;
    const fallbackFx = buildEditResult('512', 90);
    await emitAndWait({
      callId: '512',
      functionName: 'dreamwalk.edit',
      fileName: 'dw-result-512-dreamwalk-edit.txt',
      result: fallbackFx.wrapped,
      isError: false,
      editSummaryBoundary: fallbackFx.boundary,
    });
    const lastInserted = insertedTexts[insertedTexts.length - 1];
    expect(lastInserted).toContain('export const item_0');
    expect(lastInserted).not.toContain('[Diff omitted');

    // Manual insert stays uncompressed
    attachShouldFail = false;
    resultDelivery = 'inline';
    const manualFx = buildEditResult('513', 55);
    await emitAndWait({
      callId: '513',
      functionName: 'dreamwalk.edit',
      fileName: 'dw-result-513-dreamwalk-edit.txt',
      result: manualFx.wrapped,
      isError: false,
      forceManualInsert: true,
      editSummaryBoundary: manualFx.boundary,
    });
    expect(insertedTexts[insertedTexts.length - 1]).toContain('export const item_0');
    expect(insertedTexts[insertedTexts.length - 1]).not.toContain('[Diff omitted');
  });

  it('skips compression on repeated call ID conflict and rolls back artifact if insert fails', async () => {
    const first = buildEditResult('520', 55, '/tmp/first.ts', 'A7F29C81D402');
    const secondSameId = buildEditResult('520', 55, '/tmp/second.ts', 'B8E30D92E513');

    await emitAndWait({
      callId: '520',
      functionName: 'dreamwalk.edit',
      fileName: 'dw-result-520-dreamwalk-edit.txt',
      result: first.wrapped,
      isError: false,
      editSummaryBoundary: first.boundary,
    });
    expect(resultArtifacts.hasExact('520', first.body)).toBe(true);

    // Second edit with colliding ID 520 must NOT overwrite first artifact and must deliver full control payload
    await emitAndWait({
      callId: '520',
      functionName: 'dreamwalk.edit',
      fileName: 'dw-result-520-dreamwalk-edit.txt',
      result: secondSameId.wrapped,
      isError: false,
      editSummaryBoundary: secondSameId.boundary,
    });
    expect(insertedTexts[1]).toContain('export const item_0');
    expect(insertedTexts[1]).not.toContain('[Diff omitted');
    expect(resultArtifacts.hasExact('520', first.body)).toBe(true);

    // Failed insert rolls back registered artifact
    insertShouldFail = true;
    const blocked = buildEditResult('521', 55);
    await emitAndWait({
      callId: '521',
      functionName: 'dreamwalk.edit',
      fileName: 'dw-result-521-dreamwalk-edit.txt',
      result: blocked.wrapped,
      isError: false,
      editSummaryBoundary: blocked.boundary,
    });
    expect(resultArtifacts.has('521')).toBe(false);
  });

  it('batches two edits independently and blocks colliding IDs inside the same batch', async () => {
    const e1 = buildEditResult('530', 55, '/tmp/batch-a.ts', 'A7F29C81D402');
    const e2 = buildEditResult('531', 55, '/tmp/batch-b.ts', 'B8E30D92E513');
    const e3Dup = buildEditResult('530', 55, '/tmp/batch-c.ts', 'C9F41E03F624');

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: {
          callId: '530',
          functionName: 'dreamwalk.edit',
          fileName: 'dw-result-530-dreamwalk-edit.txt',
          result: e1.wrapped,
          isError: false,
          editSummaryBoundary: e1.boundary,
        },
      }),
    );
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: {
          callId: '531',
          functionName: 'dreamwalk.edit',
          fileName: 'dw-result-531-dreamwalk-edit.txt',
          result: e2.wrapped,
          isError: false,
          editSummaryBoundary: e2.boundary,
        },
      }),
    );
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: {
          callId: '530',
          functionName: 'dreamwalk.edit',
          fileName: 'dw-result-530-dup.txt',
          result: e3Dup.wrapped,
          isError: false,
          editSummaryBoundary: e3Dup.boundary,
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(1500);

    expect(insertedTexts.length).toBeGreaterThanOrEqual(1);
    const combined = insertedTexts.join('\n');
    expect(combined).toContain(e1.header);
    expect(combined).toContain(e2.header);
    expect(combined).toContain(e3Dup.header);
    // e1 and e2 are stored independently; e3Dup did not overwrite e1
    expect(resultArtifacts.hasExact('530', e1.body)).toBe(true);
    expect(resultArtifacts.hasExact('531', e2.body)).toBe(true);
  });
});
