import { describe, expect, it } from 'vitest';

import { toResultMarkdown } from '../../pages/content/src/services/result-markdown';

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

  it('widens the fence when the body already contains backticks', () => {
    const md = toResultMarkdown('before\n```\ncode\n```\nafter');
    expect(md).toContain('````text\nbefore');
    expect(md).toContain('````\n');
  });
});
