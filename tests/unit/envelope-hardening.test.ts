// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.google.com/search?q=fixture&udm=50"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnoseDrift } from '../../packages/core-parser/src/drift-detector';
import * as literalCommand from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import * as jsonFunctionParser from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';
import { BaseAdapterPlugin } from '../../pages/content/src/plugins/adapters/base.adapter';
import { classifyCallRisk } from '../../pages/content/src/render_prescript/src/renderer/cardTransparency';
import { canAutoRunProcess } from '../../chrome-extension/src/background/processCommand';
import {
  performanceCleanup,
  renderFunctionCall,
} from '../../pages/content/src/render_prescript/src/renderer/functionBlock';
import {
  generateInstructionsCompact,
  resetSessionDelimiterForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { BUILTIN_TOOLS } from '../../scripts/proxy/builtin-tools.mjs';
import { getCardHost } from '../../packages/ui-cards/src/card-host';

const TOKEN = 'ABC234';

const toB64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const wrap76 = (b64: string): string => b64.match(/.{1,76}/g)?.join('\n') ?? b64;

function envelope(header: Record<string, unknown>, body: string, token = TOKEN, fence = '~~~text'): string {
  const id = header.id as number;
  const bodyLines = body ? `${body}\n` : '';
  return `${fence}\n@@DW_CALL ${token} ${JSON.stringify(header)}\n${bodyLines}@@DW_END ${token} ${id}\n~~~`;
}

function makeEditParts(sections: Array<[string, string]>, token = TOKEN): string {
  return sections.map(([name, content]) => `@@DW_PART ${token} ${name}\n${content}`).join('\n');
}

function parsedParams(records: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const raw of records) {
    const row = JSON.parse(raw);
    if (row.type === 'parameter') out[row.key] = row.value;
  }
  return out;
}

const getOptionalFn = <T extends (...args: any[]) => any>(mod: Record<string, unknown>, name: string): T | undefined =>
  typeof mod[name] === 'function' ? (mod[name] as T) : undefined;

const asEnvelopeText = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { stitched?: unknown }).stitched === 'string') {
    return (value as { stitched: string }).stitched;
  }
  if (value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string') {
    return (value as { text: string }).text;
  }
  if (value && typeof value === 'object' && typeof (value as { content?: unknown }).content === 'string') {
    return (value as { content: string }).content;
  }
  return null;
};

describe('P0: base64 & utf8 encoding in @@DW_CALL envelopes', () => {
  it('decodes line-wrapped 76-col base64 dreamwalk.sh with UTF-8/emoji and hostile tokens without leaking encoding', () => {
    const payload = [
      'printf "%s\\n" "parts[2] [] parsed.name 文件🦀"',
      'echo "```js"',
      'echo "~~~text"',
      'echo "end"',
    ].join('\n');
    const encoded = wrap76(toB64(payload));
    expect(encoded).toContain('\n');
    const block = envelope({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'base64' }, encoded);

    const parsed = literalCommand.literalRows(block);
    expect(parsed.error).toBeUndefined();
    const recordParams = parsedParams(parsed.records);
    expect(recordParams).toEqual({ timeout_ms: 30000, command: payload });
    expect('encoding' in recordParams).toBe(false);

    const extracted = jsonFunctionParser.extractJSONParameters(block);
    expect(extracted).toEqual({ timeout_ms: 30000, command: payload });
    expect('encoding' in extracted).toBe(false);
  });

  it('decodes dreamwalk.edit base64 across write, append, hashline, and replace modes', () => {
    // write
    const writeContent = 'export const msg = "文件🦀 ```\n~~~\n";\n';
    const writeBlock = envelope(
      { id: 1, tool: 'dreamwalk.edit', path: 'src/a.ts', mode: 'write', encoding: 'base64' },
      makeEditParts([['content', wrap76(toB64(writeContent))]]),
    );
    const writeRes = literalCommand.literalRows(writeBlock);
    expect(writeRes.error).toBeUndefined();
    expect(parsedParams(writeRes.records)).toEqual({ path: 'src/a.ts', mode: 'write', content: writeContent });
    expect('encoding' in jsonFunctionParser.extractJSONParameters(writeBlock)).toBe(false);

    // append
    const appendContent = '// appended 日本語\n';
    const appendBlock = envelope(
      { id: 2, tool: 'dreamwalk.edit', path: 'src/a.ts', mode: 'append', encoding: 'base64' },
      makeEditParts([['content', toB64(appendContent)]]),
    );
    const appendRes = literalCommand.literalRows(appendBlock);
    expect(appendRes.error).toBeUndefined();
    expect(parsedParams(appendRes.records)).toEqual({ path: 'src/a.ts', mode: 'append', content: appendContent });

    // hashline valid
    const patch = 'PUT 2.=2:\n+const x = "ok";';
    const hashBlock = envelope(
      {
        id: 3,
        tool: 'dreamwalk.edit',
        path: 'src/a.ts',
        mode: 'hashline',
        snapshot: 'A7F29C81D402',
        encoding: 'base64',
      },
      makeEditParts([['patch', toB64(patch)]]),
    );
    const hashRes = literalCommand.literalRows(hashBlock);
    expect(hashRes.error).toBeUndefined();
    expect(parsedParams(hashRes.records)).toEqual({
      path: 'src/a.ts',
      mode: 'hashline',
      snapshot: 'A7F29C81D402',
      patch,
    });

    // hashline with decoded @@DW_END rejected with finalError: true
    const badPatch = `PUT 1.=1:\n@@DW_END ${TOKEN} 4`;
    const badHashBlock = envelope(
      {
        id: 4,
        tool: 'dreamwalk.edit',
        path: 'src/a.ts',
        mode: 'hashline',
        snapshot: 'A7F29C81D402',
        encoding: 'base64',
      },
      makeEditParts([['patch', toB64(badPatch)]]),
    );
    const badHashRes = literalCommand.literalRows(badHashBlock);
    expect(badHashRes.finalError).toBe(true);
    expect(badHashRes.error).toBeTruthy();

    // default replace (with empty new allowed for deletion)
    const oldText = 'const obsolete = true;\n';
    const replaceBlock = envelope(
      { id: 5, tool: 'dreamwalk.edit', path: 'src/a.ts', encoding: 'base64' },
      makeEditParts([
        ['old', toB64(oldText)],
        ['new', ''],
      ]),
    );
    const replaceRes = literalCommand.literalRows(replaceBlock);
    expect(replaceRes.error).toBeUndefined();
    expect(parsedParams(replaceRes.records)).toEqual({ path: 'src/a.ts', old: oldText, new: '' });

    // default replace with empty decoded old rejected with finalError: true
    const emptyOldBlock = envelope(
      { id: 6, tool: 'dreamwalk.edit', path: 'src/a.ts', encoding: 'base64' },
      makeEditParts([
        ['old', ''],
        ['new', toB64('replacement')],
      ]),
    );
    const emptyOldRes = literalCommand.literalRows(emptyOldBlock);
    expect(emptyOldRes.finalError).toBe(true);
    expect(emptyOldRes.error).toMatch(/empty old/i);
  });

  it('treats encoding:"utf8" identically to omitted encoding without leaking encoding', () => {
    const omitted = envelope({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000 }, 'echo "hello 🦀"');
    const explicit = envelope({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'utf8' }, 'echo "hello 🦀"');
    const omittedRes = literalCommand.literalRows(omitted);
    const explicitRes = literalCommand.literalRows(explicit);
    expect(explicitRes.error).toBeUndefined();
    expect(explicitRes.records).toEqual(omittedRes.records);
    expect('encoding' in jsonFunctionParser.extractJSONParameters(explicit)).toBe(false);
  });

  it('rejects unsupported encoding, malformed base64, NUL bytes, and invalid UTF-8 with finalError: true', () => {
    const hexBlock = envelope({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'hex' }, '6563686f');
    const hexRes = literalCommand.literalRows(hexBlock);
    expect(hexRes.finalError).toBe(true);
    expect(hexRes.error).toMatch(/encoding/i);

    for (const badB64 of ['!!!not-base64!!!', 'abc', 'YWJj$']) {
      const badBlock = envelope({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'base64' }, badB64);
      const res = literalCommand.literalRows(badBlock);
      expect(res.finalError, badB64).toBe(true);
      expect(res.error, badB64).toMatch(/Invalid base64 payload/i);
    }

    const nulBlock = envelope(
      { id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'base64' },
      toB64('echo ok\0rm -rf /'),
    );
    const nulRes = literalCommand.literalRows(nulBlock);
    expect(nulRes.finalError).toBe(true);
    expect(nulRes.error).toBeTruthy();

    const invalidUtf8B64 = Buffer.from([0xff, 0xfe, 0xfd]).toString('base64');
    const utf8Block = envelope({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'base64' }, invalidUtf8B64);
    const utf8Res = literalCommand.literalRows(utf8Block);
    expect(utf8Res.finalError).toBe(true);
    expect(utf8Res.error).toBeTruthy();
  });

  it('decodes base64 before risk classification so destructive commands cannot bypass Command Guardrail', () => {
    const destructive = 'rm -rf /tmp/x';
    const destructiveBlock = envelope(
      { id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'base64' },
      toB64(destructive),
    );
    const destructiveParams = jsonFunctionParser.extractJSONParameters(destructiveBlock);
    expect(destructiveParams.command).toBe(destructive);
    expect('encoding' in destructiveParams).toBe(false);
    expect(classifyCallRisk('dreamwalk.sh', destructiveParams).level).toBe('shell');
    expect(canAutoRunProcess(destructiveParams)).toBe(false);

    const benign = 'git status --short';
    const benignBlock = envelope({ id: 2, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'base64' }, toB64(benign));
    const benignParams = jsonFunctionParser.extractJSONParameters(benignBlock);
    expect(benignParams.command).toBe(benign);
    expect(classifyCallRisk('dreamwalk.sh', benignParams).level).toBe('readonly');
    expect(canAutoRunProcess(benignParams)).toBe(true);
  });

  it('compares canonical headers including encoding for duplicate vs conflicting trailing envelopes', () => {
    const body = toB64('echo same');
    const callB64 = `@@DW_CALL ${TOKEN} ${JSON.stringify({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'base64' })}\n${body}\n@@DW_END ${TOKEN} 1`;
    const callUtf8 = `@@DW_CALL ${TOKEN} ${JSON.stringify({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 30000, encoding: 'utf8' })}\n${body}\n@@DW_END ${TOKEN} 1`;

    const dup = literalCommand.literalRows(`~~~text\n${callB64}\n${callB64}\n~~~`);
    expect(dup.finalError).toBe(true);
    expect(dup.trailing).toMatchObject({ repeated: true, kind: 'duplicate' });

    const conflict = literalCommand.literalRows(`~~~text\n${callB64}\n${callUtf8}\n~~~`);
    expect(conflict.finalError).toBe(true);
    expect(conflict.trailing).toMatchObject({ repeated: false, kind: 'conflicting' });
  });
});

describe('P0: DriftDetector and unfenced @@DW_CALL extraction', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('diagnoseDrift accepts complete fenced @@DW_CALL and legacy @@END_DW_CALL, flags unfenced and truncated', () => {
    const fencedV2 = `~~~text\n@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\necho "<mcp_call> function_call_start"\n@@DW_END ${TOKEN} 1\n~~~`;
    expect(diagnoseDrift(fencedV2)).toBeNull();

    const legacyV2 = `~~~text\n@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\necho "<mcp_call>"\n@@END_DW_CALL\n~~~`;
    expect(diagnoseDrift(legacyV2)).toBeNull();

    const unfenced = `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\necho hi\n@@DW_END ${TOKEN} 1`;
    const unfencedDiag = diagnoseDrift(unfenced);
    expect(unfencedDiag).toMatch(/^Format fix:/);
    expect(unfencedDiag).toContain('~~~text');

    const truncated = `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\necho hi`;
    const truncatedDiag = diagnoseDrift(truncated);
    expect(truncatedDiag).toMatch(/^Format fix:/);
    expect(truncatedDiag).toMatch(/@@DW_END|truncated/i);
  });

  it('extractUnfencedEnvelope extracts complete/truncated unfenced calls, strips noise, and ignores excluded containers', async () => {
    const googleMode = (await import('../../pages/content/src/google-mode')) as Record<string, unknown>;
    const extractUnfencedEnvelope = getOptionalFn<(turn: Element) => unknown>(googleMode, 'extractUnfencedEnvelope');
    expect(typeof extractUnfencedEnvelope).toBe('function');

    // Complete unfenced call split across <p>/<div> with citation/button/\u200B noise
    const turn = document.createElement('div');
    turn.setAttribute('data-container-id', 'main-col');
    turn.innerHTML = [
      `<p>@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\u200B<sup data-turn-source-index="1">1</sup></p>`,
      `<div>echo hello<button aria-label="Copy">Copy</button></div>`,
      `<p>@@DW_END ${TOKEN} 1</p>`,
    ].join('');
    document.body.appendChild(turn);

    const completeText = asEnvelopeText(extractUnfencedEnvelope!(turn));
    expect(completeText).toContain(`@@DW_CALL ${TOKEN}`);
    expect(completeText).toContain('echo hello');
    expect(completeText).toContain(`@@DW_END ${TOKEN} 1`);
    expect(completeText).not.toContain('\u200B');
    expect(completeText).not.toContain('Copy');

    // Truncated unfenced call (missing @@DW_END)
    const truncatedTurn = document.createElement('div');
    truncatedTurn.setAttribute('data-container-id', 'main-col');
    truncatedTurn.innerHTML = `<p>@@DW_CALL ${TOKEN} {"id":2,"tool":"dreamwalk.sh","timeout_ms":30000}</p><p>echo partial</p>`;
    document.body.appendChild(truncatedTurn);

    const truncText = asEnvelopeText(extractUnfencedEnvelope!(truncatedTurn));
    expect(truncText).toContain(`@@DW_CALL ${TOKEN}`);
    expect(truncText).toContain('echo partial');
    expect(truncText).not.toContain('@@DW_END');

    // Ordinary prose -> null
    const proseTurn = document.createElement('div');
    proseTurn.setAttribute('data-container-id', 'main-col');
    proseTurn.innerHTML = '<p>Here is a normal search answer about TypeScript.</p>';
    expect(extractUnfencedEnvelope!(proseTurn)).toBeNull();

    // Excluded containers -> null
    for (const html of [
      `<div class="aiModeUiCodeBlock__Container"><pre><code>@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\necho hi\n@@DW_END ${TOKEN} 1</code></pre></div>`,
      `<blockquote><p>@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}</p><p>@@DW_END ${TOKEN} 1</p></blockquote>`,
      `<aside><p>@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}</p><p>@@DW_END ${TOKEN} 1</p></aside>`,
      `<div data-message-author-role="user"><p>@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}</p><p>@@DW_END ${TOKEN} 1</p></div>`,
    ]) {
      const excludedTurn = document.createElement('div');
      excludedTurn.setAttribute('data-container-id', 'main-col');
      excludedTurn.innerHTML = html;
      expect(extractUnfencedEnvelope!(excludedTurn), html).toBeNull();
    }
  });
});

describe('P1: split DOM block reassembly and pinpoint parser/split errors', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    performanceCleanup.clearAllCaches();
  });

  afterEach(() => {
    performanceCleanup.clearAllCaches();
    document.body.innerHTML = '';
  });

  const makeTurn = () => {
    const turn = document.createElement('div');
    turn.setAttribute('data-message-author-role', 'assistant');
    document.body.appendChild(turn);
    return turn;
  };

  it('exports reassembleSplitEnvelopeBlock from both literalCommand and jsonFunctionParser', () => {
    const fromLiteral = getOptionalFn(literalCommand as Record<string, unknown>, 'reassembleSplitEnvelopeBlock');
    const fromJson = getOptionalFn(jsonFunctionParser as Record<string, unknown>, 'reassembleSplitEnvelopeBlock');
    expect(typeof fromLiteral).toBe('function');
    expect(fromJson).toBe(fromLiteral);
  });

  it('stitches split v2 @@DW_CALL across <pre>/<p>/.aiModeUiCodeBlock__Container and reconstructs inner language fences', () => {
    const reassemble = getOptionalFn<(el: HTMLElement, content: string) => unknown>(
      literalCommand as Record<string, unknown>,
      'reassembleSplitEnvelopeBlock',
    );
    expect(typeof reassemble).toBe('function');

    // Split across pre1 + p + pre2
    const turn = makeTurn();
    const pre1 = document.createElement('pre');
    pre1.textContent = `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.edit","path":"doc.md","mode":"write"}\n@@DW_PART ${TOKEN} content\nIntro line`;
    const midP = document.createElement('p');
    midP.textContent = 'Middle paragraph';
    const pre2 = document.createElement('pre');
    pre2.textContent = `@@DW_END ${TOKEN} 1`;
    turn.append(pre1, midP, pre2);

    const stitched = asEnvelopeText(reassemble!(pre1, pre1.textContent));
    expect(stitched).toBeTruthy();
    expect(stitched).toContain('Intro line');
    expect(stitched).toContain('Middle paragraph');
    expect(stitched).toContain(`@@DW_END ${TOKEN} 1`);
    expect(jsonFunctionParser.extractJSONParameters(stitched!).content).toContain('Middle paragraph');

    // Split across .aiModeUiCodeBlock__Container with language-js intermediate <pre><code>
    const gTurn = document.createElement('div');
    gTurn.setAttribute('data-container-id', 'main-col');
    gTurn.innerHTML = [
      `<div class="aiModeUiCodeBlock__Container"><pre><code>@@DW_CALL ${TOKEN} {"id":2,"tool":"dreamwalk.edit","path":"doc.md","mode":"write"}\n@@DW_PART ${TOKEN} content\nBefore code</code></pre></div>`,
      `<div class="aiModeUiCodeBlock__Container"><pre><code class="language-js">const x = 1;</code></pre></div>`,
      `<div class="aiModeUiCodeBlock__Container"><pre><code>After code\n@@DW_END ${TOKEN} 2</code></pre></div>`,
    ].join('');
    document.body.appendChild(gTurn);
    const firstGooglePre = gTurn.querySelector('pre')!;
    const gStitched = asEnvelopeText(reassemble!(firstGooglePre, firstGooglePre.textContent ?? ''));
    expect(gStitched).toBeTruthy();
    expect(gStitched).toContain('```js\nconst x = 1;\n```');
    expect(gStitched).toContain('After code');
    expect(jsonFunctionParser.extractJSONParameters(gStitched!).content).toContain('```js\nconst x = 1;\n```');
  });

  it('aborts reassembly on competing call start, token/id mismatch, or legacy parameter_start', () => {
    const reassemble = getOptionalFn<(el: HTMLElement, content: string) => unknown>(
      literalCommand as Record<string, unknown>,
      'reassembleSplitEnvelopeBlock',
    );
    expect(typeof reassemble).toBe('function');

    // Competing @@DW_CALL
    const t1 = makeTurn();
    const p1 = document.createElement('pre');
    p1.textContent = `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\necho a`;
    const competing = document.createElement('pre');
    competing.textContent = `@@DW_CALL ${TOKEN} {"id":2,"tool":"dreamwalk.sh","timeout_ms":30000}\necho b\n@@DW_END ${TOKEN} 2`;
    const tail1 = document.createElement('pre');
    tail1.textContent = `@@DW_END ${TOKEN} 1`;
    t1.append(p1, competing, tail1);
    expect(reassemble!(p1, p1.textContent)).toBeNull();

    // Competing function_call_start
    const t2 = makeTurn();
    const p2 = document.createElement('pre');
    p2.textContent = `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\necho a`;
    const competingLegacy = document.createElement('pre');
    competingLegacy.textContent = '{"type":"function_call_start","name":"x","call_id":9}';
    const tail2 = document.createElement('pre');
    tail2.textContent = `@@DW_END ${TOKEN} 1`;
    t2.append(p2, competingLegacy, tail2);
    expect(reassemble!(p2, p2.textContent)).toBeNull();

    // Token/id mismatch
    const t3 = makeTurn();
    const p3 = document.createElement('pre');
    p3.textContent = `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}\necho a`;
    const wrongTail = document.createElement('pre');
    wrongTail.textContent = `@@DW_END ${TOKEN} 99`;
    t3.append(p3, wrongTail);
    expect(reassemble!(p3, p3.textContent)).toBeNull();

    // Legacy parameter_start
    const t4 = makeTurn();
    const p4 = document.createElement('pre');
    p4.textContent = [
      '{"type":"function_call_start","name":"desktop.start_process","call_id":13}',
      '{"type":"parameter","key":"timeout_ms","value":30000}',
      '{"type":"parameter_start","key":"command","delimiter":"END_13"}',
      'echo a',
    ].join('\n');
    const tail4 = document.createElement('pre');
    tail4.textContent = 'END_13\n{"type":"function_call_end","call_id":13}';
    t4.append(p4, tail4);
    expect(reassemble!(p4, p4.textContent)).toBeNull();
  });

  it('renderFunctionCall auto-reassembles split v2 @@DW_CALL, hides merged siblings, and extracts stitched params', () => {
    const turn = makeTurn();
    const pre1 = document.createElement('pre');
    pre1.textContent = `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.edit","path":"note.md","mode":"write"}\n@@DW_PART ${TOKEN} content\nHeader`;
    const midP = document.createElement('p');
    midP.textContent = 'Stitched middle line';
    const pre2 = document.createElement('pre');
    pre2.textContent = `Footer\n@@DW_END ${TOKEN} 1`;
    turn.append(pre1, midP, pre2);

    expect(renderFunctionCall(pre1, { current: false })).toBe(true);
    const blockId = pre1.getAttribute('data-block-id')!;
    const card = (getCardHost(blockId)?.card ??
      document.querySelector(`.function-block[data-block-id="${blockId}"]`)) as HTMLDivElement;
    expect(card).toBeTruthy();
    expect(card.classList.contains('function-complete')).toBe(true);
    expect(card.dataset.splitReassembled).toBe('true');
    expect(card.querySelector('.execute-button')).toBeTruthy();

    expect(midP.getAttribute('data-dw-merged-into')).toBe(blockId);
    expect(midP.style.display).toBe('none');
    expect(pre2.getAttribute('data-dw-merged-into')).toBe(blockId);
    expect(pre2.style.display).toBe('none');

    expect(card.textContent).toContain('Stitched middle line');
    expect(card.textContent).toContain('Footer');
  });

  it('keeps legacy parameter_start split blocks un-stitched with enriched diagnostic text', () => {
    const lastLine = '```rust';
    const prefix = [
      '{"type":"function_call_start","name":"desktop.start_process","call_id":13}',
      '{"type":"parameter","key":"timeout_ms","value":30000}',
      '{"type":"parameter_start","key":"command","delimiter":"END_13"}',
      'echo "hello"',
      lastLine,
    ].join('\n');

    // tail-match
    const tTail = makeTurn();
    const preTail = document.createElement('pre');
    preTail.textContent = prefix;
    const mid = document.createElement('p');
    mid.textContent = 'let x = 0;';
    const endPre = document.createElement('pre');
    endPre.textContent = 'END_13\n{"type":"function_call_end","call_id":13}';
    tTail.append(preTail, mid, endPre);

    expect(renderFunctionCall(preTail, { current: false })).toBe(true);
    const tailBlockId = preTail.getAttribute('data-block-id')!;
    const tailCard = (getCardHost(tailBlockId)?.card ??
      document.querySelector(`.function-block[data-block-id="${tailBlockId}"]`)) as HTMLDivElement;
    const tailWarn = tailCard.querySelector('.literal-error[data-split-fence="true"]')?.textContent ?? '';
    expect(tailCard.querySelector('.execute-button')).toBeNull();
    expect(tailWarn).toContain('5');
    expect(tailWarn).toContain(lastLine);
    expect(tailWarn).toContain('END_13');
    expect(tailWarn).toContain('~~~text');
    expect(tailWarn).toContain('"encoding":"base64"');

    // sibling-content
    const tSib = makeTurn();
    const preSib = document.createElement('pre');
    preSib.textContent = prefix;
    const prose = document.createElement('p');
    prose.textContent = 'rust prose';
    tSib.append(preSib, prose);

    expect(renderFunctionCall(preSib, { current: false })).toBe(true);
    const sibBlockId = preSib.getAttribute('data-block-id')!;
    const sibCard = (getCardHost(sibBlockId)?.card ??
      document.querySelector(`.function-block[data-block-id="${sibBlockId}"]`)) as HTMLDivElement;
    const sibWarn = sibCard.querySelector('.literal-error[data-split-fence="true"]')?.textContent ?? '';
    expect(sibCard.querySelector('.execute-button')).toBeNull();
    expect(sibWarn).toContain('END_13');
    expect(sibWarn).toContain('~~~text');
    expect(sibWarn).toContain('"encoding":"base64"');
    expect(sibWarn).not.toBe(tailWarn);
  });

  it('produces pinpoint Invalid @@DW_CALL header errors naming the offending field', () => {
    const cases: Array<[string, RegExp, string]> = [
      [
        `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000,"extra":true}\necho hi\n@@DW_END ${TOKEN} 1`,
        /extra/,
        'unexpected key',
      ],
      [
        `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":0}\necho hi\n@@DW_END ${TOKEN} 1`,
        /timeout_ms/,
        'invalid timeout_ms',
      ],
      [
        `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000,"shell":""}\necho hi\n@@DW_END ${TOKEN} 1`,
        /shell/,
        'invalid shell',
      ],
      [`@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.read","path":""}\n@@DW_END ${TOKEN} 1`, /path/, 'invalid path'],
      [
        `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.edit","path":"a.ts","mode":"hashline","snapshot":"bad"}\n@@DW_PART ${TOKEN} patch\nPUT 1.=1:\n+x\n@@DW_END ${TOKEN} 1`,
        /snapshot/,
        'invalid snapshot',
      ],
      [
        `@@DW_CALL ${TOKEN} {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000,"encoding":"hex"}\necho hi\n@@DW_END ${TOKEN} 1`,
        /encoding/,
        'invalid encoding',
      ],
      [
        `@@DW_CALL ${TOKEN} {"id":0,"tool":"dreamwalk.sh","timeout_ms":30000}\necho hi\n@@DW_END ${TOKEN} 0`,
        /\bid\b/,
        'invalid id',
      ],
      [
        `@@DW_CALL ${TOKEN} {"id":1,"tool":"","timeout_ms":30000}\necho hi\n@@DW_END ${TOKEN} 1`,
        /\btool\b/,
        'invalid tool',
      ],
      [
        `@@DW_CALL ${TOKEN} {"id":1,"id":2,"tool":"dreamwalk.sh","timeout_ms":30000}\necho hi\n@@DW_END ${TOKEN} 1`,
        /duplicate|\bid\b/i,
        'duplicate key',
      ],
    ];

    for (const [block, pattern, label] of cases) {
      const res = literalCommand.literalRows(block);
      expect(res.finalError, label).toBe(true);
      expect(res.error, label).toMatch(/^Invalid @@DW_CALL header:/);
      expect(res.error, label).toMatch(pattern);
      if (label === 'unexpected key') {
        expect(res.error, label).toMatch(/allowed/i);
      }
    }
  });
});

describe('P1: sanitized block text and adapter extraction hook', () => {
  afterEach(() => {
    const setExtractor = getOptionalFn<(fn: ((el: HTMLElement) => string | null) | null) => void>(
      jsonFunctionParser as Record<string, unknown>,
      'setCodeBlockTextExtractor',
    );
    setExtractor?.(null);
    document.body.innerHTML = '';
  });

  it('strips citation nodes, icons, buttons, toolbars, and ZWSP while preserving BOM and emoji ZWJ sequences', () => {
    const extractSanitized = getOptionalFn<(el: HTMLElement) => string>(
      jsonFunctionParser as Record<string, unknown>,
      'extractSanitizedBlockText',
    );
    expect(typeof extractSanitized).toBe('function');

    const pre = document.createElement('pre');
    pre.innerHTML = `<code>\uFEFFecho "👨‍👩‍👧"\u200B<sup data-turn-source-index="2">2</sup><span data-citation="true">[1]</span><span class="citation">[2]</span><svg><path d="M0 0"></path></svg><button>Copy</button><span role="button">Run</span><div role="toolbar">Actions</div></code>`;
    document.body.appendChild(pre);

    for (const [label, fn] of [
      ['jsonBlockText', jsonFunctionParser.jsonBlockText],
      ['extractSanitizedBlockText', extractSanitized!],
    ] as const) {
      const text = fn(pre);
      expect(text, label).toBe('\uFEFFecho "👨‍👩‍👧"');
      expect(text, label).not.toContain('\u200B');
      expect(text, label).toContain('\uFEFF');
      expect(text, label).toContain('\u200D');
    }
  });

  it('prefers data-raw-code / data-code attributes on <pre> or enclosing code block wrappers', () => {
    const preRaw = document.createElement('pre');
    preRaw.setAttribute('data-raw-code', 'RAW_ON_PRE');
    preRaw.innerHTML = '<code>DOM_TEXT</code>';
    expect(jsonFunctionParser.jsonBlockText(preRaw)).toBe('RAW_ON_PRE');

    for (const wrapperHtml of [
      '<div class="aiModeUiCodeBlock__Container" data-code="FROM_AI_MODE"><pre><code>DOM</code></pre></div>',
      '<code-block data-raw-code="FROM_CODE_BLOCK"><pre><code>DOM</code></pre></code-block>',
      '<div data-code-block="true" data-code="FROM_DATA_CODE_BLOCK"><pre><code>DOM</code></pre></div>',
    ]) {
      const host = document.createElement('div');
      host.innerHTML = wrapperHtml;
      const pre = host.querySelector('pre')!;
      const expected = /="(FROM_[^"]+)"/.exec(wrapperHtml)![1]!;
      expect(jsonFunctionParser.jsonBlockText(pre), wrapperHtml).toBe(expected);
    }
  });

  it('uses setCodeBlockTextExtractor when it returns non-null and falls back to DOM extraction on null', () => {
    const setExtractor = getOptionalFn<(fn: ((el: HTMLElement) => string | null) | null) => void>(
      jsonFunctionParser as Record<string, unknown>,
      'setCodeBlockTextExtractor',
    );
    expect(typeof setExtractor).toBe('function');

    const pre = document.createElement('pre');
    pre.innerHTML = '<code>DOM_FALLBACK</code>';
    document.body.appendChild(pre);

    setExtractor!(el => (el === pre ? 'FROM_ADAPTER_HOOK' : null));
    expect(jsonFunctionParser.jsonBlockText(pre)).toBe('FROM_ADAPTER_HOOK');

    setExtractor!(() => null);
    expect(jsonFunctionParser.jsonBlockText(pre)).toBe('DOM_FALLBACK');
  });

  it('exposes BaseAdapterPlugin.prototype.extractCodeBlockText returning null by default', () => {
    const method = (BaseAdapterPlugin.prototype as unknown as Record<string, unknown>).extractCodeBlockText;
    expect(typeof method).toBe('function');
    const pre = document.createElement('pre');
    expect((method as (el: HTMLElement) => string | null).call({}, pre)).toBeNull();
  });
});

describe('P2: compact prompt guidance for base64 encoding and edit/sh caps', () => {
  const coreTools3 = [
    { name: 'dreamwalk.read', schema: '{}', description: 'Read a file' },
    { name: 'dreamwalk.edit', schema: '{}', description: 'Edit or write a file' },
    { name: 'dreamwalk.sh', schema: '{}', description: 'Run a shell command' },
  ];

  const hashlineTools4 = BUILTIN_TOOLS.map(tool => ({
    name: `dreamwalk.${tool.name}`,
    description: tool.description,
    schema: JSON.stringify(tool.inputSchema),
  }));

  const hashlineTools3 = hashlineTools4.filter(t => t.name !== 'dreamwalk.search');

  beforeEach(() => {
    resetSessionDelimiterForTests();
  });

  afterEach(() => {
    resetSessionDelimiterForTests();
  });

  it('core suite guides base64, dreamwalk.edit routing, sh line caps, and respects length budgets', () => {
    for (const [label, tools, os, host, rtk, maxLen] of [
      ['3-tool legacy unix', coreTools3, 'unix', undefined, false, 1250],
      ['3-tool hashline unix', hashlineTools3, 'unix', undefined, false, 1250],
      ['4-tool hashline windows+claude', hashlineTools4, 'windows', 'claude.ai', false, 1450],
      ['4-tool rtk unix', hashlineTools4, 'unix', undefined, true, 1600],
    ] as const) {
      const prompt = generateInstructionsCompact(tools, undefined, false, os, host, rtk);
      expect(prompt.length, label).toBeLessThanOrEqual(maxLen);
      expect(prompt, label).toContain('"encoding":"base64"');
      expect(prompt, label).toMatch(/dreamwalk\.edit/i);
      expect(prompt, label).toMatch(/1 file\/call/i);
      expect(prompt, label).toMatch(/no\s+(?:`?sh`?\s+)?heredocs?/i);
      expect(prompt, label).toMatch(/<\s*40\s*lines/i);
      expect(prompt, label).toContain('batch all necessary terminal commands');
      if (os === 'windows') {
        expect(prompt, label).toContain('Windows PowerShell');
      }
    }
  });

  it('single-tool guidance includes base64, file write caps, ~~~~text, preserves batch rule, and stays <= 1400', () => {
    const startProcessTool = [{ name: 'desktop.start_process', schema: '{}', description: 'Run a command' }];
    const shOnlyTool = [{ name: 'dreamwalk.sh', schema: '{}', description: 'Run a command' }];

    for (const tools of [startProcessTool, shOnlyTool]) {
      const prompt = generateInstructionsCompact(tools, undefined, false, 'unix');
      const label = tools[0]!.name;
      expect(prompt.length, label).toBeLessThanOrEqual(1400);
      expect(prompt, label).toContain('"encoding":"base64"');
      expect(prompt, label).toMatch(/(?:<=|≤)\s*1 file\/call/i);
      expect(prompt, label).toMatch(/<\s*120\s*lines/i);
      expect(prompt, label).toContain('~~~~text');
      if (label === 'desktop.start_process') {
        expect(prompt, label).toMatch(/batch all necessary terminal commands.*ONE desktop\.start_process call/i);
      }
    }
  });
});
