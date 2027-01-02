import React, { useCallback, useEffect, useState } from 'react';
import { useConnectionStatus, useUserPreferences } from '@src/stores/appState';
import { ToggleWithoutLabel, Button } from '../ui';
import { cn } from '@src/lib/utils';
import { logMessage } from '@src/utils/helpers';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('Settings');
const sectionLabelClass = 'text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500';
const delayInputClass =
  'h-8 w-20 text-sm text-right rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2 focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500';

interface SessionRootsState {
  mountedRoots: string[];
  defaultMountedRoots: string[];
  effectiveRoots: string[];
}

const Settings: React.FC = () => {
  const { preferences, updatePreferences } = useUserPreferences();
  const { status: connectionStatus } = useConnectionStatus();
  const isConnected = connectionStatus === 'connected';

  const [rootsState, setRootsState] = useState<SessionRootsState>({
    mountedRoots: [],
    defaultMountedRoots: [],
    effectiveRoots: [],
  });
  const [rootInput, setRootInput] = useState('');
  const [rootsBusy, setRootsBusy] = useState(false);
  const [rootsError, setRootsError] = useState<string | null>(null);

  const applyRootsPayload = useCallback((payload: Partial<SessionRootsState>) => {
    setRootsState({
      mountedRoots: Array.isArray(payload.mountedRoots) ? payload.mountedRoots : [],
      defaultMountedRoots: Array.isArray(payload.defaultMountedRoots) ? payload.defaultMountedRoots : [],
      effectiveRoots: Array.isArray(payload.effectiveRoots) ? payload.effectiveRoots : [],
    });
  }, []);

  const loadRoots = useCallback(async () => {
    if (!isConnected) return;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'mcp:session-roots-get',
        payload: { scopeUrl: window.location.href },
      });
      if (res?.success && res.payload) {
        applyRootsPayload(res.payload);
        setRootsError(null);
      } else if (res?.error) {
        setRootsError(String(res.error));
      }
    } catch (err) {
      setRootsError(err instanceof Error ? err.message : String(err));
    }
  }, [isConnected, applyRootsPayload]);

  useEffect(() => {
    if (!isConnected) return;
    void loadRoots();
  }, [isConnected, loadRoots]);

  const handleAddRoot = async () => {
    const trimmed = rootInput.trim();
    if (!trimmed) {
      setRootsError('Enter a directory path to mount.');
      return;
    }
    setRootsBusy(true);
    setRootsError(null);
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'mcp:session-roots-add',
        payload: { scopeUrl: window.location.href, root: trimmed },
      });
      if (res?.success && res.payload) {
        applyRootsPayload(res.payload);
        setRootInput('');
      } else {
        setRootsError(String(res?.error || 'Failed to mount workspace root.'));
      }
    } catch (err) {
      setRootsError(err instanceof Error ? err.message : String(err));
    } finally {
      setRootsBusy(false);
    }
  };

  const handleRemoveRoot = async (root: string) => {
    setRootsBusy(true);
    setRootsError(null);
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'mcp:session-roots-remove',
        payload: { scopeUrl: window.location.href, root },
      });
      if (res?.success && res.payload) {
        applyRootsPayload(res.payload);
      } else {
        setRootsError(String(res?.error || 'Failed to remove workspace root.'));
      }
    } catch (err) {
      setRootsError(err instanceof Error ? err.message : String(err));
    } finally {
      setRootsBusy(false);
    }
  };

  const isPushMode = preferences.isPushMode ?? false;

  const handlePushModeToggle = (checked: boolean) => {
    updatePreferences({ isPushMode: checked });
    logMessage(`[Settings] Push mode ${checked ? 'enabled' : 'disabled'}`);
  };

  // Handle delay input changes
  const handleDelayChange = (type: 'autoInsert' | 'autoSubmit' | 'autoExecute', value: string) => {
    const delay = Math.max(0, parseInt(value) || 0); // Ensure non-negative integer
    logger.debug(`${type} delay changed to: ${delay}`);

    // Update user preferences store with the new delay; AutomationService subscribes to preference changes directly.
    updatePreferences({ [`${type}Delay`]: delay });
  };

  const showingDefaults = rootsState.mountedRoots.length === 0 && rootsState.defaultMountedRoots.length > 0;

  return (
    <div className="py-3 space-y-5">
      {/* Mounted Roots (Sandbox) */}
      <section aria-labelledby="mounted-roots-heading" className="space-y-2">
        <div id="mounted-roots-heading" className={sectionLabelClass}>
          Mounted Roots (Sandbox)
        </div>
        {!isConnected ? (
          <p className="rounded-md border border-[var(--ma-border)] bg-[var(--ma-bg-subtle)] px-2.5 py-2 text-xs text-[var(--ma-muted-foreground)]">
            Connect to Dreamwalk daemon to manage roots
          </p>
        ) : (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <input
                type="text"
                aria-label="Workspace root path"
                placeholder="/path/to/project"
                value={rootInput}
                disabled={rootsBusy}
                onChange={e => {
                  setRootInput(e.target.value);
                  if (rootsError) setRootsError(null);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleAddRoot();
                  }
                }}
                className="h-8 min-w-0 flex-1 rounded-md border border-[var(--ma-control-border)] bg-[var(--ma-bg)] px-2 text-xs font-mono text-[var(--ma-foreground)] placeholder:text-[var(--ma-muted-foreground)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ma-ring)]"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rootsBusy}
                onClick={() => void handleAddRoot()}
                className="h-8 shrink-0 px-2.5 text-xs border-[var(--ma-control-border)] text-[var(--ma-foreground)] hover:bg-[var(--ma-surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--ma-ring)]">
                Mount
              </Button>
            </div>

            {rootsError && (
              <p
                role="alert"
                className="rounded-md border border-[var(--ma-error-border)] bg-[var(--ma-error-subtle)] px-2.5 py-1.5 text-xs text-[var(--ma-error-foreground)] break-words">
                {rootsError}
              </p>
            )}

            {rootsState.mountedRoots.length > 0 ? (
              <ul aria-label="Mounted workspace roots" className="space-y-1">
                {rootsState.mountedRoots.map(root => (
                  <li
                    key={root}
                    className="flex items-center gap-2 rounded-md border border-[var(--ma-border)] bg-[var(--ma-bg-subtle)] px-2 py-1.5 min-w-0">
                    <span
                      title={root}
                      className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--ma-foreground)]">
                      {root}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove root ${root}`}
                      disabled={rootsBusy}
                      onClick={() => void handleRemoveRoot(root)}
                      className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--ma-muted-foreground)] hover:bg-[var(--ma-surface-hover)] hover:text-[var(--ma-error-foreground)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ma-ring)]">
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            ) : showingDefaults ? (
              <ul aria-label="Default workspace roots" className="space-y-1">
                {rootsState.defaultMountedRoots.map(root => (
                  <li
                    key={root}
                    className="flex items-center gap-2 rounded-md border border-[var(--ma-border)] bg-[var(--ma-bg-subtle)] px-2 py-1.5 min-w-0">
                    <span
                      title={root}
                      className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--ma-foreground)]">
                      {root}
                    </span>
                    <span className="shrink-0 rounded-full border border-[var(--ma-border-strong)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ma-muted-foreground)]">
                      default
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-[var(--ma-muted-foreground)]">
                No workspace roots mounted. Shell commands start in <code>/tmp</code> until a folder is mounted.
              </p>
            )}
          </div>
        )}
      </section>

      {/* Layout */}
      <div className="space-y-2">
        <div className={sectionLabelClass}>Layout</div>
        <div className="flex items-center justify-between py-1">
          <span className="text-sm text-slate-700 dark:text-slate-300">Push Content Mode</span>
          <ToggleWithoutLabel label="Push Content Mode" checked={isPushMode} onChange={handlePushModeToggle} />
        </div>
      </div>

      <div className="space-y-2">
        <label htmlFor="result-delivery" className="block text-sm font-medium text-[var(--ma-foreground)]">
          Result delivery
        </label>
        <select
          id="result-delivery"
          aria-describedby="result-delivery-help"
          style={{ outlineOffset: -2 }}
          className="h-8 w-full rounded-md border border-[var(--ma-control-border)] bg-[var(--ma-bg)] px-2 text-sm text-[var(--ma-foreground)]"
          value={preferences.resultDelivery}
          onChange={e => updatePreferences({ resultDelivery: e.target.value as typeof preferences.resultDelivery })}>
          <option value="attachment">Attachment</option>
          <option value="adaptive">Adaptive</option>
          <option value="inline">Inline</option>
        </select>
        <p id="result-delivery-help" className="text-xs text-[var(--ma-muted-foreground)]">
          With Auto Attach on, Adaptive inserts up to 4 KiB of text inline and attaches larger results. Inline prefers
          text for all sizes.
        </p>
      </div>

      {/* Automation delays */}
      <div className="space-y-2">
        <div className={sectionLabelClass}>Automation delays</div>

        <div className="flex items-center justify-between py-1">
          <div>
            <label htmlFor="auto-insert-delay" className="block text-sm text-slate-700 dark:text-slate-300">
              Auto attach
            </label>
            <p className="text-xs text-slate-500 dark:text-slate-400">Delay before adding each tool result</p>
          </div>
          <input
            id="auto-insert-delay"
            type="number"
            min="0"
            value={preferences.autoInsertDelay || 0}
            onChange={e => handleDelayChange('autoInsert', e.target.value)}
            className={delayInputClass}
          />
        </div>

        <div className="flex items-center justify-between py-1">
          <div>
            <label htmlFor="auto-submit-delay" className="block text-sm text-slate-700 dark:text-slate-300">
              Auto submit
            </label>
            <p className="text-xs text-slate-500 dark:text-slate-400">Delay before submitting form</p>
          </div>
          <input
            id="auto-submit-delay"
            type="number"
            min="0"
            value={preferences.autoSubmitDelay || 0}
            onChange={e => handleDelayChange('autoSubmit', e.target.value)}
            className={delayInputClass}
          />
        </div>

        <div className="flex items-center justify-between py-1">
          <div>
            <label htmlFor="auto-execute-delay" className="block text-sm text-slate-700 dark:text-slate-300">
              Auto execute
            </label>
            <p className="text-xs text-slate-500 dark:text-slate-400">Delay before executing functions</p>
          </div>
          <input
            id="auto-execute-delay"
            type="number"
            min="0"
            value={preferences.autoExecuteDelay || 0}
            onChange={e => handleDelayChange('autoExecute', e.target.value)}
            className={delayInputClass}
          />
        </div>
      </div>

      {/* Developer (dev builds only) */}
      {process.env.NODE_ENV === 'development' && (
        <div className="space-y-2">
          <div className={sectionLabelClass}>Developer</div>
          <Button
            variant="outline"
            size="sm"
            className={cn(
              'w-full border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800',
            )}
            onClick={() => {
              const shadowHost = (window as any).activeSidebarManager?.getShadowHost();
              if (shadowHost && shadowHost.shadowRoot) {
                logMessage('Shadow DOM debug requested');
                // Debug functionality removed - use browser dev tools instead
              } else {
                logMessage('Cannot debug: Shadow DOM not found');
              }
            }}>
            Debug Styles
          </Button>
        </div>
      )}
    </div>
  );
};

export default Settings;
