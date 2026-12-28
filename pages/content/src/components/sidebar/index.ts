import { SidebarManager } from './SidebarManager';
import type { SiteType } from './SidebarManager';

if (typeof window !== 'undefined') {
  window.addEventListener('error', event => {
    if (
      event.error?.message &&
      (event.error.message.includes('React') || event.error.message.includes('Minified React error'))
    ) {
      console.error('[Sidebar] React error caught by global handler:', event.error);
      const activeSidebarManager = window.activeSidebarManager;
      if (activeSidebarManager) {
        setTimeout(() => {
          try {
            const hostElement = activeSidebarManager.getShadowHost();
            if (hostElement && hostElement.style.display !== 'none') {
              activeSidebarManager.destroy();
              void activeSidebarManager.initialize();
            }
          } catch (reinitError) {
            console.error('[Sidebar] Error during re-initialization:', reinitError);
          }
        }, 500);
      }
    }
  });
}

export { SidebarManager, SidebarManager as BaseSidebarManager };
export type { SiteType };
