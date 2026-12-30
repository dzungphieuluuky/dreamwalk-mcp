import * as appState from '@src/stores/appState';
import { runtimeBridge } from '@src/core/runtime-bridge';
import { chromeStateStorage, peekPersistedState, loadChromeJson, saveChromeJson } from '@src/stores/chromeStateStorage';
import {
  isDarkTheme,
  addThemeChangeListener,
  removeThemeChangeListener,
} from '@src/render_prescript/src/utils/themeDetector';
import * as instructionsService from '@src/components/sidebar/Instructions/instructionsService';
import * as instructionGeneratorCompact from '@src/components/sidebar/Instructions/instructionGeneratorCompact';
import * as selfReflectionStore from '@src/services/self-reflection-store';
import { MAX_SELF_REFLECTIONS } from '../../../../packages/core-parser/src/self-reflection';
import { subscribeDomHub } from '@src/core/dom-hub';
import { openTraceViewer } from '@src/render_prescript/src/renderer/cardTransparency';
import { AutomationService } from '@src/services/automation.service';
import { META_TOOLS } from '@src/core/metaTools';
import { isLocalBrowserTool, toolParts } from '../../../../packages/core-protocol/src/tool-identity';
import { telemetry } from '@src/utils/telemetry';
import { logMessage } from '@src/utils/helpers';
import * as aistudioCleanup from '@src/plugins/adapters/aistudio-cleanup';
import { startPass } from '@src/plugins/adapters/aistudio-pass';
import type { MCPPopoverProps } from './mcpPopover/mcpPopover';

export interface PopoverChunk {
  mountPopover: (
    container: HTMLElement,
    deps: Record<string, unknown>,
    props: MCPPopoverProps,
  ) => { unmount: () => void };
  unmountPopover: (root: { unmount: () => void } | null) => void;
}

declare global {
  var __DW_SIDEBAR_DEPS__: Record<string, unknown> | undefined;
}

export function ensureUiDeps(extra?: Record<string, unknown>): Record<string, unknown> {
  const deps: Record<string, unknown> = {
    appState,
    runtimeBridge,
    chromeStateStorage: { chromeStateStorage, peekPersistedState, loadChromeJson, saveChromeJson },
    themeDetector: { isDarkTheme, addThemeChangeListener, removeThemeChangeListener },
    instructionsService,
    instructionGeneratorCompact,
    selfReflectionStore,
    selfReflection: { MAX_SELF_REFLECTIONS },
    domHub: { subscribeDomHub },
    cardTransparency: { openTraceViewer },
    automationService: { AutomationService },
    metaTools: { META_TOOLS },
    toolIdentity: { isLocalBrowserTool, toolParts },
    telemetry: { telemetry },
    helpers: { logMessage },
    aistudioCleanup,
    aistudioPass: { startPass },
    ...extra,
  };
  globalThis.__DW_SIDEBAR_DEPS__ = deps;
  return deps;
}

let popoverChunkPromise: Promise<PopoverChunk> | null = null;
let popoverChunk: PopoverChunk | null = null;

export function loadPopoverChunk(): Promise<PopoverChunk> {
  if (popoverChunk) return Promise.resolve(popoverChunk);
  if (!popoverChunkPromise) {
    if (typeof chrome === 'undefined' || typeof chrome.runtime?.getURL !== 'function') {
      return Promise.reject(new Error('Extension runtime unavailable'));
    }
    const url = chrome.runtime.getURL('content/popover.js');
    popoverChunkPromise = (import(/* @vite-ignore */ url) as Promise<PopoverChunk>)
      .then(mod => (popoverChunk = mod))
      .catch(err => {
        popoverChunkPromise = null;
        throw err;
      });
  }
  return popoverChunkPromise;
}
