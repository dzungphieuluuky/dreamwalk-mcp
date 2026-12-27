import { getPreviousExecution, getPreviousExecutionLegacy } from '../mcpexecute/storage';

export const MAX_RENDERED_FUNCTION_BLOCKS = 40;

export const processedElements = new WeakSet<HTMLElement>();
export const renderedFunctionBlocks = new Map<string, HTMLDivElement>();

export const pruneDetachedFunctionBlocks = (): number => {
  let pruned = 0;
  for (const [blockId, el] of renderedFunctionBlocks) {
    if (!el.isConnected) {
      (el as HTMLDivElement & { _mcpSource?: HTMLElement })._mcpSource = undefined;
      renderedFunctionBlocks.delete(blockId);
      pruned++;
    }
  }
  return pruned;
};

/** Prune detached entries when the cache grows past the bounded cap. */
export const enforceRenderedFunctionBlockCap = (limit = MAX_RENDERED_FUNCTION_BLOCKS): number => {
  if (renderedFunctionBlocks.size <= limit) return 0;
  return pruneDetachedFunctionBlocks();
};

export interface ExecutionTracker {
  attempts: Map<string, number>;
  executed: Set<string>;
  executedFunctions: Set<string>;
  isFunctionExecuted(callId: string, contentSignature: string, functionName?: string): boolean;
  markFunctionExecuted(callId: string, contentSignature: string, functionName?: string): void;
  unmarkFunctionExecuted(callId: string, contentSignature: string, functionName?: string): void;
  isBlockExecuted(blockId: string): boolean;
  markBlockExecuted(blockId: string): void;
  unmarkBlockExecuted(blockId: string): void;
  getAttempts(blockId: string): number;
  incrementAttempts(blockId: string): number;
  cleanupBlock(blockId: string): void;
}

export const executionTracker: ExecutionTracker = {
  attempts: new Map(),
  executed: new Set(),
  executedFunctions: new Set(),

  isFunctionExecuted(callId, contentSignature, functionName) {
    let fn = functionName;
    if (fn === undefined || fn === null) {
      for (const key of this.executedFunctions) {
        const parts = key.split(':');
        if (parts.length === 3 && parts[1] === callId && parts[2] === contentSignature) {
          fn = parts[0];
          break;
        }
      }
    }
    if (typeof fn === 'string') {
      return (
        this.executedFunctions.has(`${fn}:${callId}:${contentSignature}`) ||
        getPreviousExecution(fn, callId, contentSignature) !== null
      );
    }
    return (
      this.executedFunctions.has(`${callId}:${contentSignature}`) ||
      this.executedFunctions.has(`:${callId}:${contentSignature}`) ||
      getPreviousExecutionLegacy(callId, contentSignature) !== null
    );
  },
  markFunctionExecuted(callId, sig, fn) {
    this.executedFunctions.add(fn ? `${fn}:${callId}:${sig}` : `${callId}:${sig}`);
  },
  unmarkFunctionExecuted(callId, sig, fn) {
    this.executedFunctions.delete(fn ? `${fn}:${callId}:${sig}` : `${callId}:${sig}`);
  },
  isBlockExecuted(blockId) {
    return this.executed.has(blockId);
  },
  markBlockExecuted(blockId) {
    this.executed.add(blockId);
  },
  unmarkBlockExecuted(blockId) {
    this.executed.delete(blockId);
  },
  getAttempts(blockId) {
    return this.attempts.get(blockId) || 0;
  },
  incrementAttempts(blockId) {
    const n = this.getAttempts(blockId) + 1;
    this.attempts.set(blockId, n);
    return n;
  },
  cleanupBlock(blockId) {
    this.attempts.delete(blockId);
  },
};
