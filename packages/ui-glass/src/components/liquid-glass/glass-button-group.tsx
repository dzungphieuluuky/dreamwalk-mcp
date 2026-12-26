import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type FocusEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';

import {
  CLEAR_GLASS_CLASS,
  ensureGlassStyles,
  mergeRefs,
  type GlassMaterial,
  type GlassSurface,
  type GlassTempo,
} from './glass-surface';

export type GlassButtonGroupSize = 'sm' | 'md' | 'lg';
export type GlassButtonGroupOrientation = 'horizontal' | 'vertical';

export type GlassButtonGroupProps = {
  children?: ReactNode;
  orientation?: GlassButtonGroupOrientation;
  size?: GlassButtonGroupSize;
  material?: GlassMaterial;
  surface?: GlassSurface;
  tint?: number;
  disabled?: boolean;
  loop?: boolean;
  tempo?: GlassTempo;
  className?: string;
} & Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>;

export type GlassButtonGroupItemProps = {
  children?: ReactNode;
  asChild?: boolean;
  reveal?: string;
  className?: string;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

type Group = { size: GlassButtonGroupSize; vertical: boolean };

const GroupContext = createContext<Group>({ size: 'md', vertical: false });
const Bar = createContext(false);
const ToolbarDisabledContext = createContext(false);

type FrameProps = Pick<GlassButtonGroupProps, 'children' | 'orientation' | 'disabled' | 'loop' | 'className'> &
  Omit<HTMLAttributes<HTMLDivElement>, 'children' | 'className'>;

const TOOLBAR_CONTROL_SELECTOR = 'button:not(:disabled):not([aria-disabled="true"]), [role="button"]:not([aria-disabled="true"])';

function Frame({ children, orientation = 'horizontal', disabled, loop = true, onKeyDown, ...rest }: FrameProps) {
  const nested = useContext(Bar);
  const toolbarRef = useRef<HTMLDivElement>(null);

  if (nested) {
    return (
      <div role="group" aria-disabled={disabled || undefined} onKeyDown={onKeyDown} {...rest}>
        {disabled !== undefined ? (
          <ToolbarDisabledContext.Provider value={disabled}>{children}</ToolbarDisabledContext.Provider>
        ) : (
          children
        )}
      </div>
    );
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || disabled) return;
    const container = toolbarRef.current;
    if (!container) return;

    let dir: 'next' | 'prev' | 'first' | 'last' | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') dir = 'next';
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') dir = 'prev';
    else if (event.key === 'Home') dir = 'first';
    else if (event.key === 'End') dir = 'last';
    if (!dir) return;

    const controls = Array.from(container.querySelectorAll<HTMLElement>(TOOLBAR_CONTROL_SELECTOR));
    if (controls.length === 0) return;

    const target = event.target instanceof Element ? event.target.closest<HTMLElement>(TOOLBAR_CONTROL_SELECTOR) : null;
    const currentIndex = target ? controls.indexOf(target) : -1;
    if (currentIndex === -1) return;

    event.preventDefault();
    let nextIndex = currentIndex;
    if (dir === 'first') nextIndex = 0;
    else if (dir === 'last') nextIndex = controls.length - 1;
    else if (dir === 'next') nextIndex = loop ? (currentIndex + 1) % controls.length : Math.min(currentIndex + 1, controls.length - 1);
    else nextIndex = loop ? (currentIndex - 1 + controls.length) % controls.length : Math.max(currentIndex - 1, 0);

    controls[nextIndex]?.focus();
  };

  return (
    <div
      ref={mergeRefs(ensureGlassStyles, toolbarRef)}
      role="toolbar"
      aria-orientation={orientation}
      aria-disabled={disabled || undefined}
      onKeyDown={handleKeyDown}
      {...rest}>
      <Bar.Provider value>
        <ToolbarDisabledContext.Provider value={Boolean(disabled)}>{children}</ToolbarDisabledContext.Provider>
      </Bar.Provider>
    </div>
  );
}

const bodies: Record<GlassButtonGroupSize, { pad: string; stacked: string }> = {
  sm: { pad: 'p-0.5', stacked: 'rounded-[16px]' },
  md: { pad: 'p-1', stacked: 'rounded-[20px]' },
  lg: { pad: 'p-1', stacked: 'rounded-[24px]' },
};

const rules: Record<GlassButtonGroupSize, string> = { sm: 'h-3.5', md: 'h-4', lg: 'h-5' };

const items: Record<GlassButtonGroupSize, string> = {
  sm: 'h-7 min-w-7 gap-1.5 px-3 text-[13px] [&_svg]:size-3.5',
  md: 'h-8 min-w-8 gap-2 px-3.5 text-sm [&_svg]:size-4',
  lg: 'h-10 min-w-10 gap-2 px-4.5 text-[15px] [&_svg]:size-[18px]',
};

const TOUCH_HOLD = 1200;
const WHITE = 'bg-white text-neutral-900';

const surfaces: Record<GlassMaterial, string> = {
  clear: CLEAR_GLASS_CLASS,
  tinted: '',
};

export function GlassButtonGroup({
  children,
  orientation = 'horizontal',
  size = 'md',
  material: ownMaterial,
  surface: _surface,
  tint: _tint,
  disabled,
  loop,
  tempo,
  className = '',
  ...rest
}: GlassButtonGroupProps) {
  const vertical = orientation === 'vertical';
  const coloured = /(^|\s)!?bg-/.test(className);
  const material = ownMaterial ?? (coloured ? 'tinted' : 'clear');

  if (Children.toArray(children).some(child => isValidElement(child) && child.type === GlassButtonGroup)) {
    return (
      <Frame
        orientation={orientation}
        disabled={disabled}
        loop={loop}
        data-glass-tempo={tempo}
        className={`inline-flex shrink-0 gap-2 ${vertical ? 'flex-col items-stretch' : 'items-center'} ${className}`}
        {...rest}>
        {children}
      </Frame>
    );
  }

  const white = material === 'tinted' && !coloured ? WHITE : '';
  const corners = /(^|\s)!?rounded-/.test(className) ? '' : vertical ? bodies[size].stacked : 'rounded-full';

  return (
    <Frame
      orientation={orientation}
      disabled={disabled}
      loop={loop}
      data-glass-host=""
      data-glass-tempo={tempo}
      className={`relative inline-flex shrink-0 ${vertical ? 'flex-col items-stretch' : 'items-center'} ${corners} ${bodies[size].pad} font-semibold whitespace-nowrap select-none ${surfaces[material]} ${white} ${className}`}
      {...rest}>
      <GroupContext.Provider value={{ size, vertical }}>{children}</GroupContext.Provider>
    </Frame>
  );
}

export function GlassButtonGroupItem({
  children,
  asChild = false,
  reveal,
  className = '',
  type = 'button',
  disabled,
  ...rest
}: GlassButtonGroupItemProps) {
  const { size } = useContext(GroupContext);
  const toolbarDisabled = useContext(ToolbarDisabledContext);
  const isDisabled = Boolean(disabled || toolbarDisabled);
  const classes = `inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-inherit transition-colors duration-150 ease-out hover:bg-black/[0.06] active:bg-black/[0.1] dark:hover:bg-white/[0.1] dark:active:bg-white/[0.15] motion-reduce:transition-none ${items[size]} outline-none focus-visible:ring-2 focus-visible:ring-[#3291FF] disabled:pointer-events-none disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40 [&_svg]:shrink-0`;

  const [open, setOpen] = useState(false);
  const closing = useRef(0);
  useEffect(() => () => clearTimeout(closing.current), []);
  const opening = reveal !== undefined && !asChild;

  const turn = (next: boolean, after = 0) => {
    clearTimeout(closing.current);
    const go = () => setOpen(next);
    if (after) closing.current = window.setTimeout(go, after);
    else go();
  };

  const { onPointerEnter, onPointerLeave, onFocus, onBlur, ...plain } = rest;
  const reach = opening
    ? {
        'aria-label': reveal,
        ...plain,
        onPointerEnter: (event: PointerEvent<HTMLButtonElement>) => (onPointerEnter?.(event), turn(true)),
        onPointerLeave: (event: PointerEvent<HTMLButtonElement>) => (
          onPointerLeave?.(event), turn(false, event.pointerType === 'touch' ? TOUCH_HOLD : 0)
        ),
        onFocus: (event: FocusEvent<HTMLButtonElement>) => (
          onFocus?.(event), event.currentTarget.matches(':focus-visible') && turn(true)
        ),
        onBlur: (event: FocusEvent<HTMLButtonElement>) => (onBlur?.(event), turn(false)),
      }
    : rest;

  const face = opening ? (
    <>
      {children}
      {open && <span>{reveal}</span>}
    </>
  ) : (
    children
  );

  if (asChild) {
    const child = Children.only(children) as ReactElement<{ className?: string; ref?: Ref<HTMLElement> }> & {
      ref?: Ref<HTMLElement>;
    };
    return cloneElement(child, {
      ...rest,
      'aria-disabled': isDisabled || rest['aria-disabled'],
      className: `${classes} ${child.props.className ?? ''} ${className}`,
    } as Record<string, unknown>);
  }
  return (
    <button type={type} disabled={isDisabled} className={`${classes} ${className}`} {...reach}>
      {face}
    </button>
  );
}

export function GlassButtonGroupSeparator({ className = '' }: { className?: string }) {
  const { size, vertical } = useContext(GroupContext);
  return (
    <span
      role="separator"
      aria-orientation={vertical ? 'horizontal' : 'vertical'}
      className={`shrink-0 bg-current opacity-20 ${vertical ? 'mx-2.5 my-0.5 h-px' : `mx-0.5 ${rules[size]} w-px`} ${className}`}
    />
  );
}

export function GlassButtonGroupText({
  children,
  className = '',
  ...rest
}: { children?: ReactNode; className?: string } & Omit<HTMLAttributes<HTMLSpanElement>, 'children' | 'className'>) {
  const { size } = useContext(GroupContext);
  return (
    <span className={`inline-flex shrink-0 items-center justify-center ${items[size]} font-medium opacity-70 ${className}`} {...rest}>
      {children}
    </span>
  );
}

export default GlassButtonGroup;
