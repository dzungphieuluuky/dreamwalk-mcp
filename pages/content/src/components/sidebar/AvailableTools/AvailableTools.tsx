import { isLocalBrowserTool, toolParts } from '../../../../../../packages/core-protocol/src/tool-identity';
import type React from 'react';
import { useState, useEffect, useMemo } from 'react';
import type { Tool } from '@src/types/mcp';
import { useAvailableTools, useToolEnablement } from '../../../stores/appState';
import { Icon } from '../ui';
import { cn } from '@src/lib/utils';
import { META_TOOLS } from '@src/core/metaTools';
import { loadChromeJson, saveChromeJson } from '@src/stores/chromeStateStorage';

interface ExtendedTool extends Omit<Tool, 'schema'> {
  schema?: Tool['schema'];
  displayName?: string;
  originalName?: string;
}

interface AvailableToolsProps {
  tools: Tool[];
  onExecute: (tool: Tool) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
}

const EXPANDED_GROUPS_KEY = 'dreamwalk.expandedToolGroups';

const formatSchema = (tool: ExtendedTool) => {
  try {
    const schema = (tool as { input_schema?: unknown }).input_schema;
    if (!schema || (typeof schema === 'object' && Object.keys(schema as object).length === 0))
      return 'No schema available';
    return JSON.stringify(schema, null, 2);
  } catch {
    return 'Invalid schema format';
  }
};

const toggleSet = (prev: Set<string>, key: string) => {
  const next = new Set(prev);
  next.has(key) ? next.delete(key) : next.add(key);
  return next;
};

const AvailableTools: React.FC<AvailableToolsProps> = ({ tools, onRefresh, isRefreshing }) => {
  const { tools: storeTools } = useAvailableTools();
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
  const [isLoaded, setIsLoaded] = useState(false);
  const effectiveTools = storeTools.length > 0 ? storeTools : tools;

  useEffect(() => {
    let active = true;
    loadChromeJson<string[]>(EXPANDED_GROUPS_KEY)
      .then(s => {
        if (active && s) setExpandedGroups(new Set(s));
      })
      .catch(() => {});
    const t = setTimeout(() => setIsLoaded(true), 300);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, []);

  useEffect(() => {
    if (effectiveTools.length > 0) loadToolEnablementState();
  }, [effectiveTools.length, loadToolEnablementState]);

  const toggleGroupExpansion = (groupName: string) =>
    setExpandedGroups(prev => {
      const next = toggleSet(prev, groupName);
      saveChromeJson(EXPANDED_GROUPS_KEY, [...next]);
      return next;
    });

  const groupedTools = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    const grouped: Record<string, ExtendedTool[]> = Object.create(null);
    for (const tool of effectiveTools || []) {
      const { provider, member } = toolParts(tool);
      const isSpecial = META_TOOLS.has(tool.name) || isLocalBrowserTool(tool.name);
      const groupName = META_TOOLS.has(tool.name)
        ? 'Discovery'
        : isLocalBrowserTool(tool.name)
          ? 'Browser'
          : provider || 'Server';
      const displayName = !isSpecial && provider ? member : tool.name;
      if (
        term &&
        !tool.name.toLowerCase().includes(term) &&
        !groupName.toLowerCase().includes(term) &&
        !tool.description?.toLowerCase().includes(term)
      )
        continue;
      (grouped[groupName] ||= []).push({ ...tool, displayName, originalName: tool.name });
    }
    Object.values(grouped).forEach(list =>
      list.sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name)),
    );
    return grouped;
  }, [effectiveTools, searchTerm]);

  const allGrouped = useMemo(() => Object.values(groupedTools).flat(), [groupedTools]);
  const totalToolsCount = allGrouped.length;
  const enabledCount = useMemo(
    () => allGrouped.filter(t => enabledTools.has(t.originalName || t.name)).length,
    [allGrouped, enabledTools],
  );
  const toggleGroup = (list: ExtendedTool[]) => {
    const names = list.map(t => t.originalName || t.name);
    setToolsEnabled(names, !names.every(isToolEnabled));
  };

  return (
    <div>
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
              onChange={e => setSearchTerm(e.target.value)}
              className="w-full h-8 pl-8 pr-2 text-sm rounded-md border border-input bg-card text-foreground placeholder:text-muted-foreground"
            />
          </div>
          <button
            onClick={onRefresh}
            disabled={isRefreshing}
            aria-label="Refresh tools"
            title="Refresh tools"
            className="h-8 w-8 flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors duration-150 disabled:opacity-50">
            <Icon name="refresh" size="sm" className={cn(isRefreshing && 'animate-spin')} />
          </button>
        </div>
        <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
          <span>
            {enabledCount} of {totalToolsCount} enabled
          </span>
          <div className="flex items-center gap-3">
            <button
              onClick={() =>
                setToolsEnabled(
                  effectiveTools.map(t => t.name),
                  true,
                )
              }
              disabled={isRefreshing || isLoadingEnablement || totalToolsCount === 0}
              className="font-medium text-primary hover:underline disabled:opacity-50 disabled:no-underline">
              Enable all
            </button>
            <button
              onClick={() =>
                setToolsEnabled(
                  effectiveTools.map(t => t.name),
                  false,
                )
              }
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
          <Icon name={searchTerm ? 'search' : 'box'} className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
          <p className="text-sm">
            {searchTerm ? 'No tools match your search' : isLoaded ? 'No tools available' : 'Loading tools...'}
          </p>
          <p className="text-xs mt-1">
            {searchTerm ? (
              'Try a different search term'
            ) : isLoaded ? (
              <>
                Check your server connection or{' '}
                <button onClick={onRefresh} className="text-primary hover:underline">
                  refresh
                </button>
              </>
            ) : (
              'Please wait while we connect to the server'
            )}
          </p>
        </div>
      )}

      {!isRefreshing && !isLoadingEnablement && totalToolsCount > 0 && (
        <div className="space-y-2">
          {Object.entries(groupedTools)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([serverName, list]) => {
              const groupEnabledCount = list.filter(t => isToolEnabled(t.originalName || t.name)).length;
              const groupEnabled = groupEnabledCount === list.length;
              const groupExpanded = searchTerm.trim() !== '' || expandedGroups.has(serverName);
              return (
                <div key={serverName} className="border border-border rounded-lg overflow-hidden">
                  <div
                    role="button"
                    tabIndex={0}
                    className="flex items-center gap-2 px-3 py-2 bg-muted cursor-pointer select-none"
                    onClick={() => toggleGroupExpansion(serverName)}
                    onKeyDown={e => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        toggleGroupExpansion(serverName);
                      }
                    }}>
                    <Icon
                      name="chevron-right"
                      size="sm"
                      className={cn('text-muted-foreground transition-transform', groupExpanded && 'rotate-90')}
                    />
                    <input
                      type="checkbox"
                      aria-label={`Enable all tools from ${serverName}`}
                      checked={groupEnabled}
                      ref={el => {
                        if (el) el.indeterminate = groupEnabledCount > 0 && groupEnabledCount < list.length;
                      }}
                      onChange={() => toggleGroup(list)}
                      onClick={e => e.stopPropagation()}
                      className="h-4 w-4 rounded accent-primary"
                    />
                    <span className="text-sm font-medium text-foreground truncate">{serverName}</span>
                    <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                      · {groupEnabledCount}/{list.length}
                    </span>
                    <button
                      type="button"
                      onClick={e => {
                        e.stopPropagation();
                        toggleGroup(list);
                      }}
                      disabled={isRefreshing || isLoadingEnablement}
                      aria-label={`${groupEnabled ? 'Disable' : 'Enable'} all tools in ${serverName}`}
                      className="ml-auto text-xs font-medium text-primary hover:underline shrink-0 disabled:opacity-50 disabled:no-underline">
                      {groupEnabled ? 'Disable all' : 'Enable all'}
                    </button>
                  </div>
                  {groupExpanded && (
                    <div className="bg-card">
                      {list.map(tool => {
                        const toolName = tool.originalName || tool.name;
                        const displayName = tool.displayName || tool.name;
                        const isEnabled = isToolEnabled(toolName);
                        const expanded = expandedTools.has(toolName);
                        return (
                          <div key={toolName} className="border-b border-border last:border-b-0">
                            <div
                              role="button"
                              tabIndex={0}
                              className="flex items-center gap-2 px-3 py-2 cursor-pointer transition-colors duration-150 hover:bg-accent"
                              onClick={() => setExpandedTools(prev => toggleSet(prev, toolName))}
                              onKeyDown={e => {
                                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                  e.preventDefault();
                                  setExpandedTools(prev => toggleSet(prev, toolName));
                                }
                              }}>
                              <Icon
                                name="chevron-right"
                                size="sm"
                                className={cn('text-muted-foreground transition-transform', expanded && 'rotate-90')}
                              />
                              <input
                                type="checkbox"
                                aria-label={`Enable ${displayName}`}
                                checked={isEnabled}
                                onChange={e => {
                                  e.stopPropagation();
                                  setToolsEnabled([toolName], !isEnabled);
                                }}
                                onClick={e => e.stopPropagation()}
                                className="h-4 w-4 rounded accent-primary"
                              />
                              <span className={cn('text-sm', isEnabled ? 'text-foreground' : 'text-muted-foreground')}>
                                {displayName}
                              </span>
                            </div>
                            {expanded && (
                              <div className="px-3 py-2 bg-muted">
                                {tool.description && (
                                  <p className="mb-2 text-xs text-muted-foreground">{tool.description}</p>
                                )}
                                <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                                  Schema
                                </div>
                                <pre className="text-[11px] font-mono p-2 rounded-md max-h-48 overflow-y-auto whitespace-pre-wrap bg-card text-foreground border border-border">
                                  {formatSchema(tool)}
                                </pre>
                              </div>
                            )}
                          </div>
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
