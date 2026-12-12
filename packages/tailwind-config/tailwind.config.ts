import type { Config } from 'tailwindcss';

export default {
  prefix: '',
  theme: {
    extend: {
      colors: {
        background: 'var(--ma-bg)',
        foreground: 'var(--ma-foreground)',
        card: { DEFAULT: 'var(--ma-card)', foreground: 'var(--ma-foreground)' },
        popover: { DEFAULT: 'var(--ma-popover)', foreground: 'var(--ma-foreground)' },
        primary: { DEFAULT: 'var(--ma-primary)', foreground: 'var(--ma-primary-foreground)' },
        muted: { DEFAULT: 'var(--ma-muted)', foreground: 'var(--ma-muted-foreground)' },
        accent: { DEFAULT: 'var(--ma-surface-hover)', foreground: 'var(--ma-foreground)' },
        border: 'var(--ma-border)',
        input: 'var(--ma-control-border)',
        ring: 'var(--ma-ring)',
      },
      fontFamily: {
        sans: ['var(--ma-font-sans)'],
        mono: ['var(--ma-font-mono)'],
      },
      borderRadius: {
        sm: 'var(--ma-radius-sm)',
        md: 'var(--ma-radius-md)',
        card: 'var(--ma-radius-card)',
        lg: 'var(--ma-radius-lg)',
        pill: 'var(--ma-radius-pill)',
      },
      boxShadow: {
        card: 'var(--ma-shadow-card)',
        float: 'var(--ma-shadow-float)',
      },
    },
  },
  plugins: [],
} as Omit<Config, 'content'>;
