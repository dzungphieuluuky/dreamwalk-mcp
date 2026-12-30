import '../../tailwind-input.css';
import './styles/sidebar.css';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { UserPreferences } from '@src/types/stores';
import Sidebar from './Sidebar';

export interface SidebarDeps {
  appState: Record<string, unknown>;
  runtimeBridge: unknown;
  initialPreferences: UserPreferences;
  [key: string]: unknown;
}

declare global {
  var __DW_SIDEBAR_DEPS__: Record<string, unknown> | undefined;
}

export function mountSidebar(container: HTMLElement, deps: SidebarDeps, existingRoot?: Root | null): Root {
  globalThis.__DW_SIDEBAR_DEPS__ = deps;
  const root = existingRoot ?? createRoot(container);
  root.render(<Sidebar initialPreferences={deps.initialPreferences} />);
  return root;
}

export function unmountSidebar(root: Root | null): void {
  if (!root) return;
  try {
    root.unmount();
  } catch (error) {
    console.error('Error unmounting Sidebar root:', error);
  }
}
