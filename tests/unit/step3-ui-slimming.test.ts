// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GlassActionButton } from '../../packages/ui-glass/src/components/liquid-glass/glass-action-button';
import { GlassButton } from '../../packages/ui-glass/src/components/liquid-glass/glass-button';
import {
  GlassButtonGroup,
  GlassButtonGroupItem,
  GlassButtonGroupSeparator,
} from '../../packages/ui-glass/src/components/liquid-glass/glass-button-group';
import { ensureGlassStyles } from '../../packages/ui-glass/src/components/liquid-glass/glass-surface';
import { GlassTabs } from '../../packages/ui-glass/src/components/liquid-glass/glass-tabs';
import { ToggleItem } from '../../pages/content/src/components/mcpPopover/PopoverControls';
import Icon from '../../pages/content/src/components/sidebar/ui/Icon';
import Typography from '../../pages/content/src/components/sidebar/ui/Typography';
import { Button, buttonVariants } from '../../pages/content/src/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader } from '../../pages/content/src/components/ui/card';
import { eventBus } from '../../pages/content/src/events/event-bus';
import {
  cleanupGlobalEventHandlers,
  initializeGlobalEventHandlers,
} from '../../pages/content/src/events/event-handlers';
import { cn } from '../../pages/content/src/lib/utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = React.createElement;
let container: HTMLDivElement;
let root: Root;

function render(node: React.ReactNode) {
  act(() => {
    root.render(node);
  });
}

function pressKey(el: Element, key: string) {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  document.head.querySelectorAll('style[data-dw-glass-styles]').forEach(el => el.remove());
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  cleanupGlobalEventHandlers();
  vi.unstubAllEnvs();
});

describe('Step 3 UI slimming: ui-glass native primitives', () => {
  it('ensureGlassStyles injects exactly one style tag per root (document.head and ShadowRoot)', () => {
    const a = document.createElement('div');
    const b = document.createElement('div');
    document.body.append(a, b);
    ensureGlassStyles(a);
    ensureGlassStyles(b);
    ensureGlassStyles(a);
    expect(document.head.querySelectorAll('style[data-dw-glass-styles]')).toHaveLength(1);
    a.remove();
    b.remove();

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const innerA = document.createElement('button');
    const innerB = document.createElement('button');
    shadow.append(innerA, innerB);
    ensureGlassStyles(innerA);
    ensureGlassStyles(innerB);
    expect(shadow.querySelectorAll('style[data-dw-glass-styles]')).toHaveLength(1);
    expect(document.head.querySelectorAll('style[data-dw-glass-styles]')).toHaveLength(1);
  });

  it('GlassButton injects styles into head without polluting button textContent', () => {
    render(h(GlassButton, null, 'Open Trace'));
    const btn = container.querySelector('button')!;
    expect(btn.textContent?.trim()).toBe('Open Trace');
    expect(btn.querySelector('style')).toBeNull();
    expect(btn.hasAttribute('data-glass-host')).toBe(true);
    expect(document.head.querySelectorAll('style[data-dw-glass-styles]')).toHaveLength(1);
  });

  it('GlassTabs supports roving tabindex, manual keyboard activation, and hidden form input', () => {
    const onValueChange = vi.fn();
    render(
      h(GlassTabs<'off' | 'loopback' | 'native'>, {
        'aria-label': 'Local bridge mode',
        name: 'bridgeMode',
        value: 'off',
        onValueChange,
        options: [
          { value: 'off', label: 'Off' },
          { value: 'loopback', label: 'Loopback' },
          { value: 'native', label: 'Native' },
        ],
      }),
    );

    const group = container.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute('aria-label')).toBe('Local bridge mode');
    const hidden = group.querySelector('input[type="hidden"]') as HTMLInputElement;
    expect(hidden.name).toBe('bridgeMode');
    expect(hidden.value).toBe('off');

    const radios = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios.map(r => r.textContent?.trim())).toEqual(['Off', 'Loopback', 'Native']);
    expect(radios.map(r => r.tabIndex)).toEqual([0, -1, -1]);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    expect(radios[0].className).toContain('border-0');
    expect(radios[0].className).toContain('bg-transparent');

    radios[0].focus();
    pressKey(radios[0], 'ArrowRight');
    expect(document.activeElement).toBe(radios[1]);
    expect(onValueChange).not.toHaveBeenCalled();

    pressKey(radios[1], ' ');
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenLastCalledWith('loopback');

    pressKey(radios[1], 'End');
    expect(document.activeElement).toBe(radios[2]);
    pressKey(radios[2], 'Enter');
    expect(onValueChange).toHaveBeenCalledTimes(2);
    expect(onValueChange).toHaveBeenLastCalledWith('native');

    pressKey(radios[2], 'ArrowRight');
    expect(document.activeElement).toBe(radios[0]);
    pressKey(radios[0], 'ArrowLeft');
    expect(document.activeElement).toBe(radios[2]);
    pressKey(radios[2], 'Home');
    expect(document.activeElement).toBe(radios[0]);
  });

  it('GlassButtonGroup renders toolbar with arrow navigation skipping disabled buttons', () => {
    render(
      h(
        GlassButtonGroup,
        { 'aria-label': 'Connection actions' },
        h(GlassButtonGroupItem, null, 'Reconnect'),
        h(GlassButtonGroupItem, { disabled: true }, 'Busy'),
        h(GlassButtonGroupSeparator, null),
        h(GlassButtonGroupItem, null, 'Trace'),
      ),
    );

    const toolbar = container.querySelector('[role="toolbar"]')!;
    expect(toolbar.getAttribute('aria-label')).toBe('Connection actions');
    expect(toolbar.querySelector('[role="separator"]')).not.toBeNull();

    const buttons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons[0].textContent?.trim()).toBe('Reconnect');
    expect(buttons[0].className).toContain('border-0');
    expect(buttons[0].className).toContain('bg-transparent');
    expect(buttons[1].disabled).toBe(true);

    buttons[0].focus();
    pressKey(buttons[0], 'ArrowRight');
    expect(document.activeElement).toBe(buttons[2]);
    pressKey(buttons[2], 'ArrowRight');
    expect(document.activeElement).toBe(buttons[0]);
    pressKey(buttons[0], 'ArrowLeft');
    expect(document.activeElement).toBe(buttons[2]);
  });

  it('GlassActionButton transitions idle -> pending -> success, handles error, and resets via resetKey', async () => {
    let resolveAction!: () => void;
    let rejectAction!: (err: Error) => void;
    const okAction = vi.fn(() => new Promise<void>(res => (resolveAction = res)));
    const failAction = vi.fn(() => new Promise<void>((_res, rej) => (rejectAction = rej)));
    const onActionError = vi.fn();

    render(
      h(GlassActionButton, {
        onAction: okAction,
        pendingLabel: 'Saving...',
        successLabel: 'Saved',
        errorLabel: 'Save failed — retry',
        resetKey: 'k1',
        children: 'Save',
      }),
    );

    const btn = container.querySelector('button')!;
    expect(btn.dataset.state).toBe('idle');
    expect(btn.getAttribute('aria-disabled')).toBeNull();

    act(() => {
      btn.click();
    });
    expect(okAction).toHaveBeenCalledTimes(1);
    expect(btn.dataset.state).toBe('pending');
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.textContent).toContain('Saving...');

    act(() => {
      btn.click();
    });
    expect(okAction).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveAction();
      await Promise.resolve();
    });
    expect(btn.dataset.state).toBe('success');
    expect(btn.textContent).toContain('Saved');

    render(
      h(GlassActionButton, {
        onAction: failAction,
        onActionError,
        pendingLabel: 'Saving...',
        successLabel: 'Saved',
        errorLabel: 'Save failed — retry',
        resetKey: 'k2',
        children: 'Save',
      }),
    );
    expect(btn.dataset.state).toBe('idle');

    act(() => {
      btn.click();
    });
    await act(async () => {
      rejectAction(new Error('boom'));
      await Promise.resolve();
    });
    expect(btn.dataset.state).toBe('idle');
    expect(btn.textContent).toContain('Save failed — retry');
    expect(onActionError).toHaveBeenCalledTimes(1);
  });
});

describe('Step 3 UI slimming: cn, Button, Card, Icon, Typography without tailwind-merge/cva', () => {
  it('cn joins conditional classes via clsx', () => {
    expect(cn('a', false && 'b', undefined, ['c', { d: true, e: false }])).toBe('a c d');
  });

  it('Button omits conflicting size, border, and hover classes when overridden', () => {
    const iconCls = buttonVariants({
      variant: 'ghost',
      size: 'icon',
      className: 'h-7 w-7 hover:bg-slate-100 hover:text-slate-700',
    });
    expect(iconCls).toContain('h-7 w-7');
    expect(iconCls).not.toContain('h-10');
    expect(iconCls).not.toContain('w-10');
    expect(iconCls).not.toContain('hover:bg-accent');
    expect(iconCls).not.toContain('hover:text-accent-foreground');

    const outlineCls = buttonVariants({
      variant: 'outline',
      size: 'sm',
      className: 'border-red-300 dark:border-red-600',
    });
    expect(outlineCls).toContain('border-red-300');
    expect(outlineCls).not.toContain('border-input');
    expect(outlineCls).toContain('hover:bg-accent');

    render(h(Button, { variant: 'outline', size: 'icon', className: 'h-7 w-7' }, 'X'));
    expect(container.querySelector('button')!.className).toContain('h-7 w-7');
  });

  it('Card, CardContent, CardHeader, and CardFooter omit default padding/bg when overridden', () => {
    render(
      h(
        Card,
        { className: 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800' },
        h(CardHeader, { className: 'p-2' }, 'H'),
        h(CardContent, { className: 'p-3' }, 'C'),
        h(CardFooter, { className: 'p-4' }, 'F'),
      ),
    );
    const [card, header, content, footer] = Array.from(container.querySelectorAll('div'));
    expect(card.className).not.toContain('bg-card');
    expect(card.className).not.toContain('dark:border-border-dark');
    expect(header.className).not.toContain('p-6');
    expect(content.className).toBe('p-3');
    expect(content.className).not.toContain('pt-0');
    expect(footer.className).not.toContain('p-6');
  });

  it('Icon omits default sizeClasses when caller passes width/height/size overrides', () => {
    render(h(Icon, { name: 'chevron-right', size: 'md', className: 'h-4 w-4' }));
    const el = container.querySelector('div')!;
    expect(el.className).toBe('h-4 w-4');
    expect(el.className).not.toContain('w-5');
    expect(el.className).not.toContain('h-5');
  });

  it('Typography omits default text color when caller supplies a text color override', () => {
    render(
      h(Typography, { variant: 'subtitle', className: 'text-red-800 dark:text-red-200 font-medium', children: 'Warn' }),
    );
    const el = container.querySelector('div')!;
    expect(el.className).toContain('text-red-800');
    expect(el.className).not.toContain('text-slate-600');
    expect(el.className).not.toContain('dark:text-slate-400');

    render(h(Typography, { variant: 'caption', className: 'uppercase', children: 'Note' }));
    expect(container.querySelector('div')!.className).toContain('text-slate-500');
  });
});

describe('Step 3 UI slimming: production event-handlers gating', () => {
  it('registers only error:unhandled when NODE_ENV is production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const onSpy = vi.spyOn(eventBus, 'on');
    initializeGlobalEventHandlers();
    expect(onSpy.mock.calls.map(c => c[0])).toEqual(['error:unhandled']);
    onSpy.mockRestore();
  });
});

describe('Step 3 UI slimming: controlled ToggleItem revert', () => {
  it('restores DOM checked state when onChange rejects an untrusted click', () => {
    const onChange = vi.fn();
    render(
      h(ToggleItem, {
        id: 'guardrail-test',
        label: 'Command Guardrail',
        checked: false,
        disabled: false,
        onChange,
      }),
    );
    const input = container.querySelector('#guardrail-test') as HTMLInputElement;
    expect(input.checked).toBe(false);
    act(() => {
      input.click();
    });
    expect(onChange).toHaveBeenCalledWith(true, false);
    expect(input.checked).toBe(false);
  });

  it('uses preceding click trust even if a follow-up change event claims isTrusted=true', () => {
    const onChange = vi.fn();
    render(
      h(ToggleItem, {
        id: 'guardrail-trust',
        label: 'Command Guardrail',
        checked: false,
        disabled: false,
        onChange,
      }),
    );
    const input = container.querySelector('#guardrail-trust') as HTMLInputElement;
    const propsKey = Object.keys(input).find(k => k.startsWith('__reactProps$'))!;
    const props = (
      input as unknown as Record<string, { onClick: (e: unknown) => void; onChange: (e: unknown) => void }>
    )[propsKey];
    act(() => {
      input.checked = true;
      props.onClick({ nativeEvent: { isTrusted: false } });
      props.onChange({ currentTarget: input, nativeEvent: { isTrusted: true } });
    });
    expect(onChange).toHaveBeenCalledWith(true, false);
    expect(input.checked).toBe(false);
  });
});
