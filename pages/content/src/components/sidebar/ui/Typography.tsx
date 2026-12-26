import type React from 'react';
import { cn } from '@src/lib/utils';

interface TypographyProps {
  variant: 'h1' | 'h2' | 'h3' | 'h4' | 'subtitle' | 'body' | 'small' | 'caption';
  className?: string;
  children: React.ReactNode;
}

const TEXT_COLOR_RE =
  /(^|\s)(?:dark:)?text-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black|primary|secondary|muted|destructive|accent)\b/;

const Typography: React.FC<TypographyProps> = ({ variant, className, children }) => {
  const baseStyles = 'font-inter';

  const variantStyles = {
    h1: 'scroll-m-20 text-2xl font-semibold tracking-tight',
    h2: 'scroll-m-20 text-xl font-semibold tracking-tight',
    h3: 'scroll-m-20 text-lg font-semibold tracking-tight',
    h4: 'scroll-m-20 text-base font-semibold tracking-tight',
    subtitle: 'text-sm font-medium',
    body: 'text-sm',
    small: 'text-xs',
    caption: 'text-xs',
  };

  const defaultColors = {
    h1: 'text-slate-900 dark:text-slate-50',
    h2: 'text-slate-900 dark:text-slate-50',
    h3: 'text-slate-900 dark:text-slate-50',
    h4: 'text-slate-900 dark:text-slate-50',
    subtitle: 'text-slate-600 dark:text-slate-400',
    body: 'text-slate-700 dark:text-slate-300',
    small: 'text-slate-700 dark:text-slate-300',
    caption: 'text-slate-500 dark:text-slate-500',
  };

  const hasColorOverride = Boolean(className && TEXT_COLOR_RE.test(className));

  const Component =
    variant === 'h1' ? 'h1' : variant === 'h2' ? 'h2' : variant === 'h3' ? 'h3' : variant === 'h4' ? 'h4' : 'div';

  return (
    <Component
      className={cn(baseStyles, variantStyles[variant], !hasColorOverride && defaultColors[variant], className)}>
      {children}
    </Component>
  );
};

export default Typography;
