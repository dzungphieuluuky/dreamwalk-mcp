import type React from 'react';
import {
  addThemeChangeListener,
  isDarkTheme,
  removeThemeChangeListener,
} from '../../render_prescript/src/utils/themeDetector';
import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useCurrentAdapter, useUserPreferences, useMCPState, useConnectionStatus } from '../../hooks';
import { useAdapterStore } from '../../stores/adapter.store';
import { useToolStore } from '../../stores/tool.store';
import { useUIStore } from '../../stores/ui.store';
import { mcpClient } from '../../core/mcp-client';
import { openTraceViewer } from '../../render_prescript/src/renderer/cardTransparency';
import { StudioContext, type StudioWork } from './StudioContext';
import PopoverPortal from './PopoverPortal';
import TabPickerPanel from './TabPickerPanel';
import { MCP_POPOVER_STYLES } from './mcpPopoverStyles';
import popoverGlassCss from './popover-glass.css?inline';
import { ToggleItem, CommandGuardrail, PopoverStatusBar, DisconnectedQuickConnect } from './PopoverControls';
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

const POPOVER_THEME = {
  mainBackground: 'var(--ma-popover)',
  secondaryBackground: 'var(--ma-bg-subtle)',
  buttonBackground: 'var(--ma-muted)',
  buttonBackgroundHover: 'var(--ma-surface-hover)',
  buttonBackgroundActive: 'var(--ma-surface-active)',
  toggleBackground: 'var(--ma-control-border)',
  toggleBackgroundChecked: 'var(--ma-primary)',
  toggleBackgroundDisabled: 'var(--ma-disabled)',
  primaryText: 'var(--ma-foreground)',
  secondaryText: 'var(--ma-muted-foreground)',
  disabledText: 'var(--ma-muted-foreground)',
  borderColor: 'var(--ma-border)',
  dividerColor: 'var(--ma-border)',
  boxShadow: 'var(--ma-shadow-float)',
  innerShadow: 'inset 0 1px 2px rgb(28 28 26 / 0.06)',
};

const ICON_PATHS = {
  check: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
  attach:
    'M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z',
  eyeOff:
    'M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z',
  eye: 'M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z',
  tabs: 'M3 5h10v2H3V5zm0 4h10v2H3V9zm0 4h7v2H3v-2zm14-8h4v14a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z',
  gear: 'M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.82,11.69,4.82,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z',
};

const Icon = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
    <path d={d} />
  </svg>
);

const useThemeDetector = () => {
  const [isDarkMode, setIsDarkMode] = useState(isDarkTheme);
  useEffect(() => {
    addThemeChangeListener(setIsDarkMode);
    return () => removeThemeChangeListener(setIsDarkMode);
  }, []);
  return isDarkMode;
};

function useInjectStyles(isDarkMode: boolean) {
  useEffect(() => {
    document.documentElement.dataset.maTheme = isDarkMode ? 'dark' : 'light';
    if (!document.getElementById('mcp-popover-styles')) {
      const styleEl = document.createElement('style');
      styleEl.id = 'mcp-popover-styles';
      styleEl.textContent = MCP_POPOVER_STYLES;
      document.head.appendChild(styleEl);
    }
    if (!document.getElementById('mcp-popover-glass-styles')) {
      const glassStyleEl = document.createElement('style');
      glassStyleEl.id = 'mcp-popover-glass-styles';
      glassStyleEl.textContent = popoverGlassCss;
      document.head.appendChild(glassStyleEl);
    }
    return () => {
      delete document.documentElement.dataset.maTheme;
    };
  }, [isDarkMode]);
}

interface MCPPopoverProps {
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

export const MCPPopover: React.FC<MCPPopoverProps> = ({ toggleStateManager, adapterButtonConfig, adapterName }) => {
  const isDarkMode = useThemeDetector();
  useInjectStyles(isDarkMode);

  const { plugin: activePlugin, insertText, attachFile, isReady: isAdapterActive } = useCurrentAdapter();
  const adapterHealth = useAdapterStore(s => s.adapterHealth);
  const recheckAdapterHealth = useAdapterStore(s => s.recheckAdapterHealth);
  const { preferences, updatePreferences } = useUserPreferences();
  const { mcpEnabled: mcpEnabledFromStore, setMCPEnabled } = useMCPState();
  const { isConnected, isConnecting, isReconnecting, serverConfig } = useConnectionStatus();
  const toolCount = useToolStore(s => s.availableTools.length);
  const enabledToolCount = useToolStore(s => s.enabledTools.size);
  const isSidebarVisible = useUIStore(s => s.sidebar.isVisible);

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
      await mcpClient.forceReconnect();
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
  }, [work?.cancel]);

  useEffect(() => {
    if (!isPopoverOpen || !studio) setContextOpen(false);
    if (!studio || !mcpEnabledFromStore) work?.cancel.abort();
  }, [studio, isPopoverOpen, work, mcpEnabledFromStore]);

  useEffect(() => () => work?.cancel.abort(), [work?.cancel]);

  const updateState = useCallback(() => {
    const currentState = toggleStateManager.getState();
    setState({ ...currentState, mcpEnabled: mcpEnabledFromStore });
  }, [toggleStateManager, mcpEnabledFromStore]);

  useEffect(() => {
    setState(prev => ({ ...prev, mcpEnabled: mcpEnabledFromStore }));
  }, [mcpEnabledFromStore]);

  useEffect(() => {
    ensureInstructionsSync();
    setInstructions(getCurrentInstructions());
    return instructionsState.subscribe(setInstructions);
  }, []);

  useEffect(() => {
    const currentToggleState = toggleStateManager.getState();
    setState({
      ...currentToggleState,
      mcpEnabled: mcpEnabledFromStore,
      autoInsert: preferences.autoInsert || false,
      autoSubmit: preferences.autoSubmit || false,
      autoExecute: preferences.autoExecute || false,
    });
    toggleStateManager.setAutoInsert(preferences.autoInsert || false);
    toggleStateManager.setAutoSubmit(preferences.autoSubmit || false);
    toggleStateManager.setAutoExecute(preferences.autoExecute || false);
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
    updateState();
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  const handleMCP = (checked: boolean) => {
    setMCPEnabled(checked, 'mcp-popover-user-toggle');
    toggleStateManager.setMCPEnabled(checked);
  };

  const handleCopy = async () => {
    try {
      const text = await resolveInstructionsForAction();
      if (!text.trim()) {
        setCopyStatus('Error');
      } else {
        await navigator.clipboard.writeText(text);
        setCopyStatus('Copied!');
      }
    } catch {
      setCopyStatus('Error');
    }
    setTimeout(() => setCopyStatus('Copy'), 1200);
  };

  const handleInsert = async () => {
    const text = await resolveInstructionsForAction();
    if (!text.trim()) {
      setInsertStatus('No Content');
      setTimeout(() => setInsertStatus('Insert'), 1200);
      return;
    }
    if (!isAdapterActive || !activePlugin || !insertText) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (isAdapterActive && activePlugin && insertText) {
      try {
        const success = await insertText(text, { source: 'instructions' });
        if (success) {
          telemetry('instructions');
          setInsertStatus('Inserted!');
        } else {
          setInsertStatus('Failed');
        }
      } catch (error) {
        logger.error('Error inserting text:', error);
        setInsertStatus('Failed');
      }
    } else {
      setInsertStatus('No Adapter');
    }
    setTimeout(() => setInsertStatus('Insert'), 1200);
  };

  const handleInsertAction = async () => {
    const text = await resolveInstructionsForAction();
    if (!text.trim()) throw new Error('No instructions content to insert');
    if (!isAdapterActive || !activePlugin || !insertText) await new Promise(resolve => setTimeout(resolve, 100));
    if (!isAdapterActive || !activePlugin || !insertText) throw new Error('No active chat adapter available');
    if (!(await insertText(text, { source: 'instructions' }))) throw new Error('Insert failed');
    telemetry('instructions');
  };

  const handleToggleSidebar = async () => {
    try {
      const manager = (window as any).activeSidebarManager;
      if (manager) await (isSidebarVisible ? manager.hide() : manager.show());
      else useUIStore.getState().setSidebarVisibility(!isSidebarVisible, 'mcp-popover-toggle');
    } catch (error) {
      logger.error('[MCPPopover] Error toggling sidebar:', error);
    }
  };
  const handleOpenServerSettings = async () => {
    try {
      const manager = (window as any).activeSidebarManager;
      if (manager) await manager.show();
      else useUIStore.getState().setSidebarVisibility(true, 'mcp-popover-server-settings');
    } catch (error) {
      logger.error('[MCPPopover] Error opening server settings:', error);
    }
  };

  const handleAttach = async () => {
    const text = await resolveInstructionsForAction();
    if (!text.trim()) {
      setAttachStatus('No File');
      setTimeout(() => setAttachStatus('Attach'), 1200);
      return;
    }
    if (!isAdapterActive || !activePlugin || !attachFile) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (isAdapterActive && activePlugin && attachFile) {
      if (!activePlugin.capabilities.includes('file-attachment')) {
        setAttachStatus('Not Supported');
        return;
      }
      const file = new File([text], 'dreamwalk_mcp_instructions.txt', { type: 'text/plain' });
      try {
        setAttachStatus((await attachFile(file)) ? 'Attached!' : 'Error');
      } catch (error) {
        logger.error('Error attaching file:', error);
        setAttachStatus('Error');
      }
    } else {
      setAttachStatus('No File');
    }
    setTimeout(() => setAttachStatus('Attach'), 1200);
  };

  const updateHoverOverlayPosition = useCallback(() => {
    if (!buttonRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const overlayWidth = hoverOverlayRef.current?.offsetWidth || 160;
    const overlayHeight = hoverOverlayRef.current?.offsetHeight || 236;
    const effHeight = Math.min(overlayHeight, Math.max(0, window.innerHeight - 20));
    let x = rect.right - overlayWidth + 10;
    if (x < 10) x = 10;
    else if (x + overlayWidth > window.innerWidth - 10) x = window.innerWidth - overlayWidth - 10;

    const spaceAbove = rect.top - 10 - 10;
    const spaceBelow = window.innerHeight - 10 - (rect.bottom + 10);
    let y;
    if (spaceAbove >= effHeight) {
      y = rect.top - effHeight - 10;
    } else if (spaceBelow >= effHeight) {
      y = rect.bottom + 10;
    } else {
      y = spaceAbove >= spaceBelow ? 10 : window.innerHeight - effHeight - 10;
      const spaceRight = window.innerWidth - 18 - rect.right;
      const spaceLeft = rect.left - 18;
      if (spaceRight >= overlayWidth) x = rect.right + 8;
      else if (spaceLeft >= overlayWidth) x = rect.left - overlayWidth - 8;
    }
    const maxY = Math.max(10, window.innerHeight - effHeight - 10);
    y = Math.max(10, Math.min(maxY, y));
    setHoverOverlayPosition(prev => (prev.x === x && prev.y === y ? prev : { x, y }));
  }, []);

  const handleMouseEnter = useCallback(() => {
    if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
    hoverTimeoutRef.current = setTimeout(() => setIsHoverOverlayVisible(true), 220);
  }, []);

  const handleMouseLeave = useCallback(() => {
    if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
    hoverTimeoutRef.current = setTimeout(() => setIsHoverOverlayVisible(false), 200);
  }, []);

  const handleHoverOverlayEnter = () => {
    if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
  };

  const handleHoverOverlayLeave = () => setIsHoverOverlayVisible(false);

  const cancelTabTimers = useCallback(() => {
    if (tabOpenTimerRef.current) {
      clearTimeout(tabOpenTimerRef.current);
      tabOpenTimerRef.current = null;
    }
    if (tabCloseTimerRef.current) {
      clearTimeout(tabCloseTimerRef.current);
      tabCloseTimerRef.current = null;
    }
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

  const scheduleTabPanelOpen = useCallback(
    (el: HTMLElement) => {
      cancelTabTimers();
      tabOpenTimerRef.current = setTimeout(() => openTabPanel(el), 150);
    },
    [cancelTabTimers, openTabPanel],
  );

  const scheduleTabPanelClose = useCallback(() => {
    cancelTabTimers();
    tabCloseTimerRef.current = setTimeout(() => setIsTabPanelOpen(false), 300);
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
      if (tabCloseTimerRef.current) {
        clearTimeout(tabCloseTimerRef.current);
        tabCloseTimerRef.current = null;
      }
      if (!isTabPanelOpen) scheduleTabPanelOpen(e.currentTarget);
    },
    [isTabPanelOpen, scheduleTabPanelOpen],
  );

  const handleTabTriggerLeave = useCallback(() => {
    if (tabOpenTimerRef.current) {
      clearTimeout(tabOpenTimerRef.current);
      tabOpenTimerRef.current = null;
    }
    if (isTabPanelOpen) scheduleTabPanelClose();
  }, [isTabPanelOpen, scheduleTabPanelClose]);

  const handleTabTriggerClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (tabOpenTimerRef.current) {
        clearTimeout(tabOpenTimerRef.current);
        tabOpenTimerRef.current = null;
      }
      if (isTabPanelOpen) closeTabPanel();
      else openTabPanel(e.currentTarget);
    },
    [isTabPanelOpen, closeTabPanel, openTabPanel],
  );

  const handleTabPanelPointerEnter = useCallback(() => {
    if (tabCloseTimerRef.current) {
      clearTimeout(tabCloseTimerRef.current);
      tabCloseTimerRef.current = null;
    }
    handleHoverOverlayEnter();
  }, []);

  const closePopover = () => {
    setIsPopoverOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      const inside =
        buttonRef.current?.contains(target) ||
        popoverRef.current?.contains(target) ||
        document.getElementById('mcp-popover-portal')?.contains(target) ||
        document.getElementById('mcp-tab-flyout')?.contains(target);
      if (!inside) setIsPopoverOpen(false);
    };
    let listenerTimer: ReturnType<typeof setTimeout> | undefined;
    if (isPopoverOpen) {
      if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
      setIsHoverOverlayVisible(false);
      if (buttonRef.current?.matches(':focus-visible')) {
        popoverRef.current?.querySelector<HTMLButtonElement>('.mcp-close-button')?.focus({ preventScroll: true });
      }
      listenerTimer = setTimeout(() => document.addEventListener('mousedown', handleClickOutside), 10);
    }
    return () => {
      clearTimeout(listenerTimer);
      document.removeEventListener('mousedown', handleClickOutside);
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
      if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
      cancelTabTimers();
    },
    [cancelTabTimers],
  );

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
      MCP
      {pillStatusDot}
    </>
  );
  const estimatedTokens = instructions ? Math.max(1, Math.round(instructions.length / 4)) : 0;
  const handlePopoverKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape' && isPopoverOpen && !isTabPanelOpen) {
      event.stopPropagation();
      closePopover();
      return;
    }
    if (event.key === 'Tab' && isPopoverOpen && !isTabPanelOpen && popoverRef.current) {
      const focusables = Array.from(
        popoverRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(el => el.offsetParent !== null || el.getClientRects().length > 0);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };
  return (
    <div
      className="mcp-popover-container"
      id="mcp-popover-container"
      ref={containerRef}
      onKeyDown={handlePopoverKeyDown}>
      <div
        style={{ position: 'relative', display: 'inline-block' }}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}>
        <button
          className={buttonClassName}
          aria-label={`MCP Settings - ${state.mcpEnabled ? 'Active' : 'Inactive'}`}
          title={`MCP · ${statusLabel} · ${isSidebarVisible ? 'Sidebar Visible' : 'Sidebar Hidden'}`}
          type="button"
          aria-expanded={isPopoverOpen}
          ref={buttonRef}
          onClick={() => {
            if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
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
            onMouseEnter={handleHoverOverlayEnter}
            onMouseLeave={handleHoverOverlayLeave}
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
              onClick={handleToggleSidebar}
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
              type="button"
              autoFocus
              onClick={() => (work.cancel.signal.aborted ? setWork(undefined) : work.cancel.abort())}>
              {work.cancel.signal.aborted ? 'Dismiss' : 'Stop cleanup'}
            </button>
          </div>,
          document.body,
        )}

      <PopoverPortal isOpen={isPopoverOpen} triggerRef={buttonRef}>
        <div
          className="mcp-popover position-above dw-glass-scope"
          data-ma-theme={isDarkMode ? 'dark' : 'light'}
          data-theme={isDarkMode ? 'dark' : 'light'}
          ref={popoverRef}
          onKeyDown={handlePopoverKeyDown}
          style={{
            minHeight: studio ? 'min(280px, 85vh)' : 220,
            height: studio ? 'min(540px, 88vh)' : undefined,
            padding: 0,
            width: 'min(620px, calc(100vw - 24px))',
            position: 'relative',
            borderRadius: '16px',
            boxShadow: POPOVER_THEME.boxShadow,
            backgroundColor: POPOVER_THEME.mainBackground,
            border: `1px solid ${POPOVER_THEME.borderColor}`,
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
                    onToggleSidebar={handleToggleSidebar}
                  />
                  {statusTone === 'disconnected' && (
                    <DisconnectedQuickConnect
                      connectionType={serverConfig.connectionType}
                      serverUri={serverConfig.uri}
                      isReconnecting={isManualReconnecting}
                      onReconnect={handleReconnect}
                      onOpenServerSettings={handleOpenServerSettings}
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
                            .filter(cap => adapterHealth.capabilities[cap].status !== 'unsupported')
                            .map(cap => {
                              const info = adapterHealth.capabilities[cap];
                              const badgeLabel =
                                info.status === 'healthy'
                                  ? 'OK'
                                  : info.status === 'degraded_fallback'
                                    ? 'Fallback'
                                    : 'Missing';
                              const capLabel =
                                cap === 'composer' ? 'Composer' : cap === 'attachment' ? 'Attach' : 'Submit';
                              return (
                                <span key={cap} className={`dw-health-badge dw-health-badge--${info.status}`}>
                                  {capLabel}: {badgeLabel}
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
                      marginTop: 0,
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
