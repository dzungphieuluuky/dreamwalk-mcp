import { describe, expect, it } from 'vitest';
import { isProgrammaticInputActive, withProgrammaticInput } from '../../pages/content/src/services/input-chips';

describe('withProgrammaticInput', () => {
  it('marks input as programmatic only within the synchronous scope', () => {
    expect(isProgrammaticInputActive()).toBe(false);
    const result = withProgrammaticInput(() => {
      expect(isProgrammaticInputActive()).toBe(true);
      return 42;
    });
    expect(result).toBe(42);
    expect(isProgrammaticInputActive()).toBe(false);
  });

  it('tracks nested scopes and resets on throw', () => {
    expect(() =>
      withProgrammaticInput(() => {
        expect(isProgrammaticInputActive()).toBe(true);
        withProgrammaticInput(() => {
          expect(isProgrammaticInputActive()).toBe(true);
          throw new Error('boom');
        });
      }),
    ).toThrow('boom');
    expect(isProgrammaticInputActive()).toBe(false);
  });
});
