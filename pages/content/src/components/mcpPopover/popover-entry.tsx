import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MCPPopover, type MCPPopoverProps } from './mcpPopover';

declare global {
  var __DW_SIDEBAR_DEPS__: Record<string, unknown> | undefined;
}

export function mountPopover(container: HTMLElement, deps: Record<string, unknown>, props: MCPPopoverProps): Root {
  globalThis.__DW_SIDEBAR_DEPS__ = deps;
  const root = createRoot(container);
  root.render(<MCPPopover {...props} />);
  return root;
}

export function unmountPopover(root: Root | null): void {
  if (!root) return;
  try {
    root.unmount();
  } catch (error) {
    console.error('Error unmounting MCPPopover root:', error);
  }
}
