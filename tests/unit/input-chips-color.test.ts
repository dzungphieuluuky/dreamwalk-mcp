// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseColor } from '../../pages/content/src/services/input-chips';

describe('parseColor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses comma-separated rgb() and rgba() strings', () => {
    expect(parseColor('rgb(10, 20, 30)')).toEqual([10, 20, 30, 1]);
    expect(parseColor('rgba(10, 20, 30, 0.5)')).toEqual([10, 20, 30, 0.5]);
  });

  it('parses space-separated rgb() strings with numeric and percentage alpha', () => {
    expect(parseColor('rgb(10 20 30)')).toEqual([10, 20, 30, 1]);
    expect(parseColor('rgb(10 20 30 / 0.5)')).toEqual([10, 20, 30, 0.5]);
    expect(parseColor('rgb(10 20 30 / 50%)')).toEqual([10, 20, 30, 0.5]);
    expect(parseColor('rgb(10 20 30/0.25)')).toEqual([10, 20, 30, 0.25]);
  });

  it('does not stack overflow when CSS.supports is true and getComputedStyle returns the same CSS Color 4 string', () => {
    vi.stubGlobal('CSS', {
      supports: vi.fn(() => true),
    });

    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation(el => {
      const style = originalGetComputedStyle(el);
      if (el instanceof HTMLElement && el.tagName === 'SPAN' && el.style.display === 'none') {
        return new Proxy(style, {
          get(target, prop) {
            if (prop === 'color') return target.color || '';
            const value = Reflect.get(target, prop);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      }
      return style;
    });

    // In jsdom, el.style.color may reject CSS Color 4 values, so explicitly return the input string verbatim.
    for (const color of ['oklch(0.7 0.15 240)', 'lab(50% 40 59.5)', 'color(display-p3 1 0 0)']) {
      getComputedStyleSpy.mockClear();
      getComputedStyleSpy.mockReturnValueOnce({ color } as CSSStyleDeclaration);
      let result: [number, number, number, number] | null | undefined;
      expect(() => {
        result = parseColor(color);
      }).not.toThrow();
      expect(result).toBeNull();
      expect(getComputedStyleSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('returns null for invalid color strings without falling back to canvas', () => {
    vi.stubGlobal('CSS', {
      supports: vi.fn(() => false),
    });
    const createElementSpy = vi.spyOn(document, 'createElement');

    for (const invalid of [
      '',
      'not-a-color',
      'rgb(10, 20)',
      'rgb(10, 20, 30, 0.5, 1)',
      'rgb(10 20)',
      'rgb(10 20 30 / )',
      'rgb(10 20 30 / 0.5 / 0.2)',
      'rgba(10, 20, 30, )',
      'rgb(10, 20, 30) extra',
      'rgb(10abc, 20, 30)',
    ]) {
      expect(parseColor(invalid)).toBeNull();
    }

    expect(createElementSpy).not.toHaveBeenCalledWith('canvas');
  });

  it('returns null when CSS global is unavailable for non-rgb colors', () => {
    vi.stubGlobal('CSS', undefined);
    expect(parseColor('oklch(0.7 0.15 240)')).toBeNull();
    expect(parseColor('oklch(0.7 0.15 240)', true)).toBeNull();
  });
});
