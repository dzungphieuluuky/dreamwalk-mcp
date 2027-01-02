import type React from 'react';
import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  useCurrentAdapter,
  useUserPreferences,
  useMCPState,
  useConnectionStatus,
  useAppState,
} from '../../stores/appState';
import { runtimeBridge } from '../../core/runtime-bridge';
import { openTraceViewer } from '../../render_prescript/src/renderer/cardTransparency';
import { StudioContext, type StudioWork } from './StudioContext';
import PopoverPortal from './PopoverPortal';
import TabPickerPanel from './TabPickerPanel';
import {
  ToggleItem,
  CommandGuardrail,
  PopoverStatusBar,
  DisconnectedQuickConnect,
  POPOVER_THEME,
  ICON_PATHS,
  Icon,
  useThemeDetector,
  useInjectStyles,
} from './PopoverControls';
import { GlassActionButton } from '@/components/liquid-glass/glass-action-button';
import { GlassButton } from '@/components/liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem } from '@/components/liquid-glass/glass-button-group';
import {
  instructionsState,
  ensureInstructionsSync,
  getCurrentInstructions,
  resolveInstructionsForAction,
} from '../sidebar/Instructions/instructionsService';
import { AutomationService } from '../../services/automation.service';
import { createLogger } from '@extension/shared/lib/logger';
import { telemetry } from '../../utils/telemetry';

const logger = createLogger('mcpPopover');

export interface MCPToggleState {
  mcpEnabled: boolean;
  autoInsert: boolean;
  autoSubmit: boolean;
  autoExecute: boolean;
}

export interface MCPPopoverProps {
  toggleStateManager: {
    getState(): MCPToggleState;
    setMCPEnabled(enabled: boolean): void;
    setAutoInsert(enabled: boolean): void;
    setAutoSubmit(enabled: boolean): void;
    setAutoExecute(enabled: boolean): void;
    updateUI(): void;
  };
  adapterButtonConfig?: {
    className?: string;
    contentClassName?: string;
    textClassName?: string;
    iconClassName?: string;
    activeClassName?: string;
  };
  adapterName?: string;
}

const clearTimer = (ref: React.MutableRefObject<NodeJS.Timeout | null>) => {
  if (ref.current) {
    clearTimeout(ref.current);
    ref.current = null;
  }
};

export const MCPPopover: React.FC<MCPPopoverProps> = ({ toggleStateManager, adapterButtonConfig, adapterName }) => {
  const isDarkMode = useThemeDetector();
  useInjectStyles(isDarkMode);

  const { plugin: activePlugin, insertText, attachFile, isReady: isAdapterActive } = useCurrentAdapter();
  const adapterHealth = useAppState(s => s.adapterHealth);
  const recheckAdapterHealth = useAppState(s => s.recheckAdapterHealth);
  const { preferences, updatePreferences } = useUserPreferences();
  const { mcpEnabled: mcpEnabledFromStore, setMCPEnabled } = useMCPState();
  const { isConnected, isConnecting, isReconnecting, serverConfig } = useConnectionStatus();
  const toolCount = useAppState(s => s.availableTools.length);
  const enabledToolCount = useAppState(s => s.enabledTools.size);
  const isSidebarVisible = useAppState(s => s.sidebar.isVisible);

  const [isManualReconnecting, setIsManualReconnecting] = useState(false);
  const [state, setState] = useState<MCPToggleState>(() => ({
    ...toggleStateManager.getState(),
    mcpEnabled: mcpEnabledFromStore,
  }));
  const [instructions, setInstructions] = useState(() => getCurrentInstructions());
  const [copyStatus, setCopyStatus] = useState<'Copy' | 'Copied!' | 'Error'>('Copy');
  const [insertStatus, setInsertStatus] = useState<'Insert' | 'Inserted!' | 'No Adapter' | 'No Content' | 'Failed'>(
    'Insert',
  );
  const [attachStatus, setAttachStatus] = useState<'Attach' | 'Attached!' | 'No File' | 'Not Supported' | 'Error'>(
    'Attach',
  );
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const [showInstructionsPreview, setShowInstructionsPreview] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [work, setWork] = useState<StudioWork>();
  const [isHoverOverlayVisible, setIsHoverOverlayVisible] = useState(false);
  const [hoverOverlayPosition, setHoverOverlayPosition] = useState({ x: 0, y: 0 });
  const [isTabPanelOpen, setIsTabPanelOpen] = useState(false);
  const [tabPanelAnchor, setTabPanelAnchor] = useState<DOMRect | null>(null);

  const prevPopoverOpenRef = useRef(false);
  const contextButton = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const stopCleanupRef = useRef<HTMLButtonElement>(null);
  const hoverTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const hoverOverlayRef = useRef<HTMLDivElement>(null);
  const tabPanelTriggerRef = useRef<HTMLElement | null>(null);
  const tabOpenTimerRef = useRef<NodeJS.Timeout | null>(null);
  const tabCloseTimerRef = useRef<NodeJS.Timeout | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const studio =
    adapterName === 'AIStudioAdapter' &&
    location.hostname === 'aistudio.google.com' &&
    isAdapterActive &&
    activePlugin?.name === adapterName;
  const statusTone = isConnected
    ? 'connected'
    : isConnecting || isReconnecting || isManualReconnecting
      ? 'reconnecting'
      : 'disconnected';
  const statusLabel =
    statusTone === 'connected'
      ? `Connected · ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`
      : statusTone === 'reconnecting'
        ? 'Reconnecting…'
        : 'Disconnected';

  const handleReconnect = async () => {
    setIsManualReconnecting(true);
    try {
      await runtimeBridge.forceReconnect();
    } catch (err) {
      logger.warn('Reconnect failed:', err);
    } finally {
      setIsManualReconnecting(false);
    }
  };

  useEffect(() => {
    recheckAdapterHealth();
  }, [recheckAdapterHealth]);
  useEffect(() => {
    if (isPopoverOpen && !prevPopoverOpenRef.current) recheckAdapterHealth();
    prevPopoverOpenRef.current = isPopoverOpen;
  }, [isPopoverOpen, recheckAdapterHealth]);
  useEffect(() => {
    if (import.meta.env.MODE === 'studio-fixture' && work && !work.cancel.signal.aborted) setIsPopoverOpen(false);
    if (import.meta.env.MODE === 'studio-fixture' && work) stopCleanupRef.current?.focus();
  }, [work?.cancel]);
  useEffect(() => {
    if (!isPopoverOpen || !studio) setContextOpen(false);
    if (!studio || !mcpEnabledFromStore) work?.cancel.abort();
  }, [studio, isPopoverOpen, work, mcpEnabledFromStore]);
  useEffect(() => () => work?.cancel.abort(), [work?.cancel]);
  useEffect(() => {
    setState(prev => ({ ...prev, mcpEnabled: mcpEnabledFromStore }));
  }, [mcpEnabledFromStore]);
  useEffect(() => {
    ensureInstructionsSync();
    setInstructions(getCurrentInstructions());
    return instructionsState.subscribe(setInstructions);
  }, []);
  useEffect(() => {
    const autoInsert = preferences.autoInsert || false;
    const autoSubmit = preferences.autoSubmit || false;
    const autoExecute = preferences.autoExecute || false;
    setState({
      ...toggleStateManager.getState(),
      mcpEnabled: mcpEnabledFromStore,
      autoInsert,
      autoSubmit,
      autoExecute,
    });
    toggleStateManager.setAutoInsert(autoInsert);
    toggleStateManager.setAutoSubmit(autoSubmit);
    toggleStateManager.setAutoExecute(autoExecute);
  }, [
    toggleStateManager,
    mcpEnabledFromStore,
    preferences.autoInsert,
    preferences.autoSubmit,
    preferences.autoExecute,
  ]);

  const updateAutomationPref = (key: 'autoInsert' | 'autoSubmit' | 'autoExecute', checked: boolean) => {
    updatePreferences({ [key]: checked });
    if (key === 'autoInsert') toggleStateManager.setAutoInsert(checked);
    else if (key === 'autoSubmit') toggleStateManager.setAutoSubmit(checked);
    else toggleStateManager.setAutoExecute(checked);
    setState({ ...toggleStateManager.getState(), mcpEnabled: mcpEnabledFromStore });
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  const handleMCP = (checked: boolean) => {
    setMCPEnabled(checked, 'mcp-popover-user-toggle');
    toggleStateManager.setMCPEnabled(checked);
  };

  const flash = <T,>(setter: (v: T) => void, val: T, reset: T) => {
    setter(val);
    setTimeout(() => setter(reset), 1200);
  };

  const handleCopy = async () => {
    try {
      const text = await resolveInstructionsForAction();
      if (!text.trim()) flash(setCopyStatus, 'Error', 'Copy');
      else {
        await navigator.clipboard.writeText(text);
        flash(setCopyStatus, 'Copied!', 'Copy');
      }
    } catch {
      flash(setCopyStatus, 'Error', 'Copy');
    }
  };

  const handleInsert = async () => {
    const text = await resolveInstructionsForAction();
    if (!text.trim()) return flash(setInsertStatus, 'No Content', 'Insert');
    if (!isAdapterActive || !activePlugin || !insertText) await new Promise(r => setTimeout(r, 100));
    if (isAdapterActive && activePlugin && insertText) {
      try {
        const ok = await insertText(text, { source: 'instructions' });
        if (ok) {
          telemetry('instructions');
          flash(setInsertStatus, 'Inserted!', 'Insert');
        } else flash(setInsertStatus, 'Failed', 'Insert');
      } catch (err) {
        logger.error('Error inserting text:', err);
        flash(setInsertStatus, 'Failed', 'Insert');
      }
    } else flash(setInsertStatus, 'No Adapter', 'Insert');
  };

  const handleInsertAction = async () => {
    const text = await resolveInstructionsForAction();
    if (!text.trim()) throw new Error('No instructions content to insert');
    if (!isAdapterActive || !activePlugin || !insertText) await new Promise(r => setTimeout(r, 100));
    if (!isAdapterActive || !activePlugin || !insertText) throw new Error('No active chat adapter available');
    if (!(await insertText(text, { source: 'instructions' }))) throw new Error('Insert failed');
    telemetry('instructions');
  };

  const handleAttach = async () => {
    const text = await resolveInstructionsForAction();
    if (!text.trim()) return flash(setAttachStatus, 'No File', 'Attach');
    if (!isAdapterActive || !activePlugin || !attachFile) await new Promise(r => setTimeout(r, 100));
    if (isAdapterActive && activePlugin && attachFile) {
      if (!activePlugin.capabilities.includes('file-attachment')) {
        setAttachStatus('Not Supported');
        return;
      }
      const file = new File([text], 'dreamwalk_mcp_instructions.txt', { type: 'text/plain' });
      try {
        flash(setAttachStatus, (await attachFile(file)) ? 'Attached!' : 'Error', 'Attach');
      } catch (err) {
        logger.error('Error attaching file:', err);
        flash(setAttachStatus, 'Error', 'Attach');
      }
    } else flash(setAttachStatus, 'No File', 'Attach');
  };

  const showSidebarViaManager = async (targetVisible: boolean, source: string) => {
    try {
      const mgr = (window as any).activeSidebarManager;
      if (mgr) await (targetVisible ? mgr.show() : mgr.hide());
      else useAppState.getState().setSidebarVisibility(targetVisible, source);
    } catch (error) {
      logger.error('[MCPPopover] Error toggling sidebar:', error);
    }
  };

  const updateHoverOverlayPosition = useCallback(() => {
    if (!buttonRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const w = hoverOverlayRef.current?.offsetWidth || 160;
    const h = Math.min(hoverOverlayRef.current?.offsetHeight || 236, Math.max(0, window.innerHeight - 20));
    let x = Math.max(10, Math.min(window.innerWidth - w - 10, rect.right - w + 10));
    const spaceAbove = rect.top - 20;
    const spaceBelow = window.innerHeight - 20 - rect.bottom;
    let y: number;
    if (spaceAbove >= h) y = rect.top - h - 10;
    else if (spaceBelow >= h) y = rect.bottom + 10;
    else {
      y = spaceAbove >= spaceBelow ? 10 : window.innerHeight - h - 10;
      if (window.innerWidth - 18 - rect.right >= w) x = rect.right + 8;
      else if (rect.left - 18 >= w) x = rect.left - w - 8;
    }
    y = Math.max(10, Math.min(Math.max(10, window.innerHeight - h - 10), y));
    setHoverOverlayPosition(prev => (prev.x === x && prev.y === y ? prev : { x, y }));
  }, []);

  const cancelTabTimers = useCallback(() => {
    clearTimer(tabOpenTimerRef);
    clearTimer(tabCloseTimerRef);
  }, []);
  const openTabPanel = useCallback(
    (el: HTMLElement) => {
      cancelTabTimers();
      tabPanelTriggerRef.current = el;
      setTabPanelAnchor(el.getBoundingClientRect());
      setIsTabPanelOpen(true);
    },
    [cancelTabTimers],
  );
  const closeTabPanel = useCallback(() => {
    cancelTabTimers();
    setIsTabPanelOpen(false);
  }, [cancelTabTimers]);
  const getTabPanelAnchorRect = useCallback(
    () =>
      tabPanelTriggerRef.current?.isConnected
        ? tabPanelTriggerRef.current.getBoundingClientRect()
        : (tabPanelAnchor as DOMRect),
    [tabPanelAnchor],
  );
  const handleTabTriggerEnter = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      clearTimer(tabCloseTimerRef);
      const el = e.currentTarget;
      if (!isTabPanelOpen) {
        cancelTabTimers();
        tabOpenTimerRef.current = setTimeout(() => openTabPanel(el), 150);
      }
    },
    [isTabPanelOpen, cancelTabTimers, openTabPanel],
  );
  const handleTabTriggerLeave = useCallback(() => {
    clearTimer(tabOpenTimerRef);
    if (isTabPanelOpen) {
      cancelTabTimers();
      tabCloseTimerRef.current = setTimeout(() => setIsTabPanelOpen(false), 300);
    }
  }, [isTabPanelOpen, cancelTabTimers]);
  const handleTabTriggerClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      clearTimer(tabOpenTimerRef);
      if (isTabPanelOpen) closeTabPanel();
      else openTabPanel(e.currentTarget);
    },
    [isTabPanelOpen, closeTabPanel, openTabPanel],
  );
  const scheduleTabPanelClose = useCallback(() => {
    cancelTabTimers();
    tabCloseTimerRef.current = setTimeout(() => setIsTabPanelOpen(false), 300);
  }, [cancelTabTimers]);
  const handleTabPanelPointerEnter = useCallback(() => {
    clearTimer(tabCloseTimerRef);
    clearTimer(hoverTimeoutRef);
  }, []);

  const closePopover = () => {
    setIsPopoverOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  const openedByKeyboardRef = useRef(false);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        buttonRef.current?.contains(target) ||
        popoverRef.current?.contains(target) ||
        document.getElementById('mcp-popover-portal')?.contains(target) ||
        document.getElementById('mcp-tab-flyout')?.contains(target)
      )
        return;
      setIsPopoverOpen(false);
    };
    let listenerTimer: ReturnType<typeof setTimeout> | undefined;
    if (isPopoverOpen) {
      clearTimer(hoverTimeoutRef);
      setIsHoverOverlayVisible(false);
      // Firefox does not always apply :focus-visible when a button is activated via Enter/Space after programmatic focus.
      const shouldFocusClose = buttonRef.current?.matches(':focus-visible') || openedByKeyboardRef.current;
      openedByKeyboardRef.current = false;
      if (shouldFocusClose)
        popoverRef.current?.querySelector<HTMLButtonElement>('.mcp-close-button')?.focus({ preventScroll: true });
      listenerTimer = setTimeout(() => document.addEventListener('mousedown', onOutside), 10);
    } else {
      openedByKeyboardRef.current = false;
    }
    return () => {
      clearTimeout(listenerTimer);
      document.removeEventListener('mousedown', onOutside);
    };
  }, [isPopoverOpen]);

  useLayoutEffect(() => {
    if (!isHoverOverlayVisible) return undefined;
    updateHoverOverlayPosition();
    window.addEventListener('scroll', updateHoverOverlayPosition, true);
    window.addEventListener('resize', updateHoverOverlayPosition);
    return () => {
      window.removeEventListener('scroll', updateHoverOverlayPosition, true);
      window.removeEventListener('resize', updateHoverOverlayPosition);
    };
  }, [isHoverOverlayVisible, updateHoverOverlayPosition]);

  useEffect(
    () => () => {
      clearTimer(hoverTimeoutRef);
      cancelTabTimers();
    },
    [cancelTabTimers],
  );

  const handlePopoverKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape' && isPopoverOpen && !isTabPanelOpen) {
      event.stopPropagation();
      closePopover();
      return;
    }
    if (event.key !== 'Tab' || !isPopoverOpen || isTabPanelOpen || !popoverRef.current) return;
    const focusables = Array.from(
      popoverRef.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(el => el.offsetParent !== null || el.getClientRects().length > 0);
    if (focusables.length === 0) return;
    const [first, last] = [focusables[0], focusables[focusables.length - 1]];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const buttonClassName = adapterButtonConfig?.className
    ? `${adapterButtonConfig.className}${state.mcpEnabled && adapterButtonConfig.activeClassName ? ` ${adapterButtonConfig.activeClassName}` : ''}`
    : `mcp-main-button${state.mcpEnabled ? '' : ' inactive'}`;
  const iconUrl = chrome.runtime.getURL('icon-34.png');
  const pillTone = state.mcpEnabled ? statusTone : 'inactive';
  const pillStatusDot = (
    <span
      className={`mcp-pill-status-dot mcp-pill-status-dot--${pillTone}`}
      data-status-tone={pillTone}
      aria-hidden="true"
    />
  );
  const buttonContent = adapterButtonConfig?.contentClassName ? (
    <span className={adapterButtonConfig.contentClassName}>
      <img
        src={iconUrl}
        alt="MCP Logo"
        className={adapterButtonConfig.iconClassName || ''}
        style={{ width: '20px', height: '20px', borderRadius: '50%' }}
      />
      <span className={adapterButtonConfig.textClassName || ''}>MCP</span>
      {pillStatusDot}
    </span>
  ) : (
    <>
      <img
        src={iconUrl}
        alt="MCP Logo"
        style={{ width: '20px', height: '20px', marginRight: '1px', verticalAlign: 'middle', borderRadius: '50%' }}
      />
      MCP{pillStatusDot}
    </>
  );
  const estimatedTokens = instructions ? Math.max(1, Math.round(instructions.length / 4)) : 0;

  return (
    <div className="mcp-popover-container" id="mcp-popover-container" ref={containerRef}>
      <div
        style={{ position: 'relative', display: 'inline-block' }}
        onMouseEnter={() => {
          clearTimer(hoverTimeoutRef);
          hoverTimeoutRef.current = setTimeout(() => setIsHoverOverlayVisible(true), 220);
        }}
        onMouseLeave={() => {
          clearTimer(hoverTimeoutRef);
          hoverTimeoutRef.current = setTimeout(() => setIsHoverOverlayVisible(false), 200);
        }}>
        <button
          className={buttonClassName}
          aria-label={`MCP Settings - ${state.mcpEnabled ? 'Active' : 'Inactive'}`}
          title={`MCP · ${statusLabel} · ${isSidebarVisible ? 'Sidebar Visible' : 'Sidebar Hidden'}`}
          type="button"
          aria-expanded={isPopoverOpen}
          ref={buttonRef}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') {
              openedByKeyboardRef.current = true;
            }
            handlePopoverKeyDown(event);
          }}
          onClick={() => {
            clearTimer(hoverTimeoutRef);
            setIsHoverOverlayVisible(false);
            setIsPopoverOpen(!isPopoverOpen);
          }}>
          {buttonContent}
        </button>
      </div>

      {!isPopoverOpen &&
        isHoverOverlayVisible &&
        createPortal(
          <div
            className={`mcp-hover-overlay ${isHoverOverlayVisible ? 'visible' : ''}`}
            ref={hoverOverlayRef}
            onMouseEnter={() => clearTimer(hoverTimeoutRef)}
            onMouseLeave={() => setIsHoverOverlayVisible(false)}
            style={{ left: `${hoverOverlayPosition.x}px`, top: `${hoverOverlayPosition.y}px` }}>
            <button className="mcp-hover-button" onClick={handleInsert} title="Insert instructions" type="button">
              <Icon d={ICON_PATHS.check} />
              {insertStatus}
            </button>
            <button
              className="mcp-hover-button"
              onClick={handleAttach}
              title="Attach instructions as file"
              type="button">
              <Icon d={ICON_PATHS.attach} />
              {attachStatus}
            </button>
            <button
              className="mcp-hover-button"
              onClick={() => showSidebarViaManager(!isSidebarVisible, 'mcp-popover-toggle')}
              title={isSidebarVisible ? 'Hide sidebar' : 'Show sidebar'}
              type="button">
              <Icon d={isSidebarVisible ? ICON_PATHS.eyeOff : ICON_PATHS.eye} />
              {isSidebarVisible ? 'Hide Sidebar' : 'Show Sidebar'}
            </button>
            <button
              className="mcp-hover-button"
              data-mcp-tabs-trigger="true"
              onClick={handleTabTriggerClick}
              onMouseEnter={handleTabTriggerEnter}
              onMouseLeave={handleTabTriggerLeave}
              title="Attach browser tabs"
              type="button">
              <Icon d={ICON_PATHS.tabs} />
              Tabs
            </button>
            <button
              className="mcp-hover-button"
              onClick={() => setIsPopoverOpen(!isPopoverOpen)}
              title="Configure MCP settings"
              type="button">
              <Icon d={ICON_PATHS.gear} />
              Configure
            </button>
          </div>,
          document.body,
        )}

      {import.meta.env.MODE === 'studio-fixture' &&
        work &&
        createPortal(
          <div
            className="dw-studio"
            style={{ position: 'fixed', right: 8, bottom: 8, zIndex: 2147483647, width: 'min(300px, 80vw)' }}>
            <div role="status">{work.status}</div>
            <button
              ref={stopCleanupRef}
              type="button"
              onClick={() => (work.cancel.signal.aborted ? setWork(undefined) : work.cancel.abort())}>
              {work.cancel.signal.aborted ? 'Dismiss' : 'Stop cleanup'}
            </button>
          </div>,
          document.body,
        )}

      <PopoverPortal isOpen={isPopoverOpen} triggerRef={buttonRef}>
        {isPopoverOpen && (
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- ARIA dialog traps Tab and closes on Escape
          <div
            className="mcp-popover position-above dw-glass-scope"
            role="dialog"
            aria-label="MCP Settings"
            data-ma-theme={isDarkMode ? 'dark' : 'light'}
            data-theme={isDarkMode ? 'dark' : 'light'}
            ref={popoverRef}
            onKeyDown={handlePopoverKeyDown}
            style={{
              minHeight: studio ? 'min(280px, 85vh)' : 220,
              height: studio ? 'min(540px, 88vh)' : undefined,
              width: 'min(620px, calc(100vw - 24px))',
              boxShadow: POPOVER_THEME.boxShadow,
            }}>
            <button
              className="mcp-close-button"
              onClick={closePopover}
              aria-label="Close"
              title="Close"
              type="button"
              style={{ color: POPOVER_THEME.secondaryText }}>
              ✕
            </button>
            <div className="mcp-popover-inner">
              {studio && contextOpen ? (
                <StudioContext
                  enabled={mcpEnabledFromStore && !work}
                  setWork={setWork}
                  back={() => {
                    setContextOpen(false);
                    requestAnimationFrame(() => contextButton.current?.focus());
                  }}
                />
              ) : (
                <>
                  <div className="mcp-popover-left">
                    <ToggleItem
                      id="mcp-toggle"
                      label="MCP"
                      checked={state.mcpEnabled}
                      disabled={false}
                      onChange={handleMCP}
                    />
                    <ToggleItem
                      id="auto-execute-toggle"
                      label="Auto Execute"
                      checked={state.autoExecute}
                      disabled={!state.mcpEnabled}
                      onChange={c => updateAutomationPref('autoExecute', c)}
                    />
                    <CommandGuardrail disabled={!state.mcpEnabled} nested />
                    <ToggleItem
                      id="auto-insert-toggle"
                      label="Auto Attach"
                      checked={state.autoInsert}
                      disabled={!state.mcpEnabled}
                      onChange={c => updateAutomationPref('autoInsert', c)}
                    />
                    <ToggleItem
                      id="auto-submit-toggle"
                      label="Auto Submit"
                      checked={state.autoSubmit}
                      disabled={!state.mcpEnabled || !state.autoInsert}
                      nested
                      helperText={!state.mcpEnabled || !state.autoInsert ? 'Requires Auto Attach' : undefined}
                      onChange={c => updateAutomationPref('autoSubmit', c)}
                    />
                    {studio && (
                      <button
                        type="button"
                        className="dw-context"
                        ref={contextButton}
                        onClick={() => setContextOpen(true)}>
                        Context management
                      </button>
                    )}
                    <div style={{ marginTop: 'auto', display: 'flex', overflow: 'visible', padding: '4px 2px 0' }}>
                      <GlassButton
                        size="sm"
                        material="tinted"
                        icon={<Icon d={ICON_PATHS.tabs} />}
                        iconPosition="start"
                        aria-expanded={isTabPanelOpen}
                        data-mcp-tabs-trigger="true"
                        className={
                          isTabPanelOpen
                            ? 'w-full bg-neutral-100 text-neutral-900 border border-neutral-400 dark:bg-neutral-700 dark:text-neutral-100 dark:border-neutral-500'
                            : 'w-full bg-white text-neutral-900 border border-neutral-300 dark:bg-neutral-800 dark:text-neutral-100 dark:border-neutral-600'
                        }
                        onClick={handleTabTriggerClick}
                        onMouseEnter={handleTabTriggerEnter}
                        onMouseLeave={handleTabTriggerLeave}>
                        Tabs
                      </GlassButton>
                    </div>
                  </div>
                  <div className="mcp-popover-right">
                    <PopoverStatusBar
                      statusTone={statusTone}
                      statusLabel={statusLabel}
                      isSidebarVisible={isSidebarVisible}
                      onReconnect={handleReconnect}
                      onOpenTrace={openTraceViewer}
                      onToggleSidebar={() => showSidebarViaManager(!isSidebarVisible, 'mcp-popover-toggle')}
                    />
                    {statusTone === 'disconnected' && (
                      <DisconnectedQuickConnect
                        connectionType={serverConfig.connectionType}
                        serverUri={serverConfig.uri}
                        isReconnecting={isManualReconnecting}
                        onReconnect={handleReconnect}
                        onOpenServerSettings={() => showSidebarViaManager(true, 'mcp-popover-server-settings')}
                      />
                    )}
                    <div
                      style={{
                        fontWeight: '600',
                        fontSize: 16,
                        marginBottom: 16,
                        letterSpacing: 0.5,
                        color: POPOVER_THEME.primaryText,
                        paddingBottom: 4,
                        borderBottom: `1px solid ${POPOVER_THEME.dividerColor}`,
                      }}>
                      Instructions
                    </div>
                    {adapterHealth && adapterHealth.overall !== 'healthy' && (
                      <div className="dw-warning" role="note" data-adapter-health={adapterHealth.overall}>
                        <div className="dw-warning-summary">{adapterHealth.summary}</div>
                        {adapterHealth.restriction === 'none' && (
                          <div className="dw-warning-badges">
                            {(['composer', 'attachment', 'submit'] as const)
                              .filter(c => adapterHealth.capabilities[c].status !== 'unsupported')
                              .map(c => {
                                const st = adapterHealth.capabilities[c].status;
                                return (
                                  <span key={c} className={`dw-health-badge dw-health-badge--${st}`}>
                                    {c === 'composer' ? 'Composer' : c === 'attachment' ? 'Attach' : 'Submit'}:{' '}
                                    {st === 'healthy' ? 'OK' : st === 'degraded_fallback' ? 'Fallback' : 'Missing'}
                                  </span>
                                );
                              })}
                          </div>
                        )}
                        <div className="dw-warning-recovery">{adapterHealth.recovery}</div>
                        <button type="button" className="dw-warning-recheck" onClick={() => recheckAdapterHealth()}>
                          Re-check page controls
                        </button>
                      </div>
                    )}
                    <div className="dw-instructions-summary">
                      <span className="dw-instructions-summary-text">
                        {instructions
                          ? `Instructions ready · ${enabledToolCount} enabled ${enabledToolCount === 1 ? 'tool' : 'tools'} · ~${estimatedTokens} tokens`
                          : !instructionsState.instructions
                            ? 'Loading instructions…'
                            : 'Generating instructions…'}
                      </span>
                      <button
                        type="button"
                        className="dw-instructions-preview-btn"
                        aria-expanded={showInstructionsPreview}
                        onClick={() => setShowInstructionsPreview(v => !v)}>
                        {showInstructionsPreview ? 'Hide preview' : 'Preview'}
                      </button>
                    </div>
                    {showInstructionsPreview && (
                      <div
                        className="mcp-instructions-container"
                        role="region"
                        aria-label="Instructions"
                        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WCAG 2.1.1: scrollable region must be keyboard-focusable
                        tabIndex={0}
                        style={{
                          minHeight: 140,
                          maxHeight: 260,
                          overflowY: 'auto',
                          overflowX: 'auto',
                          margin: '0 0 12px 0',
                          whiteSpace: 'pre-wrap',
                          width: '100%',
                          boxSizing: 'border-box',
                          backgroundColor: POPOVER_THEME.secondaryBackground,
                          color: POPOVER_THEME.primaryText,
                          border: `1px solid ${POPOVER_THEME.borderColor}`,
                          boxShadow: POPOVER_THEME.innerShadow,
                        }}>
                        {instructions || (
                          <div
                            style={{
                              color: POPOVER_THEME.secondaryText,
                              fontStyle: 'italic',
                              padding: '10px',
                              textAlign: 'center',
                            }}>
                            {!instructionsState.instructions ? 'Loading instructions...' : 'Generating instructions...'}
                          </div>
                        )}
                      </div>
                    )}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 12,
                        width: '100%',
                        overflow: 'visible',
                        marginBottom: 8,
                        padding: '6px 8px 8px 0',
                        boxSizing: 'border-box',
                      }}>
                      <GlassButtonGroup
                        aria-label="Instruction actions"
                        size="sm"
                        material="tinted"
                        className="bg-white text-neutral-900 border border-neutral-300 dark:bg-neutral-800 dark:text-neutral-100 dark:border-neutral-600">
                        <GlassButtonGroupItem onClick={handleCopy}>{copyStatus}</GlassButtonGroupItem>
                        <GlassButtonGroupItem onClick={handleAttach}>{attachStatus}</GlassButtonGroupItem>
                      </GlassButtonGroup>
                      <GlassActionButton
                        material="tinted"
                        size="sm"
                        className="bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900"
                        pendingLabel="Inserting…"
                        successLabel="Inserted!"
                        errorLabel="Insert failed"
                        resetAfter={1800}
                        resetKey={instructions}
                        onAction={handleInsertAction}
                        onActionError={err => logger.warn('Insert failed:', err)}>
                        Insert
                      </GlassActionButton>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </PopoverPortal>

      {isTabPanelOpen && tabPanelAnchor && (
        <TabPickerPanel
          theme={POPOVER_THEME}
          anchorRect={tabPanelAnchor}
          getAnchorRect={getTabPanelAnchorRect}
          onClose={closeTabPanel}
          onPointerEnter={handleTabPanelPointerEnter}
          onPointerLeave={scheduleTabPanelClose}
        />
      )}
    </div>
  );
};

export default MCPPopover;
