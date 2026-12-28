import * as React from 'react';
import { cn } from '@src/lib/utils';

const TOGGLE_SIZES = {
  sm: { container: 'w-8 h-4', circle: 'w-3 h-3', translate: 'translate-x-4' },
  md: { container: 'w-10 h-5', circle: 'h-4 w-4', translate: 'translate-x-5' },
};

export interface ToggleProps {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  className?: string;
  size?: 'sm' | 'md';
}

const SwitchBase: React.FC<ToggleProps & { variant: 'labeled' | 'plain' }> = ({
  label,
  checked,
  onChange,
  className,
  size = 'md',
  variant,
}) => {
  const s = TOGGLE_SIZES[size];
  const isPlain = variant === 'plain';
  return (
    <div className={cn('flex items-center', !isPlain && 'gap-2', className)}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative inline-flex flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-background',
          isPlain ? 'focus:ring-indigo-500' : 'focus:ring-slate-400',
          s.container,
          isPlain
            ? checked
              ? 'bg-indigo-600 dark:bg-indigo-500'
              : 'bg-slate-300 dark:bg-slate-700'
            : checked
              ? 'bg-slate-900 dark:bg-slate-50'
              : 'bg-slate-200 dark:bg-slate-700',
        )}>
        <span className="sr-only">{label}</span>
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none inline-block transform rounded-full shadow ring-0 transition duration-200 ease-in-out',
            s.circle,
            checked ? s.translate : 'translate-x-0',
            isPlain
              ? checked
                ? 'bg-white border-none'
                : 'bg-white dark:bg-slate-400 border-none'
              : 'bg-white dark:bg-slate-900',
          )}
        />
      </button>
      {!isPlain && <span className="text-sm font-medium text-slate-700 dark:text-slate-300">{label}</span>}
    </div>
  );
};

export const Toggle: React.FC<ToggleProps> = props => <SwitchBase {...props} variant="labeled" />;
export const ToggleWithoutLabel: React.FC<ToggleProps> = props => <SwitchBase {...props} variant="plain" />;

export interface TypographyProps {
  variant: 'h1' | 'h2' | 'h3' | 'h4' | 'subtitle' | 'body' | 'small' | 'caption';
  className?: string;
  children: React.ReactNode;
}

const TEXT_COLOR_RE =
  /(^|\s)(?:dark:)?text-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black|primary|secondary|muted|destructive|accent)\b/;

const TYPO_VARIANTS = {
  h1: 'scroll-m-20 text-2xl font-semibold tracking-tight',
  h2: 'scroll-m-20 text-xl font-semibold tracking-tight',
  h3: 'scroll-m-20 text-lg font-semibold tracking-tight',
  h4: 'scroll-m-20 text-base font-semibold tracking-tight',
  subtitle: 'text-sm font-medium',
  body: 'text-sm',
  small: 'text-xs',
  caption: 'text-xs',
};

const TYPO_COLORS = {
  h1: 'text-slate-900 dark:text-slate-50',
  h2: 'text-slate-900 dark:text-slate-50',
  h3: 'text-slate-900 dark:text-slate-50',
  h4: 'text-slate-900 dark:text-slate-50',
  subtitle: 'text-slate-600 dark:text-slate-400',
  body: 'text-slate-700 dark:text-slate-300',
  small: 'text-slate-700 dark:text-slate-300',
  caption: 'text-slate-500 dark:text-slate-500',
};

export const Typography: React.FC<TypographyProps> = ({ variant, className, children }) => {
  const Tag = variant === 'h1' || variant === 'h2' || variant === 'h3' || variant === 'h4' ? variant : 'div';
  const hasColor = Boolean(className && TEXT_COLOR_RE.test(className));
  return (
    <Tag className={cn('font-inter', TYPO_VARIANTS[variant], !hasColor && TYPO_COLORS[variant], className)}>
      {children}
    </Tag>
  );
};

const Slot = React.forwardRef<HTMLElement, React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }>(
  ({ children, ...props }, _ref) =>
    children && React.isValidElement(children) ? React.cloneElement(children, props) : null,
);
Slot.displayName = 'Slot';

export type ButtonVariant = 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link';
export type ButtonSize = 'default' | 'sm' | 'lg' | 'icon';

const BTN_BASE =
  'inline-flex items-center justify-center rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50';
const BTN_VARIANTS: Record<ButtonVariant, string> = {
  default: 'bg-primary text-primary-foreground hover:bg-primary/90 dark:bg-primary/80 dark:hover:bg-primary/70',
  destructive:
    'bg-destructive text-destructive-foreground hover:bg-destructive/90 dark:bg-destructive/80 dark:hover:bg-destructive/70',
  outline: 'border bg-background dark:bg-background',
  secondary:
    'bg-secondary text-secondary-foreground hover:bg-secondary/80 dark:bg-secondary/80 dark:hover:bg-secondary/70',
  ghost: '',
  link: 'text-primary underline-offset-4 hover:underline dark:text-primary-foreground',
};
const BTN_SIZES: Record<ButtonSize, string> = {
  default: 'h-10 px-4 py-2',
  sm: 'h-9 rounded-md px-3',
  lg: 'h-11 rounded-md px-8',
  icon: 'h-10 w-10',
};

export function buttonVariants({
  variant = 'default',
  size = 'default',
  className,
}: { variant?: ButtonVariant; size?: ButtonSize; className?: string } = {}): string {
  const isOutlineOrGhost = variant === 'outline' || variant === 'ghost';
  const sizeClass =
    className && /(^|\s)(?:h|w|size)-/.test(className)
      ? BTN_SIZES[size]
          .split(' ')
          .filter(c => !/^(?:h|w)-/.test(c))
          .join(' ')
      : BTN_SIZES[size];
  return cn(
    BTN_BASE,
    BTN_VARIANTS[variant],
    variant === 'outline' &&
      !(className && /(^|\s)(?:dark:)?border-(?![0-9]+(?:\s|$))/.test(className)) &&
      'border-input dark:border-input',
    isOutlineOrGhost &&
      !(className && /(^|\s)(?:dark:)?hover:bg-/.test(className)) &&
      'hover:bg-accent dark:hover:bg-accent',
    isOutlineOrGhost &&
      !(className && /(^|\s)(?:dark:)?hover:text-/.test(className)) &&
      'hover:text-accent-foreground dark:hover:text-accent-foreground',
    sizeClass,
    className,
  );
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return <Comp className={buttonVariants({ variant, size, className })} ref={ref} {...props} />;
  },
);
Button.displayName = 'Button';

const hasPad = (c?: string) => Boolean(c && /(^|\s)p[xytrbl]?-/.test(c));

export const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn(
        'rounded-lg border text-card-foreground shadow-sm dark:text-card-foreground-dark',
        !(className && /(^|\s)(?:dark:)?bg-/.test(className)) && 'bg-card dark:bg-card-dark',
        !(className && /(^|\s)dark:border-/.test(className)) && 'dark:border-border-dark',
        className,
      )}
      {...props}
    />
  ),
);
Card.displayName = 'Card';

export const CardHeader = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('flex flex-col space-y-1.5', !hasPad(className) && 'p-6', className)} {...props} />
  ),
);
CardHeader.displayName = 'CardHeader';

export const CardTitle = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('text-2xl font-semibold leading-none tracking-tight dark:text-card-title-dark', className)}
      {...props}
    />
  ),
);
CardTitle.displayName = 'CardTitle';

export const CardDescription = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('text-sm text-muted-foreground dark:text-card-description-dark', className)}
      {...props}
    />
  ),
);
CardDescription.displayName = 'CardDescription';

export const CardContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn(!hasPad(className) && 'p-6 pt-0', className)} {...props} />
  ),
);
CardContent.displayName = 'CardContent';

export const CardFooter = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn('flex items-center', !hasPad(className) && 'p-6 pt-0', className)} {...props} />
  ),
);
CardFooter.displayName = 'CardFooter';
