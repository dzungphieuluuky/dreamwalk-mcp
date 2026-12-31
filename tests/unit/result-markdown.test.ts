import { describe, expect, it } from 'vitest';

import * as resultMarkdown from '../../pages/content/src/services/result-markdown';
import { ResultDedup, toResultMarkdown } from '../../pages/content/src/services/result-markdown';
import { ResultArtifactStore } from '../../pages/content/src/services/result-artifacts';

type HashlineResultMarkdownModule = typeof resultMarkdown & {
  HASHLINE_READ_HEADER_RE?: RegExp;
  HASHLINE_BODY_BUDGET?: number;
  isHashlineReadContent?: (text: string) => boolean;
  stripHashlineSnapshot?: (text: string) => string;
};
type ResultMarkdownOptions = Parameters<typeof toResultMarkdown>[1] & { maxHashlineChars?: number };
const hashlineModule = resultMarkdown as HashlineResultMarkdownModule;
const OMITTED_NOTICE = ' (snapshot omitted: output truncated — reread a smaller start/end range with hashline:true)';

const EXAMPLE = `---
<function_result call_id="104">
Process started with PID 181273 (shell: /bin/bash)
Initial output:
   Compiling gen-burn v0.1.0 (/run/media/dung-pham/DATA/personal/ferroflow/crates/gen-burn)
    Finished \`test\` profile [unoptimized + debuginfo] target(s) in 5.12s
     Running unittests src/lib.rs (target/debug/build/gen-burn/7d5be411fa25b555/out/gen_burn-7d5be411fa25b555)

running 10 tests
..........
test result: ok. 10 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 17.92s

=== GIT STATUS ===
## main...upstream/main [ahead 38]
 M Cargo.lock
 M crates/gen-burn/Cargo.toml
A  crates/gen-burn/examples/fpo_gpu_learning.rs
A  crates/gen-burn/src/fpo_backend.rs
A  crates/gen-burn/src/fpo_objective.rs
 M crates/gen-burn/src/lib.rs
 M crates/gen-burn/src/policy.rs
M  rust/src/fpo.rs
 M rust/src/mlp.rs

✅ Process 181273 has finished execution
</function_result>`;

describe('toResultMarkdown', () => {
  it('structures the shell-tool example for an LLM reader', () => {
    const md = toResultMarkdown(EXAMPLE);
    expect(md.startsWith('# Tool result\n')).toBe(true);
    expect(md).toContain('| Call ID | 104 |');
    expect(md).toContain('| PID | 181273 |');
    expect(md).toContain('| Shell | /bin/bash |');
    expect(md).toContain('| Status | finished |');
    expect(md).toContain('## Summary\n\n- Tests: 10 passed, 0 failed, 0 ignored (finished in 17.92s)');
    expect(md).toContain('[10 passing tests collapsed]\ntest result: ok. 10 passed');
    expect(md).not.toContain('\n..........\n');
    expect(md).toContain('## Output\n\n```text\n   Compiling gen-burn v0.1.0');
    expect(md).toContain('## Git status\n\n```text\n## main...upstream/main [ahead 38]');
    expect(md).toContain('    Finished `test` profile');
    expect(md).not.toContain('=== GIT STATUS ===');
    expect(md).not.toContain('Initial output:');
    expect(md).not.toContain('<function_result');
    expect(md.endsWith('\n')).toBe(true);
  });

  it('strips ANSI escapes and falls back to a plain fenced body', () => {
    const md = toResultMarkdown('\u001b[31mboom\u001b[0m\n\n\n\nplain');
    expect(md).toBe('# Tool result\n\n```text\nboom\n\nplain\n```\n');
  });

  it('collapses passing cargo tests but keeps failures verbatim', () => {
    const md = toResultMarkdown(
      [
        'running 3 tests',
        'test a ... ok',
        'test b ... ok',
        'test c ... FAILED',
        '---- c stdout ----',
        'assertion failed: left == right',
        'test result: FAILED. 2 passed; 1 failed; 0 ignored; finished in 0.01s',
      ].join('\n'),
    );
    expect(md).toContain('[2 passing tests collapsed]\ntest result: FAILED.');
    expect(md).toContain('test c ... FAILED');
    expect(md).toContain('assertion failed: left == right');
    expect(md).not.toContain('test a ... ok');
    expect(md).toContain('- Tests: 2 passed, 1 failed, 0 ignored (finished in 0.01s)');
  });

  it('collapses pytest passed lines only when the summary banner is present', () => {
    const md = toResultMarkdown(
      [
        'tests/test_a.py::test_ok PASSED [ 50%]',
        'tests/test_a.py::test_also PASSED [100%]',
        '======================== 2 passed in 0.12s ========================',
      ].join('\n'),
    );
    expect(md).toContain('[2 passing tests collapsed]');
    expect(md).not.toContain('PASSED [');
    expect(md).toContain('- Tests: 2 passed in 0.12s');
    const unguarded = toResultMarkdown('tests/test_a.py::test_ok PASSED [100%]');
    expect(unguarded).toContain('PASSED [100%]');
  });

  it('collapses jest checks and go pass lines under their summary markers', () => {
    const jestMd = toResultMarkdown(
      ['✓ renders (12 ms)', '✓ clicks (3 ms)', 'Tests:       2 passed, 2 total'].join('\n'),
    );
    expect(jestMd).toContain('[2 passing tests collapsed]');
    expect(jestMd).toContain('- Tests: 2 passed, 2 total');
    expect(jestMd).not.toContain('✓ renders');
    const goMd = toResultMarkdown(
      [
        '=== RUN TestA',
        '--- PASS: TestA (0.00s)',
        '=== RUN TestB',
        '--- PASS: TestB (0.01s)',
        'ok\tpkg/example\t0.012s',
      ].join('\n'),
    );
    expect(goMd).toContain('[2 passing tests collapsed]');
    expect(goMd).not.toContain('=== RUN');
    expect(goMd).toContain('ok\tpkg/example');
  });

  it('flood gate resolves progress frames and folds duplicate lines', () => {
    const md = toResultMarkdown('Building 10%\rBuilding 20%\rBuilding 100%\nsame line\nsame line\nsame line\ndone');
    expect(md).toContain('Building 100%');
    expect(md).not.toContain('Building 10%');
    expect(md).toContain('same line ×3');
  });

  it('middle-elides oversized success bodies inside the char budget', () => {
    const body = Array.from({ length: 6000 }, (_, i) => `line-${String(i + 1).padStart(5, '0')}`).join('\n');
    const md = toResultMarkdown(body);
    expect(body.length).toBeGreaterThan(49000);
    expect(md.length).toBeLessThan(52000);
    expect(md).toContain('line-00001');
    expect(md).toContain('line-06000');
    expect(md).toContain('chars truncated');
    expect(md).not.toContain('line-03000');
  });

  it('applyCaps:false keeps oversized bodies complete for storage', () => {
    const body = Array.from({ length: 6000 }, (_, i) => `line-${String(i + 1).padStart(5, '0')}`).join('\n');
    const full = toResultMarkdown(body, { applyCaps: false });
    expect(full).toContain('line-03000');
    expect(full).not.toContain('chars truncated');
    expect(full.length).toBeGreaterThan(toResultMarkdown(body).length);
  });

  it('capScale shrinks the success budget proportionally', () => {
    const body = Array.from({ length: 6000 }, (_, i) => `line-${String(i + 1).padStart(5, '0')}`).join('\n');
    const half = toResultMarkdown(body, { capScale: 0.5 });
    expect(half.length).toBeLessThan(26000);
    expect(half).toContain('line-00001');
    expect(half).toContain('line-06000');
  });

  it('capScale shrinks the error excerpt with a 1000-char floor per side', () => {
    const md = toResultMarkdown(`ERROR: boom\n${'x'.repeat(30000)}`, { capScale: 0.25, isError: true });
    expect(md).toContain('ERROR: boom');
    expect(md.length).toBeLessThan(3500);
  });

  it('caps error bodies to a head+tail excerpt', () => {
    const md = toResultMarkdown(`ERROR: boom\n${'x'.repeat(30000)}`, { isError: true });
    expect(md).toContain('ERROR: boom');
    expect(md).toContain('chars removed');
    expect(md.length).toBeLessThan(12000);
  });

  it('uses the normal success budget when non-error output starts with ERROR:', () => {
    const md = toResultMarkdown(`ERROR: boom\n${'x'.repeat(30000)}`);
    expect(md).toContain('ERROR: boom');
    expect(md).not.toContain('chars removed');
    expect(md.length).toBeGreaterThan(20000);
  });

  it('widens the fence when the body already contains backticks', () => {
    const md = toResultMarkdown('before\n```\ncode\n```\nafter');
    expect(md).toContain('````text\nbefore');
    expect(md).toContain('````\n');
  });

  it('preserves payload after a literal </function_result> inside a wrapped result', () => {
    const payload = [
      "const closeTag = '</function_result>';",
      'const re = /<function_result[^>]*>([\\s\\S]*?)<\\/function_result>/;',
      "const tail = 'preserved-after-inner-close';",
    ].join('\n');
    const raw = `---\n<function_result call_id="42">\n${payload}\n</function_result>\n`;

    for (const md of [toResultMarkdown(raw), toResultMarkdown(raw, { applyCaps: false })]) {
      expect(md).toContain('| Call ID | 42 |');
      expect(md).toContain("const closeTag = '</function_result>';");
      expect(md).toContain("const tail = 'preserved-after-inner-close';");
      expect(md).not.toContain('<function_result call_id="42">');
    }
  });

  it('preserves trailing content when a literal </function_result> appears inside an unclosed wrapper', () => {
    const raw = '<function_result call_id="99">\nbefore </function_result> after-literal-close';
    const md = toResultMarkdown(raw);
    expect(md).toContain('after-literal-close');
  });
});

describe('ResultDedup', () => {
  const body = toResultMarkdown(Array.from({ length: 30 }, (_, i) => `output line ${i + 1}`).join('\n'));

  it('first delivery passes through, exact repeat becomes a stub', () => {
    const dedup = new ResultDedup();
    expect(dedup.stubFor('1', 'mcp-1.md', body)).toBeNull();
    const stub = dedup.stubFor('2', 'mcp-2.md', body);
    expect(stub).toContain('Duplicate of `mcp-1.md`');
    expect(stub).toContain('call_id 1');
    expect(stub!.length).toBeLessThan(body.length);
  });

  it('distinct bodies are never stubbed', () => {
    const dedup = new ResultDedup();
    expect(dedup.stubFor('1', 'mcp-1.md', body)).toBeNull();
    expect(dedup.stubFor('2', 'mcp-2.md', toResultMarkdown('different output'))).toBeNull();
  });

  it('error results are exempt from stubbing', () => {
    const dedup = new ResultDedup();
    const errorBody = toResultMarkdown('ERROR: boom', { isError: true });
    expect(dedup.stubFor('1', 'mcp-1.md', errorBody, true)).toBeNull();
    expect(dedup.stubFor('2', 'mcp-2.md', errorBody, true)).toBeNull();
    // Non-error output containing ERROR: prose is still deduplicated normally.
    expect(dedup.stubFor('3', 'mcp-3.md', errorBody, false)).toBeNull();
    expect(dedup.stubFor('4', 'mcp-4.md', errorBody, false)).toContain('Duplicate of `mcp-3.md`');
  });

  it('same file name re-delivery is not stubbed as its own duplicate', () => {
    const dedup = new ResultDedup();
    expect(dedup.stubFor('1', 'mcp-1.md', body)).toBeNull();
    expect(dedup.stubFor('1', 'mcp-1.md', body)).toBeNull();
  });

  it('evicts oldest entries past the cap', () => {
    const dedup = new ResultDedup();
    expect(dedup.stubFor('0', 'mcp-0.md', body)).toBeNull();
    for (let i = 1; i <= 70; i++) {
      expect(dedup.stubFor(String(i), `mcp-${i}.md`, toResultMarkdown(`body ${i}`))).toBeNull();
    }
    expect(dedup.stubFor('99', 'mcp-99.md', body)).toBeNull();
  });
});

describe('Phase 5 Hashline protection in result-markdown', () => {
  const TAG = 'A7F29C81D402';
  const HAZARD_LINES = [
    'Process started with PID 42 (shell: /bin/bash)',
    'Initial output:',
    '=== HEADING ===',
    '  leading and trailing spaces  ',
    '\ttrailing tab\t',
    'before\rafter',
    '\u001b[31mred\u001b[0m',
    '',
    '',
    'same line',
    'same line',
    'same line',
    'running 2 tests\ntest a ... ok\ntest result: ok. 2 passed; 0 failed; 0 ignored; finished in 0.1s',
    '✅ Process 42 has finished execution',
    `literal #${TAG} in file content`,
  ].flatMap(entry => entry.split('\n'));

  function makeHashlineBody(lines: string[], tag = TAG, path = 'src/hazard.ts'): string {
    const header = `[${path}#${tag} · lines 1-${lines.length} of ${lines.length}]`;
    return `${header}\n${lines.map((line, i) => `${i + 1}: ${line}`).join('\n')}`;
  }

  it('exports HASHLINE_READ_HEADER_RE, HASHLINE_BODY_BUDGET, isHashlineReadContent, and stripHashlineSnapshot', () => {
    const headerRe = hashlineModule.HASHLINE_READ_HEADER_RE;
    expect(headerRe).toBeInstanceOf(RegExp);
    expect(headerRe!.test(`[src/app.ts#${TAG} · lines 1-10 of 10]`)).toBe(true);
    expect(headerRe!.test(`[a b.ts#0123456789AB · lines 0-0 of 0]\n`)).toBe(true);
    expect(headerRe!.test(`[src/app.ts#a7f29c81d402 · lines 1-10 of 10]`)).toBe(false);
    expect(headerRe!.test(`[src/app.ts#A7F29C81D40 · lines 1-10 of 10]`)).toBe(false);
    expect(headerRe!.test(`not a header [${TAG}]`)).toBe(false);

    expect(hashlineModule.HASHLINE_BODY_BUDGET).toBe(262_144);

    const isHashline = hashlineModule.isHashlineReadContent;
    expect(typeof isHashline).toBe('function');
    const raw = makeHashlineBody(['alpha', 'beta']);
    const wrapped = `---\n<function_result call_id="7">\n${raw}\n</function_result>`;
    const formatted =
      '# Tool result\n\n| Field | Value |\n| --- | --- |\n| Call ID | 7 |\n\n```text\n' + raw + '\n```\n';
    const widenedFence = '# Tool result\n\n````text\n' + raw + '\n````\n';
    expect(isHashline!(raw)).toBe(true);
    expect(isHashline!(wrapped)).toBe(true);
    expect(isHashline!(formatted)).toBe(true);
    expect(isHashline!(widenedFence)).toBe(true);
    expect(isHashline!('ordinary output')).toBe(false);
    expect(isHashline!('# Tool result\n\n```text\nprefix line\n' + raw + '\n```\n')).toBe(false);

    const strip = hashlineModule.stripHashlineSnapshot;
    expect(typeof strip).toBe('function');
    const withBodyTag = makeHashlineBody([`keep #${TAG} in body`]);
    const stripped = strip!(withBodyTag);
    expect(stripped).toContain(`[src/hazard.ts${OMITTED_NOTICE} · lines 1-1 of 1]`);
    expect(stripped).toContain(`1: keep #${TAG} in body`);
  });

  it('preserves Hashline read headers and numbered rows verbatim across shell-like hazards', () => {
    const rawBody = makeHashlineBody(HAZARD_LINES);
    const wrapped = `---\n<function_result call_id="77">\n${rawBody}\n</function_result>`;
    const md = toResultMarkdown(wrapped);

    expect(md).toContain('| Call ID | 77 |');
    expect(md).not.toContain('| PID |');
    expect(md).not.toContain('| Status | finished |');
    expect(md).not.toContain('## Summary');
    expect(md).not.toContain('## Heading');
    expect(md).not.toContain('passing tests collapsed');
    expect(md).not.toContain('same line ×3');
    expect(md).toContain(`\`\`\`text\n${rawBody}\n\`\`\``);
    expect(md).toContain('\u001b[31mred\u001b[0m');
    expect(md).toContain('before\rafter');
    expect(md).toContain('  leading and trailing spaces  ');
    expect(md).toContain('\ttrailing tab\t');
  });

  it('keeps normal error handling when isError is true even if output looks like a Hashline header', () => {
    const raw = makeHashlineBody([`ERROR: boom`, 'x'.repeat(20_000)]);
    const md = toResultMarkdown(raw, { isError: true });
    expect(md).toContain('chars removed');
    expect(md.length).toBeLessThan(12_000);
  });

  it('skips 49k success cap and capScale for Hashline reads within maxHashlineChars', () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `row-${String(i + 1).padStart(4, '0')} ${'x'.repeat(42)}`);
    const raw = makeHashlineBody(lines, TAG, 'src/large.ts');
    expect(raw.length).toBeGreaterThan(49_000);
    expect(raw.length).toBeLessThan(262_144);

    const md = toResultMarkdown(raw, { capScale: 0.25 });
    expect(md).toContain(`[src/large.ts#${TAG} · lines 1-1200 of 1200]`);
    expect(md).toContain('1200: row-1200');
    expect(md).toContain('600: row-0600');
    expect(md).not.toContain('chars truncated');
    expect(md).not.toContain(OMITTED_NOTICE);
  });

  it('middle-elides and strips snapshot tag when Hashline read exceeds maxHashlineChars or default 262144 cap', () => {
    const smallLines = Array.from({ length: 40 }, (_, i) => `line-${String(i + 1).padStart(3, '0')} ${'a'.repeat(20)}`);
    const smallRaw = makeHashlineBody(smallLines, TAG, 'src/capped.ts');
    const customCapped = toResultMarkdown(smallRaw, { maxHashlineChars: 600 } as ResultMarkdownOptions);
    expect(customCapped).toContain('chars truncated');
    expect(customCapped).toContain(OMITTED_NOTICE);
    expect(customCapped).not.toMatch(/#[A-F0-9]{12}/);

    const hugeLines = Array.from({ length: 3000 }, (_, i) => `big-${String(i + 1).padStart(4, '0')} ${'z'.repeat(90)}`);
    const hugeRaw = makeHashlineBody(hugeLines, TAG, 'src/huge.ts');
    expect(hugeRaw.length).toBeGreaterThan(262_144);

    const defaultCapped = toResultMarkdown(hugeRaw);
    expect(defaultCapped).toContain('chars truncated');
    expect(defaultCapped).toContain(OMITTED_NOTICE);
    expect(defaultCapped).not.toMatch(/#[A-F0-9]{12}/);

    const uncapped = toResultMarkdown(hugeRaw, { applyCaps: false });
    expect(uncapped).toContain(`[src/huge.ts#${TAG} · lines 1-3000 of 3000]`);
    expect(uncapped).not.toContain('chars truncated');
    expect(uncapped).not.toContain(OMITTED_NOTICE);
  });

  it('ResultDedup bypasses raw and markdown-formatted Hashline reads while still stubbing ordinary output', () => {
    const dedup = new ResultDedup();
    const rawHashline = makeHashlineBody(Array.from({ length: 30 }, (_, i) => `code line ${i + 1}`));
    const mdHashline = toResultMarkdown(rawHashline);

    dedup.record('1', 'mcp-1.md', rawHashline);
    expect(dedup.peekStubFor('2', 'mcp-2.md', rawHashline)).toBeNull();
    expect(dedup.stubFor('2', 'mcp-2.md', rawHashline)).toBeNull();

    dedup.record('3', 'mcp-3.md', mdHashline);
    expect(dedup.peekStubFor('4', 'mcp-4.md', mdHashline)).toBeNull();
    expect(dedup.stubFor('4', 'mcp-4.md', mdHashline)).toBeNull();

    const ordinary = toResultMarkdown(Array.from({ length: 30 }, (_, i) => `plain ${i + 1}`).join('\n'));
    expect(dedup.stubFor('5', 'mcp-5.md', ordinary)).toBeNull();
    expect(dedup.stubFor('6', 'mcp-6.md', ordinary)).toContain('Duplicate of `mcp-5.md`');
  });
});

describe('Phase A smart tool-output compressors', () => {
  it('collapses 3+ consecutive internal stack frames while preserving user frames', () => {
    const trace = [
      'TypeError: Cannot read properties of undefined',
      '    at handler (/app/src/server.ts:42:10)',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
      '    at runMicrotasks (node:internal/timers:12:3)',
      '    at Layer.handle (node_modules/express/lib/router/layer.js:95:5)',
      '    at render (webpack-internal:///./src/App.tsx:10:1)',
      '    at caller (/app/src/index.ts:8:3)',
    ].join('\n');
    const md = toResultMarkdown(trace);
    expect(md).toContain('at handler (/app/src/server.ts:42:10)');
    expect(md).toContain('at caller (/app/src/index.ts:8:3)');
    expect(md).toContain('... (4 internal frames collapsed)');
    expect(md).not.toContain('node_modules/express/lib/router/layer.js');
  });

  it('anchors error truncation on high-signal failure lines inside the middle of a long log', () => {
    const head = 'setup '.repeat(400);
    const fillerBefore = Array.from({ length: 200 }, (_, i) => `ok step ${i}`).join('\n');
    const cluster = [
      'ctx before 1',
      'ctx before 2',
      'AssertionError: expected 42 to equal 99',
      'ctx after 1',
      'ctx after 2',
    ].join('\n');
    const fillerAfter = Array.from({ length: 200 }, (_, i) => `cleanup step ${i}`).join('\n');
    const tail = 'exit summary '.repeat(260);
    const raw = `${head}\n${fillerBefore}\n${cluster}\n${fillerAfter}\n${tail}`;
    const md = toResultMarkdown(raw, { isError: true });
    expect(md).toContain('chars removed');
    expect(md).toContain('AssertionError: expected 42 to equal 99');
    expect(md).toContain('ctx before 1');
    expect(md).toContain('ctx after 2');
    expect(md).toContain('exit summary');
  });

  it('compacts large JSON payloads and skips Hashline file reads', () => {
    const payload = {
      keep: 'yes',
      zero: 0,
      flag: false,
      dropNull: null,
      dropEmpty: '',
      dropArr: [],
      items: Array.from({ length: 30 }, (_, i) => ({ id: i, label: `item-${i}`, empty: '' })),
    };
    const pretty = JSON.stringify(payload, null, 2);
    expect(pretty.length).toBeGreaterThan(2_000);
    const md = toResultMarkdown(pretty);
    expect(md).toContain('"keep":"yes"');
    expect(md).toContain('"zero":0');
    expect(md).toContain('"flag":false');
    expect(md).not.toContain('dropNull');
    expect(md).not.toContain('dropEmpty');
    expect(md).not.toContain('dropArr');
    expect(md).toContain('… (+23 more items)');
    expect(md.length).toBeLessThan(pretty.length);

    const hashlineJson = `[src/config.json#ABCDEF012345 · lines 1-20 of 20]\n${pretty}`;
    const hashlineMd = toResultMarkdown(hashlineJson);
    expect(hashlineMd).toContain('"dropNull": null');
    expect(hashlineMd).not.toContain('more items');
  });

  it('caps ordinary success output at 24k chars while keeping HASHLINE_BODY_BUDGET at 262144', () => {
    expect(hashlineModule.HASHLINE_BODY_BUDGET).toBe(262_144);
    const big = Array.from({ length: 1000 }, (_, i) => `line-${i} ${'x'.repeat(40)}`).join('\n');
    expect(big.length).toBeGreaterThan(40_000);
    const md = toResultMarkdown(big);
    expect(md).toContain('chars truncated');
    expect(md.length).toBeLessThan(25_000);
  });
});

type ResultContinuationLike = { startLine: number; endLine: number; omittedEndLine: number };
type ResultMarkdownMetaLike = { markdown: string; continuation?: ResultContinuationLike };
type MetaResultMarkdownModule = typeof resultMarkdown & {
  toResultMarkdownWithMeta?: (
    raw: string,
    options?: ResultMarkdownOptions & { callId?: string },
  ) => ResultMarkdownMetaLike;
};
const metaModule = resultMarkdown as MetaResultMarkdownModule;

describe('Step 5 toResultMarkdownWithMeta and exact continuation markers', () => {
  it('emits exact continuation params for oversized success body via <function_result call_id> and { callId }', () => {
    expect(typeof metaModule.toResultMarkdownWithMeta).toBe('function');
    const lines = Array.from({ length: 1200 }, (_, i) => `line-${String(i + 1).padStart(4, '0')} ${'x'.repeat(35)}`);
    const rawBody = lines.join('\n');
    const wrapped = `---\n<function_result call_id="401">\n${rawBody}\n</function_result>`;

    const withTag = metaModule.toResultMarkdownWithMeta!(wrapped);
    const fullWrapped = toResultMarkdown(wrapped, { applyCaps: false });
    expect(withTag.markdown).toBe(toResultMarkdown(wrapped));
    expect(withTag.continuation).toBeDefined();
    const c = withTag.continuation!;
    expect(c.endLine).toBe(Math.min(c.omittedEndLine, c.startLine + 199));
    expect(c.endLine - c.startLine + 1).toBeLessThanOrEqual(200);
    expect(withTag.markdown).toMatch(
      new RegExp(
        `\\n… \\d+ chars truncated \\(lines ${c.startLine}-${c.omittedEndLine}; call get_tool_result_range\\(call_id="401", start_line=${c.startLine}, end_line=${c.endLine}\\)\\) …\\n`,
      ),
    );
    const store = new ResultArtifactStore();
    store.register('401', 'mcp-401.md', fullWrapped);
    const firstOmitted = fullWrapped.split('\n')[c.startLine - 1];
    expect(store.getRange('401', c.startLine, c.endLine)?.text).toContain(firstOmitted);

    const viaOpt = metaModule.toResultMarkdownWithMeta!(rawBody, { callId: '401' });
    const fullPlain = toResultMarkdown(rawBody, { applyCaps: false });
    expect(viaOpt.markdown).not.toContain('| Call ID | 401 |');
    expect(viaOpt.continuation).toBeDefined();
    const c2 = viaOpt.continuation!;
    expect(viaOpt.markdown).toContain(
      `call get_tool_result_range(call_id="401", start_line=${c2.startLine}, end_line=${c2.endLine})`,
    );
    store.register('401', 'mcp-401.md', fullPlain);
    expect(store.getRange('401', c2.startLine, c2.endLine)?.text).toContain(fullPlain.split('\n')[c2.startLine - 1]);
  });

  it('emits exact continuation params for oversized error bodies with and without middle error clusters', () => {
    expect(typeof metaModule.toResultMarkdownWithMeta).toBe('function');
    const store = new ResultArtifactStore();

    // Without middle error clusters
    const quietLines = Array.from(
      { length: 400 },
      (_, i) => `step-${String(i + 1).padStart(4, '0')} ok ${'a'.repeat(25)}`,
    );
    const quietRaw = quietLines.join('\n');
    const quietRes = metaModule.toResultMarkdownWithMeta!(quietRaw, { isError: true, callId: '501' });
    const quietFull = toResultMarkdown(quietRaw, { isError: true, applyCaps: false });
    expect(quietRes.markdown).toContain('chars removed');
    expect(quietRes.continuation).toBeDefined();
    const q = quietRes.continuation!;
    expect(q.endLine).toBe(Math.min(q.omittedEndLine, q.startLine + 199));
    expect(quietRes.markdown).toMatch(
      new RegExp(
        `\\d+ chars removed \\(lines ${q.startLine}-${q.omittedEndLine}; call get_tool_result_range\\(call_id="501", start_line=${q.startLine}, end_line=${q.endLine}\\)\\)`,
      ),
    );
    store.register('501', 'mcp-501.md', quietFull);
    expect(store.getRange('501', q.startLine, q.endLine)?.text).toContain(quietFull.split('\n')[q.startLine - 1]);

    // With middle error clusters
    const head = 'setup '.repeat(400);
    const fillerBefore = Array.from({ length: 200 }, (_, i) => `ok step ${i}`).join('\n');
    const cluster = [
      'ctx before 1',
      'ctx before 2',
      'AssertionError: expected 42 to equal 99',
      'ctx after 1',
      'ctx after 2',
    ].join('\n');
    const fillerAfter = Array.from({ length: 200 }, (_, i) => `cleanup step ${i}`).join('\n');
    const tail = 'exit summary '.repeat(260);
    const clusterRaw = `${head}\n${fillerBefore}\n${cluster}\n${fillerAfter}\n${tail}`;
    const clusterRes = metaModule.toResultMarkdownWithMeta!(clusterRaw, { isError: true, callId: '502' });
    const clusterFull = toResultMarkdown(clusterRaw, { isError: true, applyCaps: false });
    expect(clusterRes.markdown).toContain('chars removed');
    expect(clusterRes.markdown).toContain('AssertionError: expected 42 to equal 99');
    expect(clusterRes.continuation).toBeDefined();
    const k = clusterRes.continuation!;
    expect(k.endLine).toBe(Math.min(k.omittedEndLine, k.startLine + 199));
    expect(clusterRes.markdown).toMatch(
      new RegExp(
        `\\d+ chars removed \\(lines ${k.startLine}-${k.omittedEndLine}; call get_tool_result_range\\(call_id="502", start_line=${k.startLine}, end_line=${k.endLine}\\)\\)`,
      ),
    );
    store.register('502', 'mcp-502.md', clusterFull);
    expect(store.getRange('502', k.startLine, k.endLine)?.text).toContain(clusterFull.split('\n')[k.startLine - 1]);
  });

  it('strips snapshot tag and emits continuation params when Hashline read exceeds maxHashlineChars with callId', () => {
    expect(typeof metaModule.toResultMarkdownWithMeta).toBe('function');
    const tag = 'A7F29C81D402';
    const lines = Array.from(
      { length: 40 },
      (_, i) => `${i + 1}: line-${String(i + 1).padStart(3, '0')} ${'a'.repeat(20)}`,
    );
    const raw = `[src/capped.ts#${tag} · lines 1-40 of 40]\n${lines.join('\n')}`;

    const res = metaModule.toResultMarkdownWithMeta!(raw, { maxHashlineChars: 600, callId: '601' });
    const full = toResultMarkdown(raw, { applyCaps: false });
    expect(res.markdown).toContain(OMITTED_NOTICE);
    expect(res.markdown).not.toMatch(/#[A-F0-9]{12}/);
    expect(res.continuation).toBeDefined();
    const c = res.continuation!;
    expect(res.markdown).toContain(
      `lines ${c.startLine}-${c.omittedEndLine}; call get_tool_result_range(call_id="601", start_line=${c.startLine}, end_line=${c.endLine})`,
    );
    const store = new ResultArtifactStore();
    store.register('601', 'mcp-601.md', full);
    expect(store.getRange('601', c.startLine, c.endLine)?.text).toContain(full.split('\n')[c.startLine - 1]);
  });

  it('accounts for all prior section lines when a later section is truncated in multi-section output', () => {
    expect(typeof metaModule.toResultMarkdownWithMeta).toBe('function');
    const firstSection = Array.from({ length: 20 }, (_, i) => `build-step-${i + 1}`).join('\n');
    const gitStatus = Array.from(
      { length: 1200 },
      (_, i) => ` M src/module-${String(i + 1).padStart(4, '0')}.ts ${'p'.repeat(20)}`,
    ).join('\n');
    const raw = `---\n<function_result call_id="701">\n${firstSection}\n\n=== GIT STATUS ===\n${gitStatus}\n</function_result>`;

    const res = metaModule.toResultMarkdownWithMeta!(raw);
    const full = toResultMarkdown(raw, { applyCaps: false });
    expect(res.continuation).toBeDefined();
    const c = res.continuation!;
    expect(c.startLine).toBeGreaterThan(25);
    expect(res.markdown).toContain(
      `lines ${c.startLine}-${c.omittedEndLine}; call get_tool_result_range(call_id="701", start_line=${c.startLine}, end_line=${c.endLine})`,
    );
    const fullLine = full.split('\n')[c.startLine - 1];
    expect(fullLine).toContain('src/module-');
    const store = new ResultArtifactStore();
    store.register('701', 'mcp-701.md', full);
    expect(store.getRange('701', c.startLine, c.endLine)?.text).toContain(fullLine);
  });

  it('keeps truncation markers plain when neither options.callId nor envelope call_id is present', () => {
    expect(typeof metaModule.toResultMarkdownWithMeta).toBe('function');
    const bigSuccess = Array.from({ length: 1200 }, (_, i) => `plain-${i} ${'x'.repeat(35)}`).join('\n');
    const successRes = metaModule.toResultMarkdownWithMeta!(bigSuccess);
    expect(successRes.markdown).toContain('chars truncated');
    expect(successRes.markdown).not.toContain('get_tool_result_range');
    expect(successRes.continuation).toBeUndefined();

    const bigError = Array.from({ length: 400 }, (_, i) => `err-${i} ${'e'.repeat(25)}`).join('\n');
    const errorRes = metaModule.toResultMarkdownWithMeta!(bigError, { isError: true });
    expect(errorRes.markdown).toContain('chars removed');
    expect(errorRes.markdown).not.toContain('get_tool_result_range');
    expect(errorRes.continuation).toBeUndefined();
  });
});

describe('Phase 7 — validateHashlineEditBoundary and adaptive byte boundary', () => {
  type Phase7MarkdownModule = typeof resultMarkdown & {
    validateHashlineEditBoundary?: (
      rawBody: string,
      structuredContent: unknown,
    ) => { headerEnd: number; diffStartLine: number; diffLineCount: number } | undefined;
    unwrapResultEnvelope?: (raw: string) => { callId?: string; body: string; wrapped: boolean; openTag?: string };
  };
  const p7 = resultMarkdown as Phase7MarkdownModule;

  it('validates multi-hunk hashline edit with Unicode path, chain note, CRLF and trailing newline', () => {
    expect(typeof p7.validateHashlineEditBoundary).toBe('function');
    expect(typeof p7.unwrapResultEnvelope).toBe('function');

    const path = '/tmp/日本語/café-🚀.ts';
    const snapshot = 'A7F29C81D402';
    const chainNote =
      'Snapshot #A7F29C81D402 active for shown context and unshifted lines above line 4; lines below shifted by +2 — reread before editing unseen lines below.';
    const diff =
      '@@ -2,3 +2,4 @@\r\n 2: const a = 1;\r\n-3: const b = 2;\r\n+3: const b = 20;\r\n+4: const c = 30;\r\n';
    const header = `Edited ${path}#${snapshot} (2 hunks, +2/-1, 42 lines). ${chainNote}`;
    const body = `${header}\n${diff}`;
    const wrapped = `<function_result call_id="701">\n${body}\n</function_result>`;

    const env = p7.unwrapResultEnvelope!(wrapped);
    expect(env.wrapped).toBe(true);
    expect(env.callId).toBe('701');
    expect(env.body).toBe(body);

    const boundary = p7.validateHashlineEditBoundary!(env.body, {
      mode: 'hashline',
      path,
      snapshot,
      hunks: 2,
      added: 2,
      removed: 1,
      totalLines: 42,
      chainNote,
      diff,
    });
    expect(boundary).toEqual({
      headerEnd: header.length,
      diffStartLine: 2,
      diffLineCount: diff.split('\n').length,
    });
    expect(env.body.slice(0, boundary!.headerEnd)).toBe(header);
    expect(env.body.slice(boundary!.headerEnd + 1)).toBe(diff);
  });

  it('rejects write, append, errors, malformed metadata, external lookalikes, reads, and range responses', () => {
    expect(typeof p7.validateHashlineEditBoundary).toBe('function');
    const validMeta = {
      mode: 'hashline',
      path: '/tmp/a.ts',
      snapshot: 'A7F29C81D402',
      hunks: 1,
      added: 1,
      removed: 0,
      totalLines: 10,
      chainNote: 'Snapshot #A7F29C81D402 active for follow-up edits.',
      diff: '@@ -1,1 +1,2 @@\n+line',
    };
    const validHeader = `Edited ${validMeta.path}#${validMeta.snapshot} (1 hunk, +1/-0, 10 lines). ${validMeta.chainNote}`;
    const validBody = `${validHeader}\n${validMeta.diff}`;

    expect(
      p7.validateHashlineEditBoundary!('Wrote /tmp/a.ts (10 bytes, 1 lines).', {
        mode: 'write',
        path: '/tmp/a.ts',
        bytes: 10,
        lines: 1,
      }),
    ).toBeUndefined();
    expect(
      p7.validateHashlineEditBoundary!('Appended to /tmp/a.ts (10 bytes, 1 lines).', {
        mode: 'append',
        path: '/tmp/a.ts',
        bytes: 10,
        lines: 1,
      }),
    ).toBeUndefined();
    expect(p7.validateHashlineEditBoundary!(validBody, undefined)).toBeUndefined();
    expect(p7.validateHashlineEditBoundary!(validBody, null)).toBeUndefined();
    expect(p7.validateHashlineEditBoundary!(validBody, { ...validMeta, snapshot: 'not-a-tag' })).toBeUndefined();
    expect(p7.validateHashlineEditBoundary!(validBody, { ...validMeta, added: 99 })).toBeUndefined();
    expect(
      p7.validateHashlineEditBoundary!(validBody, { ...validMeta, diff: '@@ -1,1 +1,2 @@\n+other' }),
    ).toBeUndefined();
    expect(
      p7.validateHashlineEditBoundary!('[/tmp/a.ts#A7F29C81D402 · lines 1-2 of 2]\n1: a\n2: b', validMeta),
    ).toBeUndefined();
    expect(
      p7.validateHashlineEditBoundary!('Result mcp-1.txt (call_id 1), lines 1-2 of 10:\n\na\nb', validMeta),
    ).toBeUndefined();
    expect(
      p7.validateHashlineEditBoundary!('EDIT_STALE_SNAPSHOT: File changed', { code: 'EDIT_STALE_SNAPSHOT' }),
    ).toBeUndefined();
  });

  it('preserves the exact 4096 vs 4097 UTF-8 byte adaptive inline threshold', () => {
    const ascii4096 = `<function_result call_id="801">\n${'a'.repeat(4096)}\n</function_result>`;
    const ascii4097 = `<function_result call_id="802">\n${'a'.repeat(4097)}\n</function_result>`;
    expect(resultMarkdown.fitsAdaptiveInlineLimit(ascii4096)).toBe(true);
    expect(resultMarkdown.fitsAdaptiveInlineLimit(ascii4097)).toBe(false);

    // Multi-byte UTF-8: 'é' is 2 UTF-8 bytes; 2048 * 2 = 4096 bytes vs 2048 * 2 + 1 = 4097 bytes
    const utf8_4096 = `<function_result call_id="803">\n${'é'.repeat(2048)}\n</function_result>`;
    const utf8_4097 = `<function_result call_id="804">\n${'é'.repeat(2048)}a\n</function_result>`;
    expect(resultMarkdown.fitsAdaptiveInlineLimit(utf8_4096)).toBe(true);
    expect(resultMarkdown.fitsAdaptiveInlineLimit(utf8_4097)).toBe(false);
  });
});

describe('vacuous test-run guard', () => {
  it('warns in Summary when cargo test reports 0 passed and 0 failed', () => {
    const md = toResultMarkdown(
      [
        'running 0 tests',
        '',
        'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 5 filtered out; finished in 0.00s',
      ].join('\n'),
    );
    expect(md).toContain('## Summary');
    expect(md).toContain('WARNING: 0 tests ran');
    expect(md).toContain('0 passed, 0 failed, 0 ignored');
  });

  it('does not warn on multi-suite cargo output when at least one suite ran tests', () => {
    const md = toResultMarkdown(
      [
        'running 0 tests',
        'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
        'running 2 tests',
        'test a ... ok',
        'test b ... ok',
        'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.05s',
      ].join('\n'),
    );
    expect(md).not.toContain('WARNING: 0 tests ran');
  });

  it('warns on pytest collected 0 items / no tests ran, but not on collection errors', () => {
    const vacuous = toResultMarkdown(
      ['collected 0 items', '', '============================ no tests ran in 0.01s ============================'].join(
        '\n',
      ),
    );
    expect(vacuous).toContain('## Summary');
    expect(vacuous).toContain('WARNING: 0 tests ran');
    expect(vacuous).toContain('no tests ran in 0.01s');

    const collectedOnly = toResultMarkdown('collected 0 items / 4 deselected');
    expect(collectedOnly).toContain('## Summary');
    expect(collectedOnly).toContain('WARNING: 0 tests ran');

    const collectionError = toResultMarkdown(
      [
        'collected 0 items / 1 error',
        '============================ 1 error in 0.05s ============================',
      ].join('\n'),
    );
    expect(collectionError).toContain('- Tests: 1 error in 0.05s');
    expect(collectionError).not.toContain('WARNING: 0 tests ran');
  });

  it('warns on vitest/jest zero-test runs and No test files found', () => {
    const vitestEmpty = toResultMarkdown('No test files found, exiting with code 0');
    expect(vitestEmpty).toContain('## Summary');
    expect(vitestEmpty).toContain('WARNING: 0 tests ran');

    const jestZero = toResultMarkdown('Tests:       0 passed, 0 total');
    expect(jestZero).toContain('## Summary');
    expect(jestZero).toContain('WARNING: 0 tests ran');

    const jestOk = toResultMarkdown('Tests:       2 passed, 2 total');
    expect(jestOk).toContain('- Tests: 2 passed, 2 total');
    expect(jestOk).not.toContain('WARNING: 0 tests ran');
  });

  it('warns on go test [no tests to run] / [no test files], unless another package ran tests', () => {
    const goEmpty = toResultMarkdown(
      ['testing: warning: no tests to run', 'PASS', 'ok\tpkg/foo\t0.002s [no tests to run]'].join('\n'),
    );
    expect(goEmpty).toContain('## Summary');
    expect(goEmpty).toContain('WARNING: 0 tests ran');

    const goNoFiles = toResultMarkdown('?\tpkg/foo\t[no test files]');
    expect(goNoFiles).toContain('## Summary');
    expect(goNoFiles).toContain('WARNING: 0 tests ran');

    const goMixed = toResultMarkdown(['?\tpkg/foo\t[no test files]', 'ok\tpkg/bar\t0.012s'].join('\n'));
    expect(goMixed).not.toContain('WARNING: 0 tests ran');
  });

  it('does not trigger false positives on ordinary non-test output', () => {
    const prose = toResultMarkdown('Build succeeded.\nNote: 0 passed checks in cache, no tests skipped.');
    expect(prose).not.toContain('## Summary');
    expect(prose).not.toContain('WARNING: 0 tests ran');
  });
});
