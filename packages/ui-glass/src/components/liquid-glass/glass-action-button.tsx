import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';

import {
  CLEAR_GLASS_CLASS,
  GLASS_INTERACTIVE_CLASS,
  ensureGlassStyles,
  mergeRefs,
  type GlassMaterial,
  type GlassSurface,
} from './glass-surface';

export type GlassActionState = 'idle' | 'pending' | 'success';

export type GlassActionSweep = {
  change?: () => unknown;
  from?: string;
  colors?: readonly string[] | null;
  tune?: Record<string, unknown>;
};

export type GlassActionButtonProps = {
  children: ReactNode;
  onAction: () => unknown;
  onActionError?: (error: unknown) => void;
  pendingLabel?: ReactNode;
  successLabel?: ReactNode;
  errorLabel?: ReactNode;
  resetAfter?: number;
  resetKey?: unknown;
  icon?: ReactNode;
  sweep?: boolean | GlassActionSweep;
  material?: GlassMaterial;
  surface?: GlassSurface;
  size?: 'sm' | 'md' | 'lg';
  tint?: number;
  className?: string;
  ref?: Ref<HTMLButtonElement>;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className' | 'onClick'>;

const sizes = {
  sm: { host: 'h-8 pl-4 text-[13px]', drop: 'size-8 [&_svg]:size-3.5', apart: 52, merged: 30, cap: 32 },
  md: { host: 'h-10 pl-5 text-sm', drop: 'size-10 [&_svg]:size-4', apart: 65, merged: 36, cap: 40 },
  lg: { host: 'h-12 pl-6 text-[15px]', drop: 'size-12 [&_svg]:size-[18px]', apart: 78, merged: 42, cap: 48 },
};

const MERGED_SHIFT = 3;

const surfaces: Record<GlassMaterial, string> = {
  clear: CLEAR_GLASS_CLASS,
  tinted: '',
};

const ease = 'duration-200 ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none';

const svgProps = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
} as const;

const Arrow = () => (
  <svg {...svgProps} strokeWidth="2">
    <path d="M4 12h14" />
    <path d="m11 5 7 7-7 7" />
  </svg>
);

const Spinner = () => (
  <svg {...svgProps} strokeWidth="2.5" data-glass-spin="">
    <path d="M21 12a9 9 0 1 1-6.22-8.56" />
  </svg>
);

const Check = () => (
  <svg {...svgProps} strokeWidth="2.5">
    <path data-glass-draw="" d="M4.5 12.75l6 6 9-13.5" />
  </svg>
);

export function GlassActionButton({
  children,
  onAction,
  onActionError,
  pendingLabel,
  successLabel,
  errorLabel,
  resetAfter = 0,
  resetKey,
  icon,
  sweep = false,
  material = 'clear',
  surface: _surface,
  size = 'md',
  tint: _tint,
  className = '',
  type = 'button',
  ref,
  ...rest
}: GlassActionButtonProps) {
  const s = sizes[size];
  const [state, setState] = useState<GlassActionState>('idle');
  const [failed, setFailed] = useState(false);
  const [touched, setTouched] = useState(false);
  const [labelWidth, setLabelWidth] = useState<number>();
  const sizer = useRef<HTMLSpanElement>(null);
  const alive = useRef(true);

  const label =
    state === 'pending'
      ? (pendingLabel ?? children)
      : state === 'success'
        ? (successLabel ?? children)
        : failed
          ? (errorLabel ?? children)
          : children;

  useEffect(() => {
    const el = sizer.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setLabelWidth(el.offsetWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (state !== 'success' || !resetAfter) return;
    const id = setTimeout(() => setState('idle'), resetAfter);
    return () => clearTimeout(id);
  }, [state, resetAfter]);

  const runId = useRef(0);
  const lastKey = useRef(resetKey);
  useEffect(() => {
    if (Object.is(lastKey.current, resetKey)) return;
    lastKey.current = resetKey;
    runId.current++;
    setState('idle');
    setFailed(false);
  }, [resetKey]);

  const run = () => {
    const id = ++runId.current;
    const current = () => alive.current && id === runId.current;
    setTouched(true);
    setFailed(false);
    setState('pending');
    const work = new Promise<unknown>(done => done(onAction()));
    const land = () => {
      if (!current()) return;
      setState('success');
    };
    const fail = (error: unknown) => {
      if (current()) {
        setState('idle');
        setFailed(true);
      }
      onActionError?.(error);
    };
    const turn = sweep === true ? {} : sweep || null;
    if (!turn) {
      void work.then(land, fail);
      return;
    }
    const change = () => {
      if (!current()) return;
      land();
      return turn.change?.();
    };
    void work.then(change, fail);
  };

  const press = (event: MouseEvent<HTMLButtonElement>) => {
    if (state !== 'idle' || rest.disabled) {
      event.preventDefault();
      return;
    }
    run();
  };

  const swap = touched ? { 'data-glass-in': '' } : {};
  const labelStyle: CSSProperties = labelWidth !== undefined ? { width: labelWidth } : {};

  return (
    <button
      ref={ref ? mergeRefs(ensureGlassStyles, ref) : ensureGlassStyles}
      type={type}
      data-glass-host=""
      data-glass-tempo="quick"
      data-state={state}
      aria-disabled={state !== 'idle' || undefined}
      onClick={press}
      style={{ paddingRight: s.merged }}
      className={`relative inline-flex shrink-0 cursor-pointer items-center rounded-full font-semibold whitespace-nowrap outline-none select-none focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:cursor-default data-disabled:cursor-not-allowed data-disabled:opacity-40 ${GLASS_INTERACTIVE_CLASS} ${s.host} ${surfaces[material]} ${className}`}
      {...rest}>
      <span
        aria-hidden
        className={`relative inline-flex items-center overflow-hidden transition-[width] ${ease}`}
        style={labelStyle}>
        <span ref={sizer} className="invisible absolute whitespace-nowrap">
          {label}
        </span>
        <span key={`${state}:${failed ? 1 : 0}`} {...swap}>
          {label}
        </span>
      </span>
      <span
        aria-hidden
        className={`shrink-0 transition-[width] ${ease}`}
        style={{ width: state === 'idle' ? s.apart - s.merged : 0 }}
      />
      {state === 'idle' && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-2 w-px bg-current opacity-20"
          style={{ right: s.cap }}
        />
      )}
      <span
        aria-hidden
        className={`pointer-events-none absolute top-0 right-0 flex items-center justify-center transition-[translate] [&_svg]:shrink-0 ${ease} ${s.drop}`}
        style={{ translate: state === 'idle' ? undefined : `${-MERGED_SHIFT}px` }}>
        <span key={state} className="flex" {...swap}>
          {state === 'pending' ? <Spinner /> : state === 'success' ? <Check /> : (icon ?? <Arrow />)}
        </span>
      </span>
      <span className="sr-only">{children}</span>
      <span role="status" className="sr-only">
        {state === 'pending'
          ? (pendingLabel ?? '')
          : state === 'success'
            ? (successLabel ?? '')
            : failed
              ? (errorLabel ?? '')
              : ''}
      </span>
    </button>
  );
}

export default GlassActionButton;
