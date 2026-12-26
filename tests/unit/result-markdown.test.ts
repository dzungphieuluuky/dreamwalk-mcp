import { describe, expect, it } from 'vitest';

import { ResultDedup, toResultMarkdown } from '../../pages/content/src/services/result-markdown';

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
    expect(md.length).toBeGreaterThan(30000);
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
