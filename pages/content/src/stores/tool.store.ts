import { create } from 'zustand';
import { withDevtools } from './withDevtools';
import { eventBus } from '../events';
import { toolDefinitionHash } from '../../../../packages/core-protocol/src/schema-sanitizer';
import type { Tool, DetectedTool, ToolExecution } from '../types/stores';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('useToolStore');

export interface ToolState {
  availableTools: Tool[];
  detectedTools: DetectedTool[];
  toolExecutions: Record<string, ToolExecution>; // Store executions by ID
  isExecuting: boolean;
  lastExecutionId: string | null;
  // New: Tool enablement state
  enabledTools: Set<string>; // Set of enabled tool names
  enablementError: string | null;
  isLoadingEnablement: boolean; // Loading state for tool enablement

  // Actions
  setAvailableTools: (tools: Tool[]) => void;
  addDetectedTool: (tool: DetectedTool) => void;
  clearDetectedTools: () => void;
  startToolExecution: (toolName: string, parameters: Record<string, any>) => string; // Returns execution ID
  updateToolExecution: (execution: Partial<ToolExecution> & { id: string }) => void;
  completeToolExecution: (id: string, result: any, status: 'success' | 'error', error?: string) => void;
  getToolExecution: (id: string) => ToolExecution | undefined;
  // New: Tool enablement actions
  setToolsEnabled: (names: string[], enabled: boolean) => Promise<void>;
  isToolEnabled: (toolName: string) => boolean;
  loadToolEnablementState: () => Promise<void>;
}

const initialState: Omit<
  ToolState,
  | 'setAvailableTools'
  | 'addDetectedTool'
  | 'clearDetectedTools'
  | 'startToolExecution'
  | 'updateToolExecution'
  | 'completeToolExecution'
  | 'getToolExecution'
  | 'setToolsEnabled'
  | 'isToolEnabled'
  | 'loadToolEnablementState'
> = {
  availableTools: [],
  detectedTools: [],
  toolExecutions: {},
  isExecuting: false,
  lastExecutionId: null,
  enabledTools: new Set(), // Initially empty, will be populated when tools are set
  enablementError: null,
  isLoadingEnablement: false, // Initially not loading
};

let revision = 0;
let loadSeq = 0;

async function saveEnablement(change: { names: string[]; enabled: boolean } | { hashes: Record<string, string> }) {
  const before = revision;
  const reply = await chrome.runtime.sendMessage({ type: 'mcp:tool-enablement', change });
  if (!Array.isArray(reply?.enabled)) throw new Error(reply?.error || 'Missing tool preferences');
  if (before === revision) useToolStore.setState({ enabledTools: new Set<string>(reply.enabled) });
}

export const useToolStore = create<ToolState>()(
  withDevtools(
    (set, get) => ({
      ...initialState,

      setAvailableTools: (tools: Tool[]) => {
        set({ availableTools: tools });
        logger.debug('[ToolStore] Available tools updated:', tools);
        eventBus.emit('tool:list-updated', { tools });

        // Load tool enablement state from storage
        get().loadToolEnablementState();
      },

      addDetectedTool: (tool: DetectedTool) => {
        set(state => ({ detectedTools: [...state.detectedTools, tool] }));
        logger.debug('[ToolStore] Tool detected:', tool);
        eventBus.emit('tool:detected', { tools: [tool], source: tool.source || 'unknown' });
      },

      clearDetectedTools: () => {
        set({ detectedTools: [] });
        logger.debug('[ToolStore] Detected tools cleared.');
      },

      startToolExecution: (toolName: string, parameters: Record<string, any>): string => {
        const executionId = `exec_${toolName}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const newExecution: ToolExecution = {
          id: executionId,
          toolName,
          parameters,
          status: 'pending',
          timestamp: Date.now(),
          result: null,
        };
        set(state => ({
          toolExecutions: { ...state.toolExecutions, [executionId]: newExecution },
          isExecuting: true,
          lastExecutionId: executionId,
        }));
        logger.debug(`Starting execution for ${toolName} (ID: ${executionId})`, parameters);
        eventBus.emit('tool:execution-started', { toolName, callId: executionId });
        return executionId;
      },

      updateToolExecution: (executionUpdate: Partial<ToolExecution> & { id: string }) => {
        const { id, ...updateData } = executionUpdate;
        const existingExecution = get().toolExecutions[id];
        if (existingExecution) {
          const updatedExecution = { ...existingExecution, ...updateData, timestamp: Date.now() };
          set(state => {
            const nextExecutions = { ...state.toolExecutions, [id]: updatedExecution };
            return {
              toolExecutions: nextExecutions,
              isExecuting: Object.values(nextExecutions).some(ex => ex.status === 'pending'),
            };
          });
          logger.debug(`Execution updated (ID: ${id}):`, updatedExecution);
          if (updatedExecution.status === 'success' || updatedExecution.status === 'error') {
            eventBus.emit('tool:execution-completed', { execution: updatedExecution });
          }
        } else {
          logger.warn(`Attempted to update non-existent execution (ID: ${id})`);
        }
      },

      completeToolExecution: (id: string, result: any, status: 'success' | 'error', error?: string) => {
        const execution = get().toolExecutions[id];
        if (execution) {
          const completedExecution: ToolExecution = {
            ...execution,
            result,
            status,
            error,
            timestamp: Date.now(),
          };
          set(state => ({
            toolExecutions: { ...state.toolExecutions, [id]: completedExecution },
            isExecuting: Object.values(state.toolExecutions).some(ex => ex.id !== id && ex.status === 'pending'),
          }));
          logger.debug(`Execution ${status} (ID: ${id}):`, completedExecution);
          eventBus.emit('tool:execution-completed', { execution: completedExecution });
          if (status === 'error') {
            eventBus.emit('tool:execution-failed', {
              toolName: execution.toolName,
              error: error || 'Unknown execution error',
              callId: id,
            });
          }
        } else {
          logger.warn(`Attempted to complete non-existent execution (ID: ${id})`);
        }
      },

      getToolExecution: (id: string): ToolExecution | undefined => {
        return get().toolExecutions[id];
      },

      setToolsEnabled: async (names, enabled) => {
        try {
          await saveEnablement({ names, enabled });
          set({ enablementError: null });
        } catch (error) {
          logger.error('Failed to save tool preferences', error);
          set({ enablementError: 'Could not save tool settings. Check the selected tools and try again.' });
        }
      },

      isToolEnabled: name => get().enabledTools.has(name),

      loadToolEnablementState: async () => {
        const seq = ++loadSeq;
        set({ isLoadingEnablement: true });
        try {
          const hashes = Object.fromEntries(get().availableTools.map(tool => [tool.name, toolDefinitionHash(tool)]));
          await saveEnablement({ hashes });
          if (seq === loadSeq) set({ enablementError: null });
        } catch (error) {
          if (seq === loadSeq) {
            set({ enablementError: 'Could not load tool settings. Refresh the tool list to try again.' });
          }
          logger.error('[ToolStore] Failed to load tool enablement state:', error);
        } finally {
          if (seq === loadSeq) set({ isLoadingEnablement: false });
        }
      },
    }),
    { name: 'ToolStore', store: 'tool' },
  ),
);

if (typeof chrome !== 'undefined') {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes.mcp_tool_enablement) return;
    revision++;
    const names = changes.mcp_tool_enablement.newValue;
    useToolStore.setState({ enabledTools: new Set<string>(Array.isArray(names) ? names : []) });
  });
}
