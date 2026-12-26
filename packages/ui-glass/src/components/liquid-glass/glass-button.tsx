import {
  Children,
  cloneElement,
  type ButtonHTMLAttributes,
  type ReactElement,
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
  type GlassTempo,
} from './glass-surface';

export type GlassButtonSize = 'sm' | 'md' | 'lg' | 'xl';

export type GlassButtonProps = {
  children?: ReactNode;
  material?: GlassMaterial;
  surface?: GlassSurface;
  size?: GlassButtonSize;
  icon?: ReactNode;
  iconPosition?: 'start' | 'end';
  tint?: number;
  pull?: boolean;
  asChild?: boolean;
  tempo?: GlassTempo;
  className?: string;
  ref?: Ref<HTMLButtonElement>;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'>;

const sizes: Record<GlassButtonSize, string> = {
  sm: 'h-8 gap-1.5 px-4 text-[13px] [&_svg]:size-3.5',
  md: 'h-10 gap-2 px-5 text-sm [&_svg]:size-4',
  lg: 'h-12 gap-2 px-6 text-[15px] [&_svg]:size-[18px]',
  xl: 'h-16 gap-2.5 px-8 text-lg [&_svg]:size-5',
};

const surfaces: Record<GlassMaterial, string> = {
  clear: CLEAR_GLASS_CLASS,
  tinted: '',
};

export function GlassButton({
  children,
  material = 'clear',
  surface: _surface,
  size = 'md',
  icon,
  iconPosition = 'end',
  tint: _tint,
  pull: _pull = true,
  asChild = false,
  tempo,
  className = '',
  type = 'button',
  ref,
  ...rest
}: GlassButtonProps) {
  const own = asChild
    ? `${(Children.only(children) as ReactElement<{ className?: string }>).props.className ?? ''} ${className}`
    : className;
  const corners = /(^|\s)!?rounded-/.test(own) ? '' : 'rounded-full';
  const classes = `relative inline-flex shrink-0 cursor-pointer items-center justify-center ${corners} font-semibold whitespace-nowrap select-none outline-none focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 aria-disabled:opacity-40 [&_svg]:shrink-0 ${GLASS_INTERACTIVE_CLASS} ${sizes[size]} ${surfaces[material]}`;

  const content = (label: ReactNode) => (
    <>
      {icon && iconPosition === 'start' && icon}
      {label}
      {icon && iconPosition === 'end' && icon}
    </>
  );

  if (asChild) {
    const child = Children.only(children) as ReactElement<{
      className?: string;
      children?: ReactNode;
      ref?: Ref<HTMLElement>;
    }> & { ref?: Ref<HTMLElement> };
    const childRef = child.props.ref ?? child.ref;
    return cloneElement(
      child,
      {
        ...rest,
        ref: mergeRefs<HTMLElement>(ensureGlassStyles, ref as Ref<HTMLElement> | undefined, childRef),
        'data-glass-host': '',
        'data-glass-tempo': tempo,
        className: `${classes} ${child.props.className ?? ''} ${className}`,
      } as Record<string, unknown>,
      content(child.props.children),
    );
  }

  return (
    <button
      ref={ref ? mergeRefs(ensureGlassStyles, ref) : ensureGlassStyles}
      data-glass-host=""
      data-glass-tempo={tempo}
      type={type}
      className={`${classes} ${className}`}
      {...rest}>
      {content(children)}
    </button>
  );
}

export default GlassButton;
