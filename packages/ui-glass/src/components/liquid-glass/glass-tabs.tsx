import { useRef, type KeyboardEvent, type ReactNode } from 'react';

import { DEFAULT_SURFACE, ensureGlassStyles, useGlassSurface, type GlassSurface } from './glass-surface';

export type GlassTabOption<T extends string> = { value: T; label: ReactNode; icon?: ReactNode; 'aria-label'?: string };

export type GlassTabsProps<T extends string> = {
  options: readonly GlassTabOption<T>[];
  value: T | null;
  onValueChange: (value: T) => void;
  'aria-label': string;
  orientation?: 'horizontal' | 'vertical';
  name?: string;
  surface?: GlassSurface;
  size?: 'sm' | 'md' | 'lg';
  highlightClassName?: string;
  className?: string;
};

const sizes = {
  sm: 'h-7 px-3 text-xs gap-1.5 [&_svg]:size-3.5',
  md: 'h-8 px-3.5 text-[13px] gap-1.5 [&_svg]:size-4',
  lg: 'h-10 px-4 text-sm gap-2 [&_svg]:size-4',
};

const stacked = {
  sm: 'rounded-[18px]',
  md: 'rounded-[20px]',
  lg: 'rounded-[24px]',
};

export function GlassTabs<T extends string>({
  options,
  value,
  onValueChange,
  orientation = 'horizontal',
  name,
  size = 'md',
  surface,
  highlightClassName,
  className = '',
  ...aria
}: GlassTabsProps<T>) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const glass = useGlassSurface(
    surface,
    highlightClassName || /(^|\s)!?bg-/.test(className) ? 'liquid' : DEFAULT_SURFACE,
  );
  const frosted = glass !== 'liquid';
  const highlight =
    highlightClassName ?? (frosted ? 'bg-black/[0.08] dark:bg-white/[0.16]' : 'bg-white shadow-xs dark:bg-neutral-700');
  const vertical = orientation === 'vertical';
  const corners = /(^|\s)!?rounded-/.test(className) ? '' : vertical ? stacked[size] : 'rounded-full';
  const track = frosted
    ? 'border border-black/10 bg-white/70 backdrop-blur-md dark:border-white/15 dark:bg-neutral-800/70'
    : 'bg-black/[0.06] dark:bg-white/[0.08]';

  const selectedIndex = options.findIndex(o => o.value === value);
  const activeTabIndex = selectedIndex >= 0 ? selectedIndex : 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number, optionValue: T) => {
    const count = options.length;
    if (count === 0) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      itemRefs.current[(index + 1) % count]?.focus();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      itemRefs.current[(index - 1 + count) % count]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      itemRefs.current[count - 1]?.focus();
    } else if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      onValueChange(optionValue);
    }
  };

  return (
    <div
      ref={ensureGlassStyles}
      role="radiogroup"
      aria-label={aria['aria-label']}
      aria-orientation={orientation}
      data-glass-host=""
      className={`relative isolate inline-flex ${vertical ? 'flex-col items-stretch' : 'items-center'} gap-1 ${corners} ${track} p-1 ${className}`}>
      {name && <input type="hidden" name={name} value={value ?? ''} />}
      {options.map((o, index) => {
        const selected = o.value === value;
        return (
          <button
            key={o.value}
            ref={el => {
              itemRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={o['aria-label']}
            tabIndex={index === activeTabIndex ? 0 : -1}
            onClick={() => onValueChange(o.value)}
            onKeyDown={event => handleKeyDown(event, index, o.value)}
            className={`relative inline-flex cursor-pointer items-center justify-center rounded-full border-0 bg-transparent font-semibold whitespace-nowrap transition-colors duration-150 outline-none select-none focus-visible:ring-2 focus-visible:ring-[#3291FF] motion-reduce:transition-none [&_svg]:shrink-0 ${sizes[size]} ${
              selected
                ? 'text-neutral-900 dark:text-white'
                : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white'
            }`}>
            {selected && <span aria-hidden data-glass-highlight="" className={`absolute inset-0 rounded-full ${highlight}`} />}
            {o.icon && <span className="relative z-10 flex">{o.icon}</span>}
            {o.label !== undefined && o.label !== null && o.label !== '' && (
              <span className="relative z-10">{o.label}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export default GlassTabs;
