// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { hostBusy, registerStopSelectors } from '../../pages/content/src/services/automation-batch';

function makeVisible(el: HTMLElement): void {
  el.getClientRects = () =>
    ({
      length: 1,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Flaw 8: configurable host stop selectors', () => {
  it('registers and cleanly unregisters host-specific stop selectors without hardcoding new ones', () => {
    const customStop = document.createElement('button');
    customStop.setAttribute('data-custom-stop', 'true');
    makeVisible(customStop);
    document.body.appendChild(customStop);

    expect(hostBusy()).toBe(false);

    const unregister = registerStopSelectors(['button[data-custom-stop="true"]']);
    try {
      expect(hostBusy()).toBe(true);
    } finally {
      unregister();
    }

    expect(hostBusy()).toBe(false);
  });

  it('ignores hidden stop buttons even when matching selector', () => {
    const hidden = document.createElement('button');
    hidden.setAttribute('data-testid', 'stop-button');
    hidden.style.display = 'none';
    makeVisible(hidden);
    document.body.appendChild(hidden);

    expect(hostBusy()).toBe(false);
  });
});
