import { createContext, useContext, type ReactNode, type Ref, type RefCallback } from 'react';

export type GlassSurface = 'liquid' | 'frosted' | 'hybrid';
export type GlassMaterial = 'clear' | 'tinted';
export type GlassTempo = 'default' | 'quick';

export const DEFAULT_SURFACE: GlassSurface = 'hybrid';

const SurfaceContext = createContext<GlassSurface | null>(null);

export function GlassSurfaceProvider({ surface, children }: { surface: GlassSurface; children?: ReactNode }) {
  return <SurfaceContext.Provider value={surface}>{children}</SurfaceContext.Provider>;
}

export function useGlassSurface(own?: GlassSurface, otherwise: GlassSurface = 'liquid'): GlassSurface {
  const around = useContext(SurfaceContext);
  return own ?? around ?? otherwise;
}

export const GLASS_CSS = `
:where([data-glass-host]){position:relative;isolation:isolate;-webkit-tap-highlight-color:transparent}
[data-glass-host]:focus-visible{outline:2px solid #3291FF;outline-offset:2px}
@keyframes glass-in{from{opacity:0;transform:translateY(4px)}}
[data-glass-in]{animation:glass-in .22s cubic-bezier(.2,.8,.2,1) both}
@keyframes glass-draw{from{stroke-dashoffset:25}}
[data-glass-draw]{stroke-dasharray:25;animation:glass-draw .36s cubic-bezier(.65,0,.35,1) .08s both}
@keyframes glass-spin{to{transform:rotate(1turn)}}
[data-glass-spin]{animation:glass-spin .8s linear infinite}
@keyframes glass-fade{from{opacity:0}}
@keyframes glass-breathe{50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){[data-glass-draw]{animation:none}[data-glass-in]{animation:glass-fade .15s ease-out both}[data-glass-spin]{animation:glass-breathe 1.6s ease-in-out infinite}}
`;

const injectedRoots = new WeakSet<Node>();

export function ensureGlassStyles(el: Element | null): void {
  if (!el || typeof document === 'undefined') return;
  const root = el.getRootNode();
  const target = root instanceof ShadowRoot ? root : (el.ownerDocument?.head ?? document.head);
  if (!target) return;
  const existing = target.querySelector('style[data-dw-glass-styles]');
  if (existing) {
    injectedRoots.add(root);
    return;
  }
  const style = (el.ownerDocument ?? document).createElement('style');
  style.setAttribute('data-dw-glass-styles', '');
  style.textContent = GLASS_CSS;
  target.appendChild(style);
  injectedRoots.add(root);
}

export function mergeRefs<T>(...refs: Array<Ref<T> | undefined>): RefCallback<T> {
  return (value: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === 'function') {
        ref(value);
      } else {
        (ref as { current: T | null }).current = value;
      }
    }
  };
}

// Style injection runs via ensureGlassStyles ref callbacks so Preact never
// renders raw <style> text nodes inside buttons (which would pollute textContent).
export function GlassStyles(): null {
  return null;
}

export const CLEAR_GLASS_CLASS =
  'border border-black/10 bg-white/65 text-neutral-900 shadow-sm backdrop-blur-md backdrop-saturate-150 dark:border-white/15 dark:bg-white/12 dark:text-white';

export const GLASS_INTERACTIVE_CLASS =
  'transition-[background-color,border-color,box-shadow,transform,filter] duration-150 ease-out hover:brightness-[0.97] dark:hover:brightness-110 active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none';
