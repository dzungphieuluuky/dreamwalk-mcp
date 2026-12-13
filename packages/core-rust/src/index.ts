import bytes from './wasm.generated';

interface Core {
  memory: WebAssembly.Memory;
  prepare(length: number): number;
  scan_input(mode: number, option: boolean): number;
  output(): number;
  stable_hash(): bigint;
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

let instance: Core | undefined;
function core(): Core {
  if (!instance) {
    const binary = Uint8Array.from(atob(bytes), c => c.charCodeAt(0));
    const module = new WebAssembly.Module(binary);
    instance = new WebAssembly.Instance(module).exports as unknown as Core;
  }
  return instance;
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
  const spans = scan(prepare(text), 0, partial);
  const objects: string[] = [];
  for (let i = 0; i < spans.length; i += 2) objects.push(text.slice(spans[i], spans[i + 1]));
  return objects;
}

export function callGroups(rows: { parsed: { type: string } | null }[]) {
  const wasm = core();
  const start = wasm.prepare(rows.length);
  const input = new Uint16Array(wasm.memory.buffer, start, rows.length);
  for (let i = 0; i < rows.length; i++) {
    const kind = rows[i]!.parsed?.type;
    input[i] = kind === 'function_call_start' ? 1 : kind === 'function_call_end' ? 2 : 0;
  }
  const spans = scan(wasm, 2);
  const groups = [];
  for (let i = 0; i < spans.length; i += 3) {
    groups.push({ start: spans[i]!, end: spans[i + 1]!, complete: spans[i + 2] === 1 });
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

export function stableHash(text: string) {
  return BigInt.asUintN(64, prepare(text).stable_hash()).toString(16).padStart(16, '0');
}

export function autoRun(name: string | null | undefined, execute?: boolean, discovery?: boolean) {
  return !!core().auto_run(
    execute === true,
    discovery === true,
    name === 'get_tool_schema' || name === 'tool_lookup' || name === 'get_tool_result_range' || name === 'batch_call',
  );
}

export function approve(trusted: boolean, allowed?: boolean, readOnly?: boolean, destructive?: boolean) {
  return !!core().approve(trusted === true, allowed === true, readOnly === true, destructive === true);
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
