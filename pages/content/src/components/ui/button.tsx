import * as React from 'react';
import { cn } from '@src/lib/utils';

// Simpler Slot implementation that doesn't try to access children.ref
const Slot = React.forwardRef<HTMLElement, React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }>(
  ({ children, ...props }, _ref) => {
    if (!children || !React.isValidElement(children)) {
      return null;
    }

    // Simple clone without trying to merge refs
    return React.cloneElement(children, props);
  },
);
Slot.displayName = 'Slot';

export type ButtonVariant = 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link';
export type ButtonSize = 'default' | 'sm' | 'lg' | 'icon';

const BASE_CLASSES =
  'inline-flex items-center justify-center rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50';

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  default: 'bg-primary text-primary-foreground hover:bg-primary/90 dark:bg-primary/80 dark:hover:bg-primary/70',
  destructive:
    'bg-destructive text-destructive-foreground hover:bg-destructive/90 dark:bg-destructive/80 dark:hover:bg-destructive/70',
  outline: 'border bg-background dark:bg-background',
  secondary:
    'bg-secondary text-secondary-foreground hover:bg-secondary/80 dark:bg-secondary/80 dark:hover:bg-secondary/70',
  ghost: '',
  link: 'text-primary underline-offset-4 hover:underline dark:text-primary-foreground',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  default: 'h-10 px-4 py-2',
  sm: 'h-9 rounded-md px-3',
  lg: 'h-11 rounded-md px-8',
  icon: 'h-10 w-10',
};

const hasSizeOverride = (className?: string) => Boolean(className && /(^|\s)(?:h|w|size)-/.test(className));
const hasHoverBg = (className?: string) => Boolean(className && /(^|\s)(?:dark:)?hover:bg-/.test(className));
const hasHoverText = (className?: string) => Boolean(className && /(^|\s)(?:dark:)?hover:text-/.test(className));
const hasBorderColor = (className?: string) =>
  Boolean(className && /(^|\s)(?:dark:)?border-(?![0-9]+(?:\s|$))/.test(className));

export function buttonVariants({
  variant = 'default',
  size = 'default',
  className,
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
} = {}): string {
  const accentHoverBg =
    (variant === 'outline' || variant === 'ghost') && !hasHoverBg(className)
      ? 'hover:bg-accent dark:hover:bg-accent'
      : undefined;
  const accentHoverText =
    (variant === 'outline' || variant === 'ghost') && !hasHoverText(className)
      ? 'hover:text-accent-foreground dark:hover:text-accent-foreground'
      : undefined;
  const outlineBorder =
    variant === 'outline' && !hasBorderColor(className) ? 'border-input dark:border-input' : undefined;
  const sizeClass = hasSizeOverride(className)
    ? SIZE_CLASSES[size]
        .split(' ')
        .filter(cls => !/^(?:h|w)-/.test(cls))
        .join(' ')
    : SIZE_CLASSES[size];

  return cn(
    BASE_CLASSES,
    VARIANT_CLASSES[variant],
    outlineBorder,
    accentHoverBg,
    accentHoverText,
    sizeClass,
    className,
  );
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return <Comp className={buttonVariants({ variant, size, className })} ref={ref} {...props} />;
  },
);
Button.displayName = 'Button';

export { Button };
