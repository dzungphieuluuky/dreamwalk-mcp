import {
  resolveToolInputSchema,
  supportsHashline,
} from '../../../../../../packages/core-protocol/src/schema-sanitizer';
import {
  generateInstructionsCompact,
  generateInstructionsJson,
  resetSessionDelimiterForTests,
} from './instructionGeneratorCompact';
import { promptPlugins } from './promptPlugins';
import { useAppState } from '../../../stores/appState';
import {
  getSelfReflections,
  hydrateSelfReflections,
  subscribeSelfReflections,
} from '../../../services/self-reflection-store';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('instructionsService');

export const instructionsState = {
  instructions: '',
  updating: false, // Flag to prevent circular updates
  setInstructions: (newInstructions: string) => {
    // Don't update if the value hasn't changed
    if (instructionsState.instructions === newInstructions) {
      return;
    }

    // Prevent recursive updates
    if (instructionsState.updating) {
      logger.warn('[InstructionsState] Prevented recursive update');
      return;
    }

    // Set flag to prevent circular updates
    instructionsState.updating = true;
    instructionsState.instructions = newInstructions;

    logger.debug(`Broadcasting instruction update to ${instructionsState.listeners.length} listeners`);

    // Call all registered listeners when instructions change
    try {
      instructionsState.listeners.forEach((listener, index) => {
        try {
          listener(newInstructions);
        } catch (error) {
          logger.error(`Error in listener ${index}:`, error);
        }
      });
    } finally {
      // Reset flag immediately after all listeners have been called
      instructionsState.updating = false;
    }
  },
  listeners: [] as ((instructions: string) => void)[],
  subscribe: (listener: (instructions: string) => void) => {
    instructionsState.listeners.push(listener);
    logger.debug(`Listener subscribed (total: ${instructionsState.listeners.length})`);
    // Return unsubscribe function
    return () => {
      const index = instructionsState.listeners.indexOf(listener);
      if (index !== -1) {
        instructionsState.listeners.splice(index, 1);
        logger.debug(`Listener unsubscribed (total: ${instructionsState.listeners.length})`);
      }
    };
  },
};

function getNormalizedEnabledTools(): Array<{ name: string; description: string; schema: string }> {
  const { availableTools, isToolEnabled } = useAppState.getState();
  if (!Array.isArray(availableTools) || typeof isToolEnabled !== 'function') return [];
  return availableTools
    .filter(tool => isToolEnabled(tool.name))
    .map(tool => ({
      name: tool.name,
      providerId: tool.providerId,
      promptEager: tool.promptEager,
      description: tool.description || '',
      schema: JSON.stringify(resolveToolInputSchema(tool) ?? {}),
    }));
}

export function computeInstructionsInputSignature(): string {
  const { availableTools, isToolEnabled } = useAppState.getState();
  const { preferences } = useAppState.getState();
  const safeTools = Array.isArray(availableTools) ? availableTools : [];
  const canCheckEnabled = typeof isToolEnabled === 'function';
  const allSig = safeTools
    .map(
      tool =>
        `${tool.providerId || ''}:${tool.name}:${tool.promptEager}:${tool.description || ''}:${supportsHashline(tool)}:${JSON.stringify(resolveToolInputSchema(tool) ?? {})}`,
    )
    .sort()
    .join('|');
  const enabledSig = canCheckEnabled
    ? safeTools
        .filter(tool => isToolEnabled(tool.name))
        .map(tool => tool.name)
        .sort()
        .join('|')
    : '';
  const reflectionsSig = getSelfReflections().join('\n');
  const disabledPluginsSig = (preferences.disabledPromptPlugins || []).slice().sort().join(',');
  return [
    preferences.promptMode || 'compact',
    preferences.customInstructionsEnabled ? '1' : '0',
    preferences.customInstructions || '',
    disabledPluginsSig,
    useAppState.getState().serverInfo?.hostOs ?? '',
    useAppState.getState().serverInfo?.rtkAvailable ? '1' : '0',
    reflectionsSig,
    allSig,
    enabledSig,
  ].join('\0');
}

export function buildCurrentInstructions(): string {
  const enabledTools = getNormalizedEnabledTools();
  const { preferences } = useAppState.getState();
  const customInstructions = preferences.customInstructions || '';
  const customInstructionsEnabled = !!preferences.customInstructionsEnabled;
  const disabledPromptPlugins = preferences.disabledPromptPlugins;
  const hostOs = useAppState.getState().serverInfo?.hostOs;
  const rtkAvailable = Boolean(useAppState.getState().serverInfo?.rtkAvailable);
  const selfReflections = getSelfReflections();

  return preferences.promptMode === 'full'
    ? generateInstructionsJson(
        enabledTools,
        customInstructions,
        customInstructionsEnabled,
        hostOs,
        undefined,
        rtkAvailable,
        selfReflections,
        disabledPromptPlugins,
      )
    : generateInstructionsCompact(
        enabledTools,
        customInstructions,
        customInstructionsEnabled,
        hostOs,
        undefined,
        rtkAvailable,
        selfReflections,
        disabledPromptPlugins,
      );
}

// Compact format-only prompt (no custom instructions or prompt plugins) for inline parse-error retries.
export function buildCompactInstructions(): string {
  const enabledTools = getNormalizedEnabledTools();
  if (!enabledTools.length) return '';
  const hostOs = useAppState.getState().serverInfo?.hostOs;
  const rtkAvailable = Boolean(useAppState.getState().serverInfo?.rtkAvailable);
  const selfReflections = getSelfReflections();
  return generateInstructionsCompact(
    enabledTools,
    undefined,
    false,
    hostOs,
    undefined,
    rtkAvailable,
    selfReflections,
    promptPlugins.map(p => p.id),
  ).trim();
}

let syncUnsubscribers: Array<() => void> | null = null;
let lastSyncedSignature: string | null = null;

function syncIfChanged(): void {
  const nextSignature = computeInstructionsInputSignature();
  if (nextSignature === lastSyncedSignature) return;
  lastSyncedSignature = nextSignature;
  const next = buildCurrentInstructions();
  instructionsState.setInstructions(next);
}

/**
 * Idempotent sidebar-independent subscription that keeps `instructionsState`
 * synced with `useAppState` and `useAppState`. Keying on the input signature
 * ensures manual edits saved in `InstructionManager` persist until tools or
 * preferences actually change.
 */
export function syncInstructionsForConversation(): void {
  syncIfChanged();
}

export function ensureInstructionsSync(): () => void {
  if (!syncUnsubscribers) {
    lastSyncedSignature = null;
    const unsubTool = useAppState.subscribe(syncIfChanged);
    const unsubUI = useAppState.subscribe(syncIfChanged);
    const unsubConn = useAppState.subscribe(syncIfChanged);
    const unsubReflections = subscribeSelfReflections(syncIfChanged);
    syncUnsubscribers = [unsubTool, unsubUI, unsubConn, unsubReflections];
    syncIfChanged();
    void hydrateSelfReflections();
  }
  return () => {
    // Singleton stays alive for the lifetime of the content script so popover
    // Insert/Attach continues working regardless of Sidebar mount state.
  };
}

export function getCurrentInstructions(): string {
  ensureInstructionsSync();
  if (instructionsState.instructions) {
    return instructionsState.instructions;
  }
  const next = buildCurrentInstructions();
  lastSyncedSignature = computeInstructionsInputSignature();
  instructionsState.setInstructions(next);
  return next;
}

export async function resolveInstructionsForAction(timeoutMs = 500): Promise<string> {
  ensureInstructionsSync();
  const initialState = useAppState.getState();
  if (initialState.isLoadingEnablement && initialState.availableTools.length > 0) {
    await new Promise<void>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsubscribe: (() => void) | null = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        unsubscribe?.();
        resolve();
      };

      unsubscribe = useAppState.subscribe(state => {
        if (!state.isLoadingEnablement) {
          finish();
        }
      });

      if (!useAppState.getState().isLoadingEnablement) {
        finish();
        return;
      }

      timer = setTimeout(finish, timeoutMs);
    });
  }
  return getCurrentInstructions();
}

export function resetInstructionsSyncForTests(): void {
  if (syncUnsubscribers) {
    for (const unsub of syncUnsubscribers) {
      unsub();
    }
    syncUnsubscribers = null;
  }
  lastSyncedSignature = null;
  resetSessionDelimiterForTests();
  instructionsState.instructions = '';
  instructionsState.updating = false;
  instructionsState.listeners.length = 0;
}
