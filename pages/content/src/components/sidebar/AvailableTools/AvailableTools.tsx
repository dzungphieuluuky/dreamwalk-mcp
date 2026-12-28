import { isLocalBrowserTool, toolParts } from '../../../../../../packages/core-protocol/src/tool-identity';
import type React from 'react';
import { useState, useEffect, useMemo } from 'react';
import type { Tool } from '@src/types/mcp';
import { useAvailableTools, useToolExecution, useToolEnablement } from '../../../stores/appState';
import { logMessage } from '@src/utils/helpers';
import { Icon } from '../ui';
import { cn } from '@src/lib/utils';
import { createLogger } from '@extension/shared/lib/logger';
import { META_TOOLS } from '@src/core/metaTools';
import { loadChromeJson, saveChromeJson } from '@src/stores/chromeStateStorage';

const logger = createLogger('AvailableTools');

interface ExtendedTool extends Tool {
  displayName?: string;
  originalName?: string;
}

interface AvailableToolsProps {
  tools: Tool[];
  onExecute: (tool: Tool) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
}

interface ToolItemProps {
  tool: ExtendedTool;
  isEnabled: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  onToggleEnabled: () => void;
}

const EXPANDED_GROUPS_KEY = 'dreamwalk.expandedToolGroups';

// Expanded-group state loads async from chrome.storage (see effect below);
// starts empty, never from host-page-writable localStorage.

// Single tool row + expandable schema detail. Local to this file only.
const ToolItem: React.FC<ToolItemProps> = ({ tool, isEnabled, expanded, onToggleExpand, onToggleEnabled }) => {
  const displayName = tool.displayName || tool.name;

  return (
    <div className="border-b border-border last:border-b-0">
      <div
        className="flex items-center gap-2 px-3 py-2 cursor-pointer transition-colors duration-150 hover:bg-accent"
        onClick={onToggleExpand}>
        <Icon
          name="chevron-right"
          size="sm"
          className={cn('text-muted-foreground transition-transform', expanded ? 'rotate-90' : '')}
        />
        <input
          type="checkbox"
          aria-label={`Enable ${displayName}`}
          checked={isEnabled}
          onChange={e => {
            e.stopPropagation();
            onToggleEnabled();
          }}
          onClick={e => e.stopPropagation()}
          className="h-4 w-4 rounded accent-primary"
        />
        <span className={cn('text-sm', isEnabled ? 'text-foreground' : 'text-muted-foreground')}>{displayName}</span>
      </div>

      {expanded && (
        <div className="px-3 py-2 bg-muted">
          {tool.description && <p className="mb-2 text-xs text-muted-foreground">{tool.description}</p>}
          <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">Schema</div>
          <pre className="text-[11px] font-mono p-2 rounded-md max-h-48 overflow-y-auto whitespace-pre-wrap bg-card text-foreground border border-border">
            {(() => {
              try {
                const schema = (tool as { input_schema?: unknown }).input_schema;
                if (!schema || (typeof schema === 'object' && Object.keys(schema as object).length === 0)) {
                  return 'No schema available';
                }
                return JSON.stringify(schema, null, 2);
              } catch (error) {
                logger.error('Error processing tool schema:', error);
                return 'Invalid schema format';
              }
            })()}
          </pre>
        </div>
      )}
    </div>
  );
};

const AvailableTools: React.FC<AvailableToolsProps> = ({ tools, onExecute, onRefresh, isRefreshing }) => {
  // Use Zustand hooks for tool management
  const { tools: storeTools } = useAvailableTools();
  const { executions, isExecuting } = useToolExecution();
  const {
    enabledTools,
    enablementError,
    setToolsEnabled,
    isToolEnabled,
    loadToolEnablementState,
    isLoadingEnablement,
  } = useToolEnablement();

  const [searchTerm, setSearchTerm] = useState('');
  const [expandedTools, setExpandedTools] = useState<Set<string>>(new Set());
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());

  useEffect(() => {
    let active = true;
    loadChromeJson<string[]>(EXPANDED_GROUPS_KEY)
      .then(stored => {
        if (active && stored) setExpandedGroups(new Set(stored));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const [isLoaded, setIsLoaded] = useState(false);

  // Use tools from store if available, fallback to props
  const effectiveTools = storeTools.length > 0 ? storeTools : tools;

  // Memoize effective tools length to prevent excessive logging
  const effectiveToolsCount = useMemo(() => effectiveTools.length, [effectiveTools.length]);

  // Reduced debug logging - only log when tool count changes significantly
  useEffect(() => {
    if (effectiveToolsCount > 0) {
      logMessage(`[AvailableTools] ${effectiveToolsCount} tools available`);
    }
  }, [effectiveToolsCount]);

  // Mark component as loaded after initial render
  useEffect(() => {
    const timeoutId = setTimeout(() => {
      setIsLoaded(true);
    }, 300);

    return () => clearTimeout(timeoutId);
  }, []);

  // Load tool enablement state on component mount
  useEffect(() => {
    if (effectiveTools.length > 0) {
      loadToolEnablementState();
    }
  }, [effectiveTools.length, loadToolEnablementState]);

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearchTerm(e.target.value);
  };

  const toggleToolExpansion = (toolName: string) => {
    const newExpandedTools = new Set(expandedTools);
    if (newExpandedTools.has(toolName)) {
      newExpandedTools.delete(toolName);
    } else {
      newExpandedTools.add(toolName);
    }
    setExpandedTools(newExpandedTools);
  };

  const toggleGroupExpansion = (groupName: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev);
      next.has(groupName) ? next.delete(groupName) : next.add(groupName);
      saveChromeJson(EXPANDED_GROUPS_KEY, [...next]);
      return next;
    });
  };

  // Group tools by category and filter — memoized. Always sorted so rows never jump on toggle.
  const groupedTools = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    const grouped: Record<string, ExtendedTool[]> = Object.create(null);
    (effectiveTools || []).forEach(tool => {
      let groupName: string;
      let displayName: string;
      const { provider, member } = toolParts(tool);
      if (META_TOOLS.has(tool.name)) {
        groupName = 'Discovery';
        displayName = tool.name;
      } else if (isLocalBrowserTool(tool.name)) {
        groupName = 'Browser';
        displayName = tool.name;
      } else if (provider) {
        groupName = provider;
        displayName = member;
      } else {
        groupName = 'Server';
        displayName = tool.name;
      }
      if (
        term &&
        !tool.name.toLowerCase().includes(term) &&
        !groupName.toLowerCase().includes(term) &&
        !(tool.description && tool.description.toLowerCase().includes(term))
      ) {
        return;
      }
      (grouped[groupName] ||= []).push({
        ...tool,
        displayName,
        originalName: tool.name,
      } as ExtendedTool);
    });

    Object.keys(grouped).forEach(g =>
      grouped[g].sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name)),
    );
    return grouped;
  }, [effectiveTools, searchTerm]);

  const handleExecute = (tool: Tool) => {
    logMessage(`[AvailableTools] Executing tool: ${tool.name}`);
    onExecute(tool);
  };

  const handleRefresh = () => {
    logMessage('[AvailableTools] Refreshing available tools');
    onRefresh();
  };

  const handleToggleTool = (name: string) => setToolsEnabled([name], !isToolEnabled(name));
  const handleEnableAll = () =>
    setToolsEnabled(
      effectiveTools.map(tool => tool.name),
      true,
    );
  const handleDisableAll = () =>
    setToolsEnabled(
      effectiveTools.map(tool => tool.name),
      false,
    );

  const handleToggleGroup = (_serverName: string, tools: ExtendedTool[]) => {
    const names = tools.map(tool => tool.originalName || tool.name);
    setToolsEnabled(names, !names.every(isToolEnabled));
  };

  // Calculate total tools count
  const totalToolsCount = useMemo(
    () => Object.values(groupedTools).reduce((acc, tools) => acc + tools.length, 0),
    [groupedTools],
  );
  const enabledCount = useMemo(
    () =>
      Object.values(groupedTools)
        .flat()
        .filter(tool => enabledTools.has(tool.originalName || tool.name)).length,
    [groupedTools, enabledTools],
  );

  const isGroupEnabled = (tools: ExtendedTool[]) => {
    return tools.every(tool => isToolEnabled(tool.originalName || tool.name));
  };

  const isGroupPartiallyEnabled = (tools: ExtendedTool[]) => {
    const enabledCount = tools.filter(tool => isToolEnabled(tool.originalName || tool.name)).length;
    return enabledCount > 0 && enabledCount < tools.length;
  };

  return (
    <div>
      {/* Sticky toolbar: search + refresh, then count + bulk actions */}
      <div className="sticky top-0 z-10 bg-background pt-1 pb-2 space-y-2">
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Icon
              name="search"
              size="sm"
              className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="text"
              aria-label="Search tools or servers"
              placeholder="Search tools..."
              value={searchTerm}
              onChange={handleSearchChange}
              className="w-full h-8 pl-8 pr-2 text-sm rounded-md border border-input bg-card text-foreground placeholder:text-muted-foreground"
            />
          </div>
          <button
            onClick={handleRefresh}
            disabled={isRefreshing}
            aria-label="Refresh tools"
            title="Refresh tools"
            className="h-8 w-8 flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors duration-150 disabled:opacity-50">
            <Icon name="refresh" size="sm" className={cn(isRefreshing ? 'animate-spin' : '')} />
          </button>
        </div>

        <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
          <span>
            {enabledCount} of {totalToolsCount} enabled
          </span>
          <div className="flex items-center gap-3">
            <button
              onClick={handleEnableAll}
              disabled={isRefreshing || isLoadingEnablement || totalToolsCount === 0}
              className="font-medium text-primary hover:underline disabled:opacity-50 disabled:no-underline">
              Enable all
            </button>
            <button
              onClick={handleDisableAll}
              disabled={isRefreshing || isLoadingEnablement || totalToolsCount === 0}
              className="font-medium text-primary hover:underline disabled:opacity-50 disabled:no-underline">
              Disable all
            </button>
          </div>
        </div>
      </div>

      {enablementError && (
        <p role="alert" className="py-2 text-sm text-red-600 dark:text-red-400">
          {enablementError}
        </p>
      )}
      {(isRefreshing || isLoadingEnablement) && (
        <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
          <Icon name="refresh" className="w-5 h-5 animate-spin" />
          <span className="text-sm">{isRefreshing ? 'Refreshing tools...' : 'Loading tool preferences...'}</span>
        </div>
      )}

      {!isRefreshing && !isLoadingEnablement && totalToolsCount === 0 && (
        <div className="text-center py-8 text-muted-foreground">
          {searchTerm ? (
            <>
              <Icon name="search" className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
              <p className="text-sm">No tools match your search</p>
              <p className="text-xs mt-1">Try a different search term</p>
            </>
          ) : (
            <>
              <Icon name="box" className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
              <p className="text-sm">{!isLoaded ? 'Loading tools...' : 'No tools available'}</p>
              <p className="text-xs mt-1">
                {isLoaded ? (
                  <>
                    Check your server connection or{' '}
                    <button onClick={handleRefresh} className="text-primary hover:underline">
                      refresh
                    </button>
                  </>
                ) : (
                  'Please wait while we connect to the server'
                )}
              </p>
            </>
          )}
        </div>
      )}

      {!isRefreshing && !isLoadingEnablement && totalToolsCount > 0 && (
        <div className="space-y-2">
          {/* Render grouped tools */}
          {Object.entries(groupedTools)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([serverName, tools]) => {
              const groupEnabled = isGroupEnabled(tools);
              const groupPartiallyEnabled = isGroupPartiallyEnabled(tools);
              const groupExpanded = searchTerm.trim() !== '' || expandedGroups.has(serverName);

              return (
                <div key={serverName} className="border border-border rounded-lg overflow-hidden">
                  {/* Group Header */}
                  <div
                    className="flex items-center gap-2 px-3 py-2 bg-muted cursor-pointer select-none"
                    onClick={() => toggleGroupExpansion(serverName)}>
                    <Icon
                      name="chevron-right"
                      size="sm"
                      className={cn('text-muted-foreground transition-transform', groupExpanded ? 'rotate-90' : '')}
                    />
                    <input
                      type="checkbox"
                      aria-label={`Enable all tools from ${serverName}`}
                      checked={groupEnabled}
                      ref={el => {
                        if (el) el.indeterminate = groupPartiallyEnabled;
                      }}
                      onChange={() => handleToggleGroup(serverName, tools)}
                      onClick={e => e.stopPropagation()}
                      className="h-4 w-4 rounded accent-primary"
                    />
                    <span className="text-sm font-medium text-foreground truncate">{serverName}</span>
                    <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                      · {tools.filter(t => isToolEnabled(t.originalName || t.name)).length}/{tools.length}
                    </span>
                    <button
                      type="button"
                      onClick={e => {
                        e.stopPropagation();
                        handleToggleGroup(serverName, tools);
                      }}
                      disabled={isRefreshing || isLoadingEnablement}
                      aria-label={`${groupEnabled ? 'Disable' : 'Enable'} all tools in ${serverName}`}
                      className="ml-auto text-xs font-medium text-primary hover:underline shrink-0 disabled:opacity-50 disabled:no-underline">
                      {groupEnabled ? 'Disable all' : 'Enable all'}
                    </button>
                  </div>

                  {/* Group Tools */}
                  {groupExpanded && (
                    <div className="bg-card">
                      {tools.map(tool => {
                        const toolName = tool.originalName || tool.name;
                        return (
                          <ToolItem
                            key={toolName}
                            tool={tool}
                            isEnabled={isToolEnabled(toolName)}
                            expanded={expandedTools.has(toolName)}
                            onToggleExpand={() => toggleToolExpansion(toolName)}
                            onToggleEnabled={() => handleToggleTool(toolName)}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
};

export default AvailableTools;
