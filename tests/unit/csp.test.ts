import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('validates both schema dialects with string code generation disabled at process startup', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { Validator } from '@cfworker/json-schema';
    assert.throws(() => Function('return 1'), EvalError);
    const modern = new Validator({ type: 'array', prefixItems: [{ type: 'integer' }], items: false }, '2020-12');
    const legacy = new Validator({ type: 'array', items: [{ type: 'integer' }], additionalItems: false }, '7');
    for (const validator of [modern, legacy]) {
      assert.equal(validator.validate([1]).valid, true);
      assert.equal(validator.validate(['wrong']).valid, false);
      assert.equal(validator.validate([1, 2]).valid, false);
    }
  `;
  expect(() => execFileSync(process.execPath, ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script])).not.toThrow();
});
