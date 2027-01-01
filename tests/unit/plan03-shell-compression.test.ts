import { validateShellBoundary } from '../../pages/content/src/services/result-markdown';
import { describe, expect, it } from 'vitest';
import { compressRepeatedShellInline, resultArtifacts } from '../../pages/content/src/services/result-artifacts';

describe('Plan 3: compressRepeatedShellInline', () => {
  const wrap = (body: string) => `<function_result call_id="42">\n${body}\n</function_result>`;
  const header = '[exit 0 · 12ms]';

  it('only shortens exact successful stdout with matching metadata', () => {
    const meta = { exitCode: 0, signal: null, timedOut: false, stderr: '', stdout: 'abc', durationMs: 12 };
    const text = header + String.fromCharCode(10) + 'abc';
    expect(validateShellBoundary(text, meta)).toEqual({ headerEnd: header.length, exitCode: 0 });
    for (const patch of [
      { stdout: 'other' },
      { stderr: 'warn' },
      { durationMs: 13 },
      { job_id: 'job_123' },
      { signal: 'SIGTERM' },
    ]) {
      expect(validateShellBoundary(text, { ...meta, ...patch })).toBeUndefined();
    }
  });

  it('collapses 100 identical 24-byte progress lines by >=50% and preserves exact recovery via artifact store', () => {
    const progress = 'progress: step complete!'; // 24 bytes
    const body = [header, 'START: unique first line', ...Array(100).fill(progress), 'WARN: unique final warning'].join(
      '\n',
    );
    const raw = wrap(body);
    const res = compressRepeatedShellInline(raw, {
      callId: '42',
      fileName: 'dw-result-42-sh.txt',
      boundary: { headerEnd: header.length, exitCode: 0 },
      sessionToken: 'ABC123',
      lookupAvailable: true,
      controlPayload: raw,
    });

    expect(res.compressed).toBe(true);
    expect(res.deliveredBytes).toBeLessThan(res.originalBytes * 0.5);
    expect(res.payload).toContain(header);
    expect(res.payload).toContain('START: unique first line');
    expect(res.payload).toContain(progress);
    expect(res.payload).toContain('99 identical lines omitted by Dreamwalk');
    expect(res.payload).toContain('WARN: unique final warning');
    expect(res.payload).toContain('get_tool_result_range');

    // Verify exact byte-for-byte recovery via artifact store
    const store = resultArtifacts;
    store.clear();
    store.register('42', 'dw-result-42-sh.txt', res.originalBody);
    const page1 = store.getRange('42', 1, 200);
    expect(page1).not.toBeNull();
    expect(page1!.text).toBe(body);

    const savingsPct = ((1 - res.deliveredBytes / res.originalBytes) * 100).toFixed(1);
    console.log(
      `PLAN03_BENCH: control_bytes=${res.originalBytes} delivered_bytes=${res.deliveredBytes} savings_pct=${savingsPct}% ratio=${(res.originalBytes / res.deliveredBytes).toFixed(2)}x`,
    );
  });

  it('preserves distinct lines verbatim when counters or timestamps differ', () => {
    const body = [header, ...Array.from({ length: 50 }, (_, i) => `tick ${i} ok`)].join('\n');
    const raw = wrap(body);
    const res = compressRepeatedShellInline(raw, {
      callId: '43',
      fileName: 'dw-result-43-sh.txt',
      boundary: { headerEnd: header.length, exitCode: 0 },
      sessionToken: 'ABC123',
      lookupAvailable: true,
      controlPayload: raw,
    });
    expect(res.compressed).toBe(false);
    expect(res.payload).toBe(raw);
  });

  it('fails open byte-for-byte on nonzero exit, missing lookup, tiny output, or control characters', () => {
    const repeated = Array(10).fill('same line here!').join('\n');
    const errHeader = '[exit 1 · 12ms]';
    const errRaw = wrap(`${errHeader}\n${repeated}`);
    expect(
      compressRepeatedShellInline(errRaw, {
        callId: '44',
        fileName: 'f.txt',
        boundary: { headerEnd: errHeader.length, exitCode: 0 },
        lookupAvailable: true,
        controlPayload: errRaw,
      }).compressed,
    ).toBe(false);

    const okRaw = wrap(`${header}\n${repeated}`);
    expect(
      compressRepeatedShellInline(okRaw, {
        callId: '45',
        fileName: 'f.txt',
        boundary: { headerEnd: header.length, exitCode: 0 },
        lookupAvailable: false,
        controlPayload: okRaw,
      }).payload,
    ).toBe(okRaw);

    const ansiRaw = wrap(`${header}\n${Array(40).fill('\u001b[32msame line\u001b[0m').join('\n')}`);
    expect(
      compressRepeatedShellInline(ansiRaw, {
        callId: '46',
        fileName: 'f.txt',
        boundary: { headerEnd: header.length, exitCode: 0 },
        lookupAvailable: true,
        controlPayload: ansiRaw,
      }).compressed,
    ).toBe(false);

    const tinyRaw = wrap(`${header}\na\na\na`);
    expect(
      compressRepeatedShellInline(tinyRaw, {
        callId: '47',
        fileName: 'f.txt',
        boundary: { headerEnd: header.length, exitCode: 0 },
        lookupAvailable: true,
        controlPayload: tinyRaw,
      }).compressed,
    ).toBe(false);
  });
});
