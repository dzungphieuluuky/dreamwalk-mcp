import { isLocalBrowserTool } from './tool-identity';

const DEFAULT_READ_MAX_LINES = 250;
const DEFAULT_MAX_CONCURRENCY = 4;

const META_TOOL_NAMES: ReadonlySet<string> = new Set([
  'tool_lookup',
  'get_tool_schema',
  'get_tool_result_range',
  'batch_call',
]);

const CONCURRENT_META_TOOLS: ReadonlySet<string> = new Set(['tool_lookup', 'get_tool_schema', 'get_tool_result_range']);

const CONCURRENT_BROWSER_TOOLS: ReadonlySet<string> = new Set([
  'browser_list_tabs',
  'browser_read_tab',
  'browser_snapshot_tab',
  'browser_get_selection',
]);

const TAB_LANE_BROWSER_TOOLS: ReadonlySet<string> = new Set([
  'browser_read_tab',
  'browser_snapshot_tab',
  'browser_get_selection',
]);

export interface CoalesceToolInfo {
  name?: string;
  providerId?: string;
  isConcurrencySafe?: boolean;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
  input_schema?: unknown;
  inputSchema?: unknown;
  schema?: unknown;
}

export interface CoalesceCallItem {
  index: number;
  toolName: string;
  args: Record<string, unknown>;
  toolInfo?: CoalesceToolInfo;
  invalidError?: string;
}

export interface ExecutionWave {
  kind: 'concurrent' | 'serial';
  items: CoalesceCallItem[];
}

export interface ReadMergeGroup {
  key: string;
  start: number;
  end: number;
  items: CoalesceCallItem[];
}

export interface CoalescedCallOutcome {
  index: number;
  toolName: string;
  result?: any;
  error?: unknown;
  isError?: boolean;
  coalesced?: 'deduped' | 'merged_read';
}

export interface ExecuteWavesOptions {
  maxConcurrency?: number;
  remoteMaxConcurrency?: number;
  defaultMaxLines?: number;
  executor: (item: CoalesceCallItem, callId?: string) => Promise<any>;
  parentCallId?: string;
  signal?: AbortSignal;
}

export interface SlicedReadResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: {
    path: string;
    snapshot?: string;
    start: number;
    end: number;
    totalLines: number;
    lines: string[];
    truncated: boolean;
    exceedsLength?: boolean;
  };
}

export function isRemoteMcpTool(toolName: string): boolean {
  return !META_TOOL_NAMES.has(toolName) && !isLocalBrowserTool(toolName);
}

export function isCallConcurrencySafe(
  toolName: string,
  _args?: Record<string, unknown>,
  toolInfo?: CoalesceToolInfo,
): boolean {
  if (toolInfo?.annotations?.destructiveHint === true) return false;
  if (typeof toolInfo?.isConcurrencySafe === 'boolean') return toolInfo.isConcurrencySafe;
  if (CONCURRENT_META_TOOLS.has(toolName)) return true;
  if (CONCURRENT_BROWSER_TOOLS.has(toolName)) return true;
  if (toolName === 'batch_call' || isLocalBrowserTool(toolName)) return false;
  if (toolName === 'dreamwalk.read' || toolName === 'dreamwalk.search') return true;
  if (toolInfo?.providerId === 'dreamwalk' && (toolName === 'read' || toolName === 'search')) return true;
  return false;
}

export function resourceLaneKey(toolName: string, args?: Record<string, unknown>): string | null {
  if (!TAB_LANE_BROWSER_TOOLS.has(toolName)) return null;
  const tabId = args?.tabId;
  if (tabId === undefined || tabId === null || tabId === '') return 'browser-tab:active';
  return `browser-tab:${String(tabId)}`;
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (t === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  if (t !== 'object') return 'null';

  const obj = value as object;
  if (seen.has(obj)) return '"[Circular]"';
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map(item => (item === undefined ? 'null' : canonicalizeValue(item, seen))).join(',')}]`;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter(k => rec[k] !== undefined)
      .sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeValue(rec[k], seen)}`).join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

export function canonicalCallKey(toolName: string, args: Record<string, unknown>): string {
  return `${JSON.stringify(toolName)}:${canonicalizeValue(args ?? {}, new WeakSet())}`;
}

export function planExecutionWaves(items: readonly CoalesceCallItem[]): ExecutionWave[] {
  const waves: ExecutionWave[] = [];
  let current: CoalesceCallItem[] = [];

  for (const item of items) {
    const canRunConcurrently = !item.invalidError && isCallConcurrencySafe(item.toolName, item.args, item.toolInfo);
    if (canRunConcurrently) {
      current.push(item);
      continue;
    }
    if (current.length > 0) {
      waves.push({ kind: 'concurrent', items: current });
      current = [];
    }
    waves.push({ kind: 'serial', items: [item] });
  }

  if (current.length > 0) {
    waves.push({ kind: 'concurrent', items: current });
  }

  return waves;
}

function isDreamwalkRead(item: CoalesceCallItem): boolean {
  return item.toolName === 'dreamwalk.read' || (item.toolInfo?.providerId === 'dreamwalk' && item.toolName === 'read');
}

const READ_RANGE_KEYS = new Set(['path', 'start', 'end', 'hashline', 'max_bytes']);

function parseReadDescriptor(
  item: CoalesceCallItem,
  defaultMaxLines: number,
): { compatKey: string; start: number; end: number } | null {
  if (item.invalidError || !isDreamwalkRead(item)) return null;
  const args = item.args ?? {};
  const path = typeof args.path === 'string' ? args.path : '';
  if (!path) return null;

  for (const key of Object.keys(args)) {
    if (args[key] !== undefined && !READ_RANGE_KEYS.has(key)) return null;
  }

  let start = 1;
  if (args.start !== undefined) {
    if (typeof args.start !== 'number' || !Number.isInteger(args.start) || args.start < 1) return null;
    start = args.start;
  }

  let end = start + defaultMaxLines - 1;
  if (args.end !== undefined) {
    if (typeof args.end !== 'number' || !Number.isInteger(args.end) || args.end < 1) return null;
    end = args.end;
  }
  if (end < start) return null;

  const hashline = Boolean(args.hashline);
  const maxBytes = args.max_bytes === undefined ? null : args.max_bytes;
  if (maxBytes !== null && (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes < 1)) {
    return null;
  }

  const compatKey = JSON.stringify([item.toolName, path, hashline, maxBytes]);
  return { compatKey, start, end };
}

export function coalesceReadRanges(
  items: readonly CoalesceCallItem[],
  defaultMaxLines = DEFAULT_READ_MAX_LINES,
): ReadMergeGroup[] {
  const buckets = new Map<string, Array<{ item: CoalesceCallItem; start: number; end: number }>>();

  for (const item of items) {
    const desc = parseReadDescriptor(item, defaultMaxLines);
    if (!desc) continue;
    let bucket = buckets.get(desc.compatKey);
    if (!bucket) {
      bucket = [];
      buckets.set(desc.compatKey, bucket);
    }
    bucket.push({ item, start: desc.start, end: desc.end });
  }

  const groups: ReadMergeGroup[] = [];
  for (const [key, entries] of buckets) {
    entries.sort((a, b) => a.start - b.start || a.end - b.end || a.item.index - b.item.index);
    let curStart = entries[0]!.start;
    let curEnd = entries[0]!.end;
    let curItems: CoalesceCallItem[] = [entries[0]!.item];

    for (let i = 1; i < entries.length; i++) {
      const next = entries[i]!;
      const mergedEnd = Math.max(curEnd, next.end);
      if (next.start <= curEnd + 1 && mergedEnd - curStart + 1 <= defaultMaxLines) {
        curEnd = mergedEnd;
        curItems.push(next.item);
      } else {
        curItems.sort((a, b) => a.index - b.index);
        groups.push({ key, start: curStart, end: curEnd, items: curItems });
        curStart = next.start;
        curEnd = next.end;
        curItems = [next.item];
      }
    }

    curItems.sort((a, b) => a.index - b.index);
    groups.push({ key, start: curStart, end: curEnd, items: curItems });
  }

  return groups;
}

export function sliceMergedReadResult(
  mergedResult: unknown,
  origStart: number,
  origEnd: number,
): SlicedReadResult | null {
  if (!mergedResult || typeof mergedResult !== 'object') return null;
  const res = mergedResult as Record<string, unknown>;
  if (res.isError === true) return null;

  const sc = res.structuredContent;
  if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return null;
  const data = sc as Record<string, unknown>;
  if (data.truncated === true) return null;

  const path = data.path;
  const totalLines = data.totalLines;
  const start = data.start;
  const end = data.end;
  const lines = data.lines;

  if (
    typeof path !== 'string' ||
    typeof totalLines !== 'number' ||
    !Number.isInteger(totalLines) ||
    totalLines < 0 ||
    typeof start !== 'number' ||
    !Number.isInteger(start) ||
    typeof end !== 'number' ||
    !Number.isInteger(end) ||
    !Array.isArray(lines) ||
    !lines.every(line => typeof line === 'string')
  ) {
    return null;
  }

  const snapshot = typeof data.snapshot === 'string' ? data.snapshot : undefined;
  const label = snapshot ? `${path}#${snapshot}` : path;

  if (totalLines === 0) {
    return {
      content: [{ type: 'text', text: `[${label} · lines 0-0 of 0]\n` }],
      structuredContent: {
        path,
        ...(snapshot ? { snapshot } : {}),
        start: 0,
        end: 0,
        totalLines: 0,
        lines: [],
        truncated: false,
      },
    };
  }

  if (origStart > totalLines) {
    return {
      content: [
        {
          type: 'text',
          text: `[${label} · lines ${origStart}-${origStart} of ${totalLines}]\n(start exceeds file length)`,
        },
      ],
      structuredContent: {
        path,
        ...(snapshot ? { snapshot } : {}),
        start: origStart,
        end: origStart,
        totalLines,
        lines: [],
        truncated: false,
        exceedsLength: true,
      },
    };
  }

  const effectiveEnd = Math.min(origEnd, totalLines);
  if (origStart < 1 || effectiveEnd < origStart) return null;
  if (start > origStart || end < effectiveEnd) return null;

  const from = origStart - start;
  const to = effectiveEnd - start + 1;
  if (from < 0 || to > lines.length || to < from) return null;

  const slicedLines = (lines as string[]).slice(from, to);
  if (slicedLines.length !== effectiveEnd - origStart + 1) return null;

  return {
    content: [
      {
        type: 'text',
        text: `[${label} · lines ${origStart}-${effectiveEnd} of ${totalLines}]\n${slicedLines.join('\n')}`,
      },
    ],
    structuredContent: {
      path,
      ...(snapshot ? { snapshot } : {}),
      start: origStart,
      end: effectiveEnd,
      totalLines,
      lines: slicedLines,
      truncated: false,
    },
  };
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active < this.max) {
      this.active++;
    } else {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}

export async function executeCoalescedWaves(
  items: readonly CoalesceCallItem[],
  opts: ExecuteWavesOptions,
): Promise<CoalescedCallOutcome[]> {
  const maxConcurrency = Math.max(1, Math.floor(opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
  const remoteMaxConcurrency = Math.max(1, Math.floor(opts.remoteMaxConcurrency ?? maxConcurrency));
  const defaultMaxLines = opts.defaultMaxLines ?? DEFAULT_READ_MAX_LINES;
  const globalSem = new Semaphore(maxConcurrency);
  const remoteSem = new Semaphore(remoteMaxConcurrency);
  const outcomes: CoalescedCallOutcome[] = [];

  const childCallId = (index: number): string | undefined =>
    opts.parentCallId ? `${opts.parentCallId}:sub:${index}` : undefined;

  const runExecutor = async (item: CoalesceCallItem, callIdOverride?: string): Promise<CoalescedCallOutcome> => {
    try {
      if (opts.signal?.aborted) throw abortErr();
      const result = await opts.executor(item, callIdOverride ?? childCallId(item.index));
      return {
        index: item.index,
        toolName: item.toolName,
        result,
        isError: result?.isError === true,
      };
    } catch (error) {
      return {
        index: item.index,
        toolName: item.toolName,
        error,
        isError: true,
      };
    }
  };

  const waves = planExecutionWaves(items);

  const abortErr = () => {
    const e = new Error('Batch call cancelled');
    e.name = 'AbortError';
    return e;
  };
  for (const wave of waves) {
    if (opts.signal?.aborted) {
      for (const item of wave.items) {
        outcomes.push({ index: item.index, toolName: item.toolName, error: abortErr(), isError: true });
      }
      continue;
    }
    if (wave.kind === 'serial') {
      for (const item of wave.items) {
        if (item.invalidError) {
          outcomes.push({
            index: item.index,
            toolName: item.toolName,
            error: item.invalidError,
            isError: true,
          });
        } else {
          outcomes.push(await runExecutor(item));
        }
      }
      continue;
    }

    // 1. Exact-duplicate dedup within the concurrent wave (never across write barriers).
    const keyToRep = new Map<string, CoalesceCallItem>();
    const repToDups = new Map<number, CoalesceCallItem[]>();
    const uniqueItems: CoalesceCallItem[] = [];

    for (const item of wave.items) {
      const key = canonicalCallKey(item.toolName, item.args);
      const rep = keyToRep.get(key);
      if (rep) {
        let dups = repToDups.get(rep.index);
        if (!dups) {
          dups = [];
          repToDups.set(rep.index, dups);
        }
        dups.push(item);
      } else {
        keyToRep.set(key, item);
        uniqueItems.push(item);
      }
    }

    const emitWithDups = (repOutcome: CoalescedCallOutcome) => {
      outcomes.push(repOutcome);
      const dups = repToDups.get(repOutcome.index);
      if (!dups) return;
      for (const dup of dups) {
        outcomes.push({
          index: dup.index,
          toolName: dup.toolName,
          result: repOutcome.result,
          error: repOutcome.error,
          isError: repOutcome.isError,
          coalesced: 'deduped',
        });
      }
    };

    // 2. Same-file dreamwalk.read range coalescing on unique representatives.
    const mergeGroups = coalesceReadRanges(uniqueItems, defaultMaxLines).filter(g => g.items.length >= 2);
    const mergedIndices = new Set<number>();
    for (const group of mergeGroups) {
      for (const member of group.items) mergedIndices.add(member.index);
    }

    // Strict lock ordering prevents deadlocks: lane -> remote semaphore -> global semaphore.
    const laneTails = new Map<string, Promise<void>>();
    const schedule = <T>(toolName: string, laneKey: string | null, fn: () => Promise<T>): Promise<T> => {
      const runWithSems = (): Promise<T> =>
        isRemoteMcpTool(toolName) ? remoteSem.run(() => globalSem.run(fn)) : globalSem.run(fn);

      if (!laneKey) return runWithSems();
      const prev = laneTails.get(laneKey);
      const task = prev ? prev.then(runWithSems, runWithSems) : runWithSems();
      const settled = task.then(
        () => {},
        () => {},
      );
      laneTails.set(laneKey, settled);
      void settled.finally(() => {
        if (laneTails.get(laneKey) === settled) laneTails.delete(laneKey);
      });
      return task;
    };

    const tasks: Array<Promise<void>> = [];

    for (const group of mergeGroups) {
      const first = group.items[0]!;
      const mergedItem: CoalesceCallItem = {
        ...first,
        args: { ...first.args, start: group.start, end: group.end },
      };

      const task = schedule(first.toolName, null, async () => {
        const mergedCallId = opts.parentCallId ? `${opts.parentCallId}:sub:${first.index}:merged` : undefined;
        const mergedOutcome = await runExecutor(mergedItem, mergedCallId);
        const sliced: Array<{ item: CoalesceCallItem; result: SlicedReadResult }> = [];
        let canUseMerged = !mergedOutcome.isError && mergedOutcome.result !== undefined;

        if (canUseMerged) {
          for (const member of group.items) {
            const desc = parseReadDescriptor(member, defaultMaxLines);
            const slice = desc ? sliceMergedReadResult(mergedOutcome.result, desc.start, desc.end) : null;
            if (!slice) {
              canUseMerged = false;
              break;
            }
            sliced.push({ item: member, result: slice });
          }
        }

        if (canUseMerged) {
          for (const entry of sliced) {
            emitWithDups({
              index: entry.item.index,
              toolName: entry.item.toolName,
              result: entry.result,
              isError: false,
              coalesced: 'merged_read',
            });
          }
          return;
        }

        // Transparent fallback to individual reads (deduping identical fallback keys).
        const fallbackCache = new Map<string, CoalescedCallOutcome>();
        for (const member of group.items) {
          const fk = canonicalCallKey(member.toolName, member.args);
          const cached = fallbackCache.get(fk);
          if (cached) {
            emitWithDups({
              index: member.index,
              toolName: member.toolName,
              result: cached.result,
              error: cached.error,
              isError: cached.isError,
              coalesced: 'deduped',
            });
          } else {
            const individual = await runExecutor(member);
            fallbackCache.set(fk, individual);
            emitWithDups(individual);
          }
        }
      });

      tasks.push(task);
    }

    for (const item of uniqueItems) {
      if (mergedIndices.has(item.index)) continue;
      const laneKey = resourceLaneKey(item.toolName, item.args);
      tasks.push(
        schedule(item.toolName, laneKey, async () => {
          emitWithDups(await runExecutor(item));
        }),
      );
    }

    await Promise.all(tasks);
  }

  outcomes.sort((a, b) => a.index - b.index);
  return outcomes;
}
