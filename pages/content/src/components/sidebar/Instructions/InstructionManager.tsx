import type React from 'react';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { generateInstructionsCompact, generateInstructionsJson } from './instructionGeneratorCompact';
import { promptPlugins } from './promptPlugins';
import { useUserPreferences, useToolEnablement, useAppState } from '../../../stores/appState';
import { cn } from '@src/lib/utils';
import { logMessage } from '@src/utils/helpers';
import { instructionsState, ensureInstructionsSync } from './instructionsService';
import {
  clearSelfReflections,
  getSelfReflections,
  hydrateSelfReflections,
  subscribeSelfReflections,
} from '../../../services/self-reflection-store';
import { MAX_SELF_REFLECTIONS } from '../../../../../../packages/core-parser/src/self-reflection';
import { GlassButton } from '@/components/liquid-glass/glass-button';

export { instructionsState };

interface InstructionManagerProps {
  adapter: any;
  tools: Array<{ name: string; schema: string; description: string }>;
}

const ActionButton: React.FC<{
  onClick: () => void;
  disabled?: boolean;
  color: 'blue' | 'green' | 'red';
  label: string;
}> = ({ onClick, disabled, color, label }) => (
  <GlassButton
    material="tinted"
    size="sm"
    onClick={onClick}
    disabled={disabled}
    className={cn(
      'min-w-[64px]',
      color === 'green'
        ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
        : 'border border-neutral-300 bg-white text-neutral-900 dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100',
    )}>
    {label}
  </GlassButton>
);

const CARD_CLS =
  'rounded-lg bg-white dark:bg-slate-900 shadow-sm border border-slate-200 dark:border-slate-800 sidebar-card';
const HDR_CLS = 'px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center';
const BODY_CLS = 'p-3 bg-white dark:bg-slate-900';
const LBL_CLS = 'text-sm font-medium text-slate-700 dark:text-slate-300';
const ACT_CLS = 'flex items-center gap-2 overflow-visible';
const PRE_CLS =
  'text-[11px] font-mono bg-slate-50 dark:bg-slate-800 p-3 rounded-md overflow-x-auto text-slate-700 dark:text-slate-300 whitespace-pre-wrap';
const INPUT_CLS =
  'w-full p-2 text-sm border border-slate-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-200';
const SCROLL_CLS =
  'overflow-y-auto scrollbar-thin scrollbar-thumb-slate-300 dark:scrollbar-thumb-slate-600 scrollbar-track-transparent';

const InstructionManager: React.FC<InstructionManagerProps> = ({ tools }) => {
  const { preferences, updatePreferences } = useUserPreferences();
  const { enabledTools: enabledToolsSet, isToolEnabled } = useToolEnablement();
  const hostOs = useAppState(state => state.serverInfo?.hostOs);
  const rtkAvailable = useAppState(state => Boolean(state.serverInfo?.rtkAvailable));

  const [instructions, setInstructions] = useState('');
  const [draft, setDraft] = useState<string | null>(null);
  const [customInstructions, setCustomInstructions] = useState(preferences.customInstructions || '');
  const [customInstructionsEnabled, setCustomInstructionsEnabled] = useState(
    preferences.customInstructionsEnabled || false,
  );
  const [isEditingCustom, setIsEditingCustom] = useState(false);
  const [selfReflections, setSelfReflections] = useState<string[]>(() => getSelfReflections());
  const isEditingCustomRef = useRef(false);
  isEditingCustomRef.current = isEditingCustom;

  const toolsSignature = useMemo(
    () =>
      tools
        .map(t => `${t.name}:${t.description || ''}`)
        .sort()
        .join('|'),
    [tools],
  );
  const enabledTools = useMemo(() => tools.filter(t => isToolEnabled(t.name)), [tools, isToolEnabled, enabledToolsSet]);
  const enabledToolsSignature = useMemo(
    () =>
      enabledTools
        .map(t => t.name)
        .sort()
        .join('|'),
    [enabledTools],
  );
  const customInstructionsKey = `${customInstructionsEnabled}:${customInstructions}`;

  useEffect(() => {
    if (!isEditingCustomRef.current) setCustomInstructions(preferences.customInstructions || '');
    setCustomInstructionsEnabled(preferences.customInstructionsEnabled || false);
  }, [preferences]);

  const currentInstructions = useMemo(() => {
    const fn = preferences.promptMode === 'full' ? generateInstructionsJson : generateInstructionsCompact;
    return fn(
      enabledTools,
      customInstructions,
      customInstructionsEnabled,
      hostOs,
      undefined,
      rtkAvailable,
      selfReflections,
      preferences.disabledPromptPlugins,
    );
  }, [
    enabledTools,
    customInstructions,
    customInstructionsEnabled,
    preferences.promptMode,
    preferences.disabledPromptPlugins,
    hostOs,
    rtkAvailable,
    selfReflections,
  ]);

  useEffect(() => {
    ensureInstructionsSync();
    void hydrateSelfReflections();
    setSelfReflections(getSelfReflections());
    return subscribeSelfReflections(() => {
      setSelfReflections(getSelfReflections());
    });
  }, []);

  useEffect(() => {
    logMessage(
      `[InstructionManager] Regenerating instructions based on ${enabledTools.length}/${tools.length} enabled tools`,
    );
    setInstructions(currentInstructions);
    instructionsState.setInstructions(currentInstructions);
  }, [
    toolsSignature,
    enabledToolsSignature,
    customInstructionsKey,
    currentInstructions,
    enabledTools.length,
    tools.length,
  ]);

  useEffect(() => instructionsState.subscribe(setInstructions), []);

  const handleSave = useCallback(() => {
    if (draft === null) return;
    setInstructions(draft);
    instructionsState.setInstructions(draft);
    setDraft(null);
  }, [draft]);

  const handleCustomInstructionsToggle = useCallback(
    (enabled: boolean) => {
      setCustomInstructionsEnabled(enabled);
      try {
        updatePreferences({ customInstructionsEnabled: enabled });
      } catch (error) {
        logMessage(`Error saving custom instructions toggle: ${error}`);
      }
    },
    [updatePreferences],
  );

  const handleCustomInstructionsSave = useCallback(() => {
    try {
      updatePreferences({ customInstructions });
    } catch (error) {
      logMessage(`Error saving custom instructions: ${error}`);
    } finally {
      isEditingCustomRef.current = false;
      setIsEditingCustom(false);
    }
  }, [customInstructions, updatePreferences]);

  const handleCustomInstructionsCancel = useCallback(() => {
    setCustomInstructions(preferences.customInstructions || '');
    isEditingCustomRef.current = false;
    setIsEditingCustom(false);
  }, [preferences]);

  const handleClearReflections = useCallback(() => {
    clearSelfReflections();
  }, []);

  const disabledPlugins = preferences.disabledPromptPlugins || [];
  const handlePluginToggle = useCallback(
    (pluginId: string, enabled: boolean) => {
      const next = enabled
        ? disabledPlugins.filter(id => id !== pluginId)
        : disabledPlugins.includes(pluginId)
          ? disabledPlugins
          : [...disabledPlugins, pluginId];
      try {
        updatePreferences({ disabledPromptPlugins: next });
      } catch (error) {
        logMessage(`Error saving prompt plugin toggle: ${error}`);
      }
    },
    [disabledPlugins, updatePreferences],
  );

  return (
    <div className="space-y-3 pt-1">
      <div className={CARD_CLS}>
        <div className={HDR_CLS}>
          <div className="flex items-center gap-2">
            <span className={LBL_CLS}>Custom Instructions</span>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={customInstructionsEnabled}
                onChange={e => handleCustomInstructionsToggle(e.target.checked)}
                className="h-4 w-4 rounded accent-indigo-600"
              />
              <span className="text-xs text-slate-500 dark:text-slate-400">Enable</span>
            </label>
          </div>
          <div className={ACT_CLS}>
            {isEditingCustom ? (
              <>
                <ActionButton onClick={handleCustomInstructionsSave} color="green" label="Save" />
                <ActionButton onClick={handleCustomInstructionsCancel} color="red" label="Cancel" />
              </>
            ) : (
              <ActionButton
                onClick={() => setIsEditingCustom(true)}
                color="blue"
                label="Edit"
                disabled={!customInstructionsEnabled}
              />
            )}
          </div>
        </div>
        <div className={BODY_CLS}>
          {isEditingCustom ? (
            <textarea
              value={customInstructions}
              onChange={e => setCustomInstructions(e.target.value)}
              placeholder="Enter your custom instructions here..."
              className={cn(INPUT_CLS, 'h-32')}
            />
          ) : (
            <div className={cn('max-h-32', SCROLL_CLS)}>
              {customInstructionsEnabled && customInstructions ? (
                <pre className={PRE_CLS}>{customInstructions}</pre>
              ) : (
                <div className="text-xs text-slate-500 dark:text-slate-400 italic p-3">
                  {customInstructionsEnabled ? 'No custom instructions set' : 'Custom instructions disabled'}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className={CARD_CLS}>
        <div className={HDR_CLS}>
          <span className={LBL_CLS}>Prompt Sections</span>
        </div>
        <div className={cn(BODY_CLS, 'space-y-1.5')}>
          {promptPlugins.map(plugin => {
            const enabled = !disabledPlugins.includes(plugin.id);
            return (
              <label
                key={plugin.id}
                className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={e => handlePluginToggle(plugin.id, e.target.checked)}
                  className="h-4 w-4 rounded accent-indigo-600"
                />
                <span>{plugin.title}</span>
              </label>
            );
          })}
        </div>
      </div>

      <div className={CARD_CLS}>
        <div className={HDR_CLS}>
          <span className={LBL_CLS}>Instructions</span>
          <div className={ACT_CLS}>
            {draft !== null ? (
              <>
                <ActionButton onClick={handleSave} color="green" label="Save" />
                <ActionButton onClick={() => setDraft(null)} color="red" label="Cancel" />
              </>
            ) : (
              <ActionButton onClick={() => setDraft(instructions)} color="blue" label="Edit" />
            )}
          </div>
        </div>
        <div className={BODY_CLS}>
          {draft !== null ? (
            <textarea
              value={draft}
              onChange={e => setDraft(e.target.value)}
              className={cn(INPUT_CLS, 'h-64 font-mono')}
            />
          ) : (
            <div className={cn('max-h-64', SCROLL_CLS)}>
              <pre className={PRE_CLS}>{instructions}</pre>
            </div>
          )}
        </div>
      </div>

      <div className={CARD_CLS}>
        <div className={HDR_CLS}>
          <span className={LBL_CLS}>{`Self-Reflections (${selfReflections.length}/${MAX_SELF_REFLECTIONS})`}</span>
          <div className={ACT_CLS}>
            <ActionButton
              onClick={handleClearReflections}
              color="red"
              label="Clear"
              disabled={selfReflections.length === 0}
            />
          </div>
        </div>
        <div className={BODY_CLS}>
          {selfReflections.length > 0 ? (
            <ul
              className="space-y-1 text-xs font-mono text-slate-700 dark:text-slate-300"
              aria-label="Learned self-reflections">
              {selfReflections.map((rule, idx) => (
                <li key={`${idx}-${rule}`} className="break-words">
                  {`- [SELF-REFLECTION]: ${rule}`}
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-xs text-slate-500 dark:text-slate-400 italic p-3">
              No self-reflections recorded for this conversation
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default InstructionManager;
