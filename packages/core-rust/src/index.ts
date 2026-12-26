import * as restricted from './restricted';
import bytes from './wasm.generated';

interface Core {
  memory: WebAssembly.Memory;
  prepare(length: number): number;
  scan_input(mode: number, option: boolean): number;
  output(): number;
  stable_hash(): bigint;
  tool_hash(): bigint;
  parameter_end(start: number, inInvoke: boolean): number;
  lcs(split: number): number;
  auto_run(execute: boolean, discovery: boolean, meta: boolean): number;
  approve(trusted: boolean, allowlisted: boolean, readOnly: boolean, destructive: boolean): number;
  submission(
    enabled: boolean,
    interrupted: boolean,
    busy: boolean,
    complete: boolean,
    ready: boolean,
    quietRemaining: number,
    waitingMs: number,
    readyMs: number,
    delayMs: number,
  ): number;
}

const WASM_MIN_CHARS = 16_384;
const WASM_MIN_ROWS = 256;

let instance: Core | undefined;
let blocked: WebAssembly.CompileError | undefined;
export function isWasmLoaded(): boolean {
  return instance !== undefined;
}
function optionalCore() {
  if (blocked) return undefined;
  if (!instance) {
    const binary = Uint8Array.from(atob(bytes), c => c.charCodeAt(0));
    try {
      const module = new WebAssembly.Module(binary);
      instance = new WebAssembly.Instance(module).exports as unknown as Core;
    } catch (error) {
      if (!(error instanceof WebAssembly.CompileError)) throw error;
      blocked = error;
    }
  }
  return instance;
}

function core(): Core {
  const wasm = optionalCore();
  if (!wasm) throw blocked;
  return wasm;
}

function prepare(text: string) {
  const wasm = core();
  const start = wasm.prepare(text.length);
  // prepare and scan_input can each grow memory. Always take a fresh view afterwards.
  const input = new Uint16Array(wasm.memory.buffer, start, text.length);
  for (let i = 0; i < text.length; i++) input[i] = text.charCodeAt(i);
  return wasm;
}

// The returned view is valid only until the next call into the parser.
function scan(wasm: Core, mode: number, option = false) {
  const count = wasm.scan_input(mode, option);
  return new Uint32Array(wasm.memory.buffer, wasm.output(), count);
}

export function jsonObjects(text: string, partial = false): string[] {
  if (text.length < WASM_MIN_CHARS || !optionalCore()) return restricted.jsonObjects(text, partial);
  const spans = scan(prepare(text), 0, partial);
  const objects: string[] = [];
  for (let i = 0; i < spans.length; i += 2) objects.push(text.slice(spans[i], spans[i + 1]));
  return objects;
}

export interface CallGroup {
  start: number;
  end: number;
  complete: boolean;
  hasMalformed?: boolean;
  hasDuplicateParam?: boolean;
}

export function callGroups(
  rows: { parsed: { type: string; call_id?: number | string; key?: string } | null; valid?: boolean }[],
): CallGroup[] {
  const wasm = rows.length >= WASM_MIN_ROWS ? optionalCore() : undefined;
  const start = wasm?.prepare(rows.length);
  const input = wasm ? new Uint16Array(wasm.memory.buffer, start, rows.length) : new Uint16Array(rows.length);

  // Enforce call_id pairing: a function_call_end only closes the open group if its call_id
  // matches the open function_call_start's call_id (or if either omits call_id).
  let openCallId: string | null = null;
  let hasOpen = false;
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i]!.parsed;
    const kind = p?.type;
    if (kind === 'function_call_start') {
      hasOpen = true;
      openCallId = p?.call_id !== undefined ? String(p.call_id) : null;
      input[i] = 1;
    } else if (kind === 'function_call_end') {
      const endId = p?.call_id !== undefined ? String(p.call_id) : null;
      if (hasOpen && ((openCallId === null && endId === null) || (openCallId !== null && endId === openCallId))) {
        input[i] = 2;
        hasOpen = false;
        openCallId = null;
      } else {
        input[i] = 0;
      }
    } else {
      input[i] = 0;
    }
  }

  const spans = wasm ? scan(wasm, 2) : restricted.groups(input);
  const groups: CallGroup[] = [];
  for (let i = 0; i < spans.length; i += 3) {
    const gStart = spans[i]!;
    const gEnd = spans[i + 1]!;
    let hasMalformed = false;
    let hasDuplicateParam = false;
    const seenKeys = new Set<string>();
    for (let j = gStart; j < gEnd; j++) {
      const row = rows[j];
      if (!row || row.valid === false) hasMalformed = true;
      if (row?.parsed?.type === 'parameter' && typeof row.parsed.key === 'string') {
        if (seenKeys.has(row.parsed.key)) hasDuplicateParam = true;
        seenKeys.add(row.parsed.key);
      }
    }
    groups.push({ start: gStart, end: gEnd, complete: spans[i + 2] === 1, hasMalformed, hasDuplicateParam });
  }
  return groups;
}

export interface ParsedCall {
  id: string;
  tool: string;
  status: 'streaming' | 'complete' | 'malformed';
  args?: Record<string, unknown>;
}

export function parseTurnCalls(text: string, options: { includeFenced?: boolean } = {}): ParsedCall[] {
  if (!text.includes('<mcp_call')) return [];
  const spans = scan(prepare(text), 1, options.includeFenced === true);
  const calls: ParsedCall[] = [];
  for (let i = 0; i < spans.length; i += 7) {
    const id = text.slice(spans[i], spans[i + 1]);
    const tool = text.slice(spans[i + 2], spans[i + 3]);
    const status = spans[i + 6];
    if (status === 1) {
      // Keep the browser's JSON semantics for numbers, Unicode and object keys.
      try {
        const args = JSON.parse(text.slice(spans[i + 4], spans[i + 5]));
        if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
          calls.push({ id, tool, status: 'complete', args });
          continue;
        }
      } catch {
        /* invalid JSON is never executable */
      }
    }
    calls.push({ id, tool, status: status === 0 ? 'streaming' : 'malformed' });
  }
  return calls;
}

// Use synchronously before another parser or hash overwrites the shared input.
export function parameterScanner(text: string, inInvoke: boolean) {
  if (text.length < WASM_MIN_CHARS || !optionalCore()) return restricted.parameterScanner(text, inInvoke);
  const wasm = prepare(text);
  return (start: number) => wasm.parameter_end(start, inInvoke);
}

export function toolHash(text: string) {
  if (text.length < WASM_MIN_CHARS || !optionalCore()) return restricted.toolHash(text);
  return BigInt.asUintN(64, prepare(text).tool_hash()).toString(16).padStart(16, '0');
}

export function lcsTable(oldLines: string[], newLines: string[]) {
  const wasm = optionalCore();
  if (!wasm) return undefined;
  // The cell limit bounds the shorter side to 499 IDs. Zero never matches that side.
  const ids = new Map<string, number>();
  const shorter = oldLines.length <= newLines.length ? oldLines : newLines;
  shorter.forEach((line, index) => ids.set(line, index + 1));
  const length = oldLines.length + newLines.length;
  const start = wasm.prepare(length);
  const input = new Uint16Array(wasm.memory.buffer, start, length);
  let offset = 0;
  for (const line of oldLines) input[offset++] = ids.get(line) ?? 0;
  for (const line of newLines) input[offset++] = ids.get(line) ?? 0;
  const count = wasm.lcs(oldLines.length);
  return new Uint32Array(wasm.memory.buffer, wasm.output(), count);
}

export function stableHash(text: string) {
  return BigInt.asUintN(64, prepare(text).stable_hash()).toString(16).padStart(16, '0');
}

export function autoRun(name: string | null | undefined, execute?: boolean, discovery?: boolean) {
  const meta = name === 'get_tool_schema' || name === 'tool_lookup' || name === 'get_tool_result_range';
  const wasm = optionalCore();
  return wasm
    ? !!wasm.auto_run(execute === true, discovery === true, meta)
    : restricted.autoRun(execute === true, discovery === true, meta);
}

export function approve(trusted: boolean, allowed?: boolean, readOnly?: boolean, destructive?: boolean) {
  const wasm = optionalCore();
  return wasm
    ? !!wasm.approve(trusted === true, allowed === true, readOnly === true, destructive === true)
    : restricted.approve(trusted === true, allowed === true, readOnly === true, destructive === true);
}

export const RESET = -1;
export const EXPIRED = -2;
export const CANCELLED = -3;

export interface SubmissionState {
  readySince?: number;
  waitingSince?: number;
}

export function submissionStep(
  state: SubmissionState,
  snapshot: {
    enabled: boolean;
    interrupted: boolean;
    busy: boolean;
    complete: boolean;
    ready: boolean;
    quietRemaining?: number;
    delayMs: number;
  },
  now = performance.now(),
) {
  const { enabled, interrupted, busy, complete, ready, quietRemaining = 0, delayMs } = snapshot;
  const wait = core().submission(
    enabled,
    interrupted,
    busy,
    complete,
    ready,
    quietRemaining,
    now - (state.waitingSince ?? now),
    now - (state.readySince ?? now),
    delayMs,
  );
  state.waitingSince = wait === RESET && !busy && complete ? (state.waitingSince ?? now) : undefined;
  state.readySince = wait >= 0 && quietRemaining <= 0 ? (state.readySince ?? now) : undefined;
  return wait;
}
