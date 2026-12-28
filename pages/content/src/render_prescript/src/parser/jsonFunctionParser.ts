import {
  hasEnvelopeCall,
  hasLiteralCommand,
  parseLiteralDirect,
  stripInjectedNoise,
  type ParsedLiteralRecord,
} from './literalCommand';
export {
  detectSplitLiteralBlock,
  hasEnvelopeCall,
  isSessionSentinel,
  reassembleSplitEnvelopeBlock,
} from './literalCommand';
import { callGroups, jsonObjects } from '../../../../../../packages/core-rust/src';
import type { FunctionInfo } from '../core/types';
import { CONFIG } from '../core/config';
import { createLogger } from '@extension/shared/lib/logger';

/**
 * JSON function call line types
 */

const logger = createLogger('parseJSONLine');

interface JSONFunctionLine {
  type: 'function_call_start' | 'description' | 'parameter' | 'function_call_end';
  name?: string;
  call_id?: number | string;
  text?: string;
  key?: string;
  value?: any;
}

/**
 * State for tracking JSON function call parsing
 */
interface JSONFunctionState {
  hasFunctionStart: boolean;
  hasFunctionEnd: boolean;
  functionName: string | null;
  callId: string | null;
  description: string | null;
  parameterCount: number;
}

interface Row {
  raw: string;
  line: string;
  parsed: JSONFunctionLine | null;
  valid: boolean;
}

interface IncrementalParseState {
  format: 'v2' | 'jsonl' | 'unknown';
  lastContent: string;
  cursor: number;
  completedRows: Row[];
  lastRows: Row[];
  functionName: string | null;
  callId: string | null;
  description: string | null;
  params: Record<string, any>;
  error?: string;
  finalError?: boolean;
  groups?: ReturnType<typeof callGroups>;
}

const parseRawRow = (raw: string): Row => {
  const line = raw.includes('\n')
    ? raw
        .split('\n')
        .map(part => part.trim())
        .join(' ')
    : raw;
  try {
    const value = JSON.parse(raw);
    const isParam = value?.type === 'parameter';
    const hasValidParam =
      !isParam ||
      (typeof value.key === 'string' &&
        value.key.length > 0 &&
        Object.prototype.hasOwnProperty.call(value, 'value') &&
        value.value !== undefined);
    return {
      raw,
      line,
      parsed: typeof value?.type === 'string' ? value : null,
      valid: (Array.isArray(value) || !!value?.type) && hasValidParam,
    };
  } catch {
    return { raw, line, parsed: null, valid: false };
  }
};

const rowFromLiteralRecord = (item: ParsedLiteralRecord): Row => {
  let cachedRaw: string | undefined;
  const getRaw = () => (cachedRaw ??= JSON.stringify(item));
  const isParam = item.type === 'parameter';
  const hasValidParam = !isParam || (typeof item.key === 'string' && item.key.length > 0 && item.value !== undefined);
  return {
    get raw() {
      return getRaw();
    },
    get line() {
      return getRaw();
    },
    parsed: item as JSONFunctionLine,
    valid: hasValidParam,
  };
};

// Bounded incremental cursor state for streaming JSONL appends.
// When a chunk extends `lastContent`, only bytes after `cursor` (last complete newline)
// are tokenized and JSON.parse'd, turning O(N^2) streaming parses into O(chunk).
let incrementalState: IncrementalParseState | undefined;
let snapshot:
  | {
      content: string;
      rows: Row[];
      error?: string;
      finalError?: boolean;
      groups?: ReturnType<typeof callGroups>;
    }
  | undefined;

const lastBalancedBoundary = (text: string): number => {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let boundary = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92 /* \ */) {
        escaped = true;
      } else if (ch === 34 /* " */) {
        inString = false;
      }
      continue;
    }
    if (ch === 34 /* " */) {
      inString = true;
    } else if (ch === 123 /* { */ || ch === 91 /* [ */) {
      depth++;
    } else if (ch === 125 /* } */ || ch === 93 /* ] */) {
      if (depth > 0) depth--;
    } else if (ch === 10 /* \n */ && depth === 0) {
      boundary = i + 1;
    }
  }
  return boundary;
};

const applyRowToState = (state: IncrementalParseState, r: Row): void => {
  if (r.parsed?.type === 'function_call_start') {
    state.functionName = r.parsed.name || state.functionName;
    state.callId = r.parsed.call_id?.toString() || state.callId;
  } else if (r.parsed?.type === 'description') {
    state.description = r.parsed.text || state.description;
  } else if (r.parsed?.type === 'parameter' && r.parsed.key) {
    const v = r.parsed.value ?? '';
    state.params[r.parsed.key] = typeof v === 'object' ? structuredClone(v) : v;
  }
};

function rowsFor(content: string): Row[] {
  if (snapshot?.content === content) return snapshot.rows;

  const isLiteral = hasLiteralCommand(content);
  let rows: Row[];
  let error: string | undefined;
  let finalError: boolean | undefined;

  if (isLiteral) {
    const literal = parseLiteralDirect(content);
    rows = literal.items.map(rowFromLiteralRecord);
    error = literal.error ?? undefined;
    finalError = literal.finalError || undefined;
    incrementalState = undefined;
  } else if (
    incrementalState &&
    incrementalState.format === 'jsonl' &&
    content.length > incrementalState.lastContent.length &&
    content.startsWith(incrementalState.lastContent)
  ) {
    // Fast path: chunk appended to previous content. Scan only from cursor onward.
    const state = incrementalState;
    const tail = content.slice(state.cursor);
    const boundary = lastBalancedBoundary(tail);
    const completedRows = state.completedRows;
    if (boundary > 0) {
      const newlyCompleted = tail.slice(0, boundary);
      const newParsed = jsonObjects(newlyCompleted, true).map(parseRawRow);
      for (const r of newParsed) {
        completedRows.push(r);
        applyRowToState(state, r);
      }
      state.cursor += boundary;
    }
    const partialSlice = content.slice(state.cursor);
    const partialRows = partialSlice.length > 0 ? jsonObjects(partialSlice, true).map(parseRawRow) : [];
    rows = partialRows.length > 0 ? completedRows.concat(partialRows) : completedRows;
    state.lastContent = content;
    state.lastRows = rows;
    state.groups = undefined;
  } else {
    const boundary = lastBalancedBoundary(content);
    const completedRows = boundary > 0 ? jsonObjects(content.slice(0, boundary), true).map(parseRawRow) : [];
    const partialSlice = boundary > 0 ? content.slice(boundary) : content;
    const partialRows = partialSlice.length > 0 ? jsonObjects(partialSlice, true).map(parseRawRow) : [];
    rows = partialRows.length > 0 ? completedRows.concat(partialRows) : completedRows;

    const state: IncrementalParseState = {
      format: 'jsonl',
      lastContent: content,
      cursor: boundary,
      completedRows,
      lastRows: rows,
      functionName: null,
      callId: null,
      description: null,
      params: Object.create(null),
    };
    for (const r of completedRows) {
      applyRowToState(state, r);
    }
    incrementalState = state;
  }

  if (!snapshot)
    queueMicrotask(() => {
      snapshot = undefined;
    });
  snapshot = { content, rows, error, finalError };
  return rows;
}

export function literalError(content: string) {
  rowsFor(content);
  return snapshot?.error;
}

export function hasFinalLiteralError(content: string): boolean {
  rowsFor(content);
  return snapshot?.finalError === true;
}

function groupsFor(content: string) {
  const rows = rowsFor(content);
  return (snapshot!.groups ??= callGroups(rows));
}

/**
 * Strip Language tags and prefixes from a line
 * Handles various formats:
 * - Language identifiers: json, jsonl, javascript, typescript, python, etc.
 * - Copy code buttons: "Copy code", "copy", etc.
 * - Combined formats: "jsonCopy code", "javascriptcopy", etc.
 * - Markdown code fence indicators: ```json, ```javascript, etc.
 * - Multiple spaces and case variations
 */
export const stripLanguageTags = (line: string): string => {
  const trimmed = line.trim();

  // First, strip markdown code fence markers (```)
  let cleaned = trimmed.replace(
    /^```\s*(javascript|typescript|markdown|csharp|kotlin|python|jsonl|bash|rust|java|scala|swift|shell|json|text|perl|yaml|toml|html|ruby|cpp|php|lua|css|sql|yml|ini|xml|ts|js|py|sh|md|cs|go|rb|c|r)?\s*/i,
    '',
  );

  // Then strip language tags with optional "copy" or "copy code" suffix
  // Supports: json, jsonCopy, json Copy, json copy code, jsonCopycode, jsonlCopy code, etc.
  // IMPORTANT: Order matters! Longer language names must come first (e.g., jsonl before json)
  cleaned = cleaned.replace(
    /^(javascript|typescript|markdown|csharp|kotlin|python|jsonl|bash|rust|java|scala|swift|shell|json|text|perl|yaml|toml|html|ruby|cpp|php|lua|css|sql|yml|ini|xml|ts|js|py|sh|md|cs|go|rb|c|r)(\s*copy(\s*code)?)?\s*/i,
    '',
  );

  // Strip standalone "copy" or "copy code" buttons that might remain
  cleaned = cleaned.replace(/^[cC]opy(\s+code)?\s*/i, '');

  return cleaned;
};

/**
 * Extract JSON objects/arrays directly from content using bracket matching.
 * Ignores any surrounding text (localized UI labels, language tags, etc.)
 * This is language-agnostic and handles any prefix/suffix around JSON.
 */
export const extractJSONObjects = (content: string): string[] => {
  return rowsFor(content)
    .filter(row => row.valid)
    .map(row => row.raw);
};

/**
 * Extract clean content for display - finds all JSON objects and joins them.
 * Use this to sanitize content that may contain localized UI labels.
 */
export const extractCleanContent = (content: string): string => {
  if (hasLiteralCommand(content)) return content;
  const jsonObjects = extractJSONObjects(content);
  if (jsonObjects.length > 0) {
    return jsonObjects.join('\n');
  }

  // Fallback: if no valid JSON found, return original with basic cleanup
  return content.trim();
};

// The Rust scanner tracks escaping and nesting, so a parameter containing
// "}{", a quoted brace, or a nested object cannot split a call.
export const normalizeJSONLines = (content: string): string[] => {
  const rows = rowsFor(content);
  return rows.length ? rows.map(row => row.line) : content.split(/\r?\n|\u2028|\u2029/);
};

/**
 * Split a block that may contain MULTIPLE function-call groups into one string
 * per group. A segment opens at a `function_call_start` line and closes at the
 * next `function_call_end` (inclusive). A trailing still-open group (streaming)
 * is returned as the last, incomplete segment. Lines before the first start are
 * dropped. Single-group blocks yield a single segment (back-compat).
 */
export const splitJSONFunctionSegments = (content: string): string[] => {
  const rows = rowsFor(content);
  return groupsFor(content).map(({ start, end }) =>
    rows
      .slice(start, end)
      .map(row => row.line)
      .join('\n'),
  );
};

/**
 * Analyze a single function-call segment.
 */
export const analyzeJSONSegment = (
  segment: string,
): { functionName: string | null; callId: string | null; description: string | null; isComplete: boolean } => {
  const info = extractJSONFunctionInfo(segment);
  const group = groupsFor(segment)[0];
  const isComplete = Boolean(group?.complete && !group.hasMalformed && !group.hasDuplicateParam);
  return { functionName: info.functionName, callId: info.callId, description: info.description, isComplete };
};

let codeBlockTextExtractor: ((pre: HTMLElement) => string | null) | null = null;

export function setCodeBlockTextExtractor(fn: ((pre: HTMLElement) => string | null) | null): void {
  codeBlockTextExtractor = fn;
}

// ECMAScript String.prototype.trim() strips U+FEFF (BOM); preserve BOM when trimming block edges.
const trimEdges = (s: string): string => s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');

export function extractSanitizedBlockText(block: HTMLElement): string {
  if (codeBlockTextExtractor) {
    const extracted = codeBlockTextExtractor(block);
    if (extracted !== null && extracted !== undefined) {
      return trimEdges(extracted.replace(/\u200B/g, ''));
    }
  }

  const wrapper = block.closest('.aiModeUiCodeBlock__Container, code-block, div[data-code-block="true"]');
  const rawAttr =
    block.getAttribute('data-raw-code') ||
    block.getAttribute('data-code') ||
    wrapper?.getAttribute('data-raw-code') ||
    wrapper?.getAttribute('data-code');
  if (rawAttr) {
    return trimEdges(rawAttr.replace(/\u200B/g, ''));
  }

  const code = block.querySelector('code:not(.function-block code)');
  const container = code ?? block;
  const text = stripInjectedNoise(container);
  if (!text.includes('\n')) {
    const lines = block.querySelectorAll('code > span.block');
    if (lines.length > 1) {
      return trimEdges(Array.from(lines, line => stripInjectedNoise(line)).join('\n'));
    }
  }
  return trimEdges(text);
}

export function jsonBlockText(block: HTMLElement): string {
  let content = '';
  // Priority 1: Check if this element IS the hidden pre from codemirror-accessor
  // Hidden pre elements have id="cm-hidden-pre-*" or data-cm-source attribute
  const isHiddenPre = block.id?.startsWith('cm-hidden-pre-') || block.hasAttribute('data-cm-source');
  if (isHiddenPre && block.textContent) {
    content = trimEdges(block.textContent.replace(/\u200B/g, ''));
    if (CONFIG.debug) {
      logger.debug('[JSON Parser] Using content from hidden pre element directly');
    }
  }

  // Priority 2: Check for hidden pre element linked to this block
  // This is for Monaco/CodeMirror editors
  if (!content) {
    const cmMonitoredId = block.getAttribute('data-cm-monitored');
    const blockId = block.getAttribute('data-block-id');
    const cmSourceId = block.getAttribute('data-cm-source');
    const sourceId = cmMonitoredId || blockId || cmSourceId;

    if (sourceId) {
      const hiddenPre =
        document.getElementById(`cm-hidden-pre-${sourceId}`) ||
        document.querySelector(`pre[data-cm-source="${sourceId}"]`);
      if (hiddenPre?.textContent) {
        content = trimEdges(hiddenPre.textContent.replace(/\u200B/g, ''));
        if (CONFIG.debug) {
          logger.debug('[JSON Parser] Using clean content from hidden pre:', sourceId);
        }
      }
    }
  }

  if (content) return content;
  return extractSanitizedBlockText(block);
}

/**
 * Check if content contains JSON-style function calls
 * Returns detailed information about the JSON function call state
 */
export const containsJSONFunctionCalls = (block: HTMLElement): FunctionInfo => {
  // Skip if this element is inside a function-block (avoid re-parsing rendered UI)
  if (block.closest('.function-block')) {
    return {
      hasFunctionCalls: false,
      isComplete: false,
      hasInvoke: false,
      hasParameters: false,
      hasClosingTags: false,
      languageTag: null,
      detectedBlockType: null,
      partialTagDetected: false,
    };
  }

  const content = jsonBlockText(block);

  const result: FunctionInfo = {
    hasFunctionCalls: false,
    isComplete: false,
    hasInvoke: false,
    hasParameters: false,
    hasClosingTags: false,
    languageTag: null,
    detectedBlockType: null,
    partialTagDetected: false,
  };

  // Always log for debugging
  if (CONFIG.debug) {
    logger.debug('[JSON Parser] Checking element:', block.tagName, block.className);
    logger.debug('[JSON Parser] Content length:', content.length);
    logger.debug('[JSON Parser] Content preview:', content.substring(0, 200));
  }

  if (hasLiteralCommand(content) && literalError(content)) {
    return { ...result, hasFunctionCalls: true, detectedBlockType: 'json', partialTagDetected: true };
  }

  // Enhanced quick check: must contain JSON-like patterns (lenient for streaming)
  // Handle both single and double quotes for type field
  const hasTypeField = /['"]?type['"]?\s*:/i.test(content) || content.includes('"type"') || content.includes("'type'");

  // Accept partial matches during streaming (e.g., "function_ca" while typing "function_call")
  // Enhanced to handle Unicode word boundaries
  const hasFunctionCall =
    content.includes('function_call') ||
    (hasTypeField && /function_call_\w*/u.test(content)) ||
    (hasTypeField && content.includes('function_ca')) || // Partial match
    (hasTypeField && /function_call_start/u.test(content));

  const hasParameter =
    content.includes('"parameter"') ||
    content.includes("'parameter'") ||
    (hasTypeField && /\bparameter\b/u.test(content));

  // Also check if it looks like start of JSON object with type field
  const looksLikeJSONStart =
    content.includes('{"type"') ||
    content.includes('{ "type"') ||
    content.includes("{'type'") ||
    content.includes("{ 'type'");

  if (CONFIG.debug) {
    logger.debug('[JSON Parser] Pattern check:', {
      hasTypeField,
      hasFunctionCall,
      hasParameter,
      looksLikeJSONStart,
      willProceed: hasTypeField && (hasFunctionCall || hasParameter || looksLikeJSONStart),
    });
  }

  const isEnvelope = hasEnvelopeCall(content);

  // Accept if it looks like JSON function call structure (lenient for streaming) or v2 envelope
  if (!(isEnvelope || (hasTypeField && (hasFunctionCall || hasParameter || looksLikeJSONStart)))) {
    if (CONFIG.debug) {
      logger.debug('[JSON Parser] Quick check failed - not JSON function call');
    }
    return result;
  }

  if (CONFIG.debug) {
    logger.debug('[JSON Parser] Quick check passed - parsing JSON lines');
  }

  const state: JSONFunctionState = {
    hasFunctionStart: false,
    hasFunctionEnd: false,
    functionName: null,
    callId: null,
    description: null,
    parameterCount: 0,
  };

  // Parse line by line - shared normalization (newline / single-line / pretty-printed)
  const lines = rowsFor(content);
  let hasPartialJSON = false;

  for (const { line, parsed } of lines) {
    if (!parsed) {
      // Check if line looks like incomplete JSON
      const trimmed = line.trim();
      if (trimmed.startsWith('{') && !trimmed.endsWith('}')) {
        hasPartialJSON = true;
        if (CONFIG.debug) {
          logger.debug('[JSON Parser] Detected partial JSON line:', trimmed.substring(0, 50));
        }
      }
      continue;
    }

    switch (parsed.type) {
      case 'function_call_start':
        state.hasFunctionStart = true;
        state.functionName = parsed.name || null;
        state.callId = parsed.call_id?.toString() || null;
        break;

      case 'description':
        state.description = parsed.text || null;
        break;

      case 'parameter':
        state.parameterCount++;
        break;

      case 'function_call_end':
        state.hasFunctionEnd = true;
        break;
    }
  }

  // Determine if this is a JSON function call
  // Accept if we found a function start OR if we have partial JSON that looks like a function call
  if (state.hasFunctionStart || (hasPartialJSON && looksLikeJSONStart)) {
    result.hasFunctionCalls = true;
    result.detectedBlockType = 'json';
    result.hasInvoke = state.hasFunctionStart;
    result.hasParameters = state.parameterCount > 0;
    result.hasClosingTags = state.hasFunctionEnd;
    // Multi-group aware: complete only once every started group has closed cleanly
    // without malformed rows or duplicate parameter keys.
    const groups = groupsFor(content);
    result.isComplete =
      state.hasFunctionStart &&
      groups.length > 0 &&
      groups.every(group => group.complete && !group.hasMalformed && !group.hasDuplicateParam);
    result.invokeName = state.functionName || undefined;
    result.textContent = state.description || undefined;
    result.partialTagDetected = hasPartialJSON;
  }

  if (typeof window !== 'undefined' && (window as any).__DEBUG_JSON_PARSER) {
    logger.debug('[JSON Parser] Final result:', {
      hasFunctionCalls: result.hasFunctionCalls,
      detectedBlockType: result.detectedBlockType,
      isComplete: result.isComplete,
      functionName: state.functionName,
      paramCount: state.parameterCount,
      hasEnd: state.hasFunctionEnd,
    });
  }

  return result;
};

/**
 * Extract function name and call_id from JSON function calls (handles partial/streaming content)
 */
export const extractJSONFunctionInfo = (
  content: string,
): {
  functionName: string | null;
  callId: string | null;
  description: string | null;
} => {
  const lines = rowsFor(content);
  let functionName: string | null = null;
  let callId: string | null = null;
  let description: string | null = null;

  for (const { line, parsed } of lines) {
    if (!parsed) {
      const trimmed = line.trim();
      if (trimmed.startsWith('{') && trimmed.includes('"type"') && trimmed.includes('function_call_start')) {
        // Try to extract name from partial JSON
        const nameMatch = trimmed.match(/"name"\s*:\s*"([^"]+)"/);
        if (nameMatch?.[1]) {
          functionName = nameMatch[1];
        }
        const callIdMatch = trimmed.match(/"call_id"\s*:\s*(\d+|"[^"]+")/);
        if (callIdMatch?.[1]) {
          callId = callIdMatch[1].replace(/"/g, '');
        }
      } else if (trimmed.startsWith('@@DW_CALL')) {
        const toolMatch = trimmed.match(/"tool"\s*:\s*"([^"]+)"/);
        if (toolMatch?.[1]) {
          functionName = toolMatch[1];
        }
        const idMatch = trimmed.match(/"id"\s*:\s*(\d+|"[^"]+")/);
        if (idMatch?.[1]) {
          callId = idMatch[1].replace(/"/g, '');
        }
      }
      continue;
    }

    if (parsed.type === 'function_call_start') {
      functionName = parsed.name || null;
      callId = parsed.call_id?.toString() || null;
    } else if (parsed.type === 'description') {
      description = parsed.text || null;
    }

    // Early exit once we have all info
    if (functionName && callId && description) {
      break;
    }
  }

  return { functionName, callId, description };
};

/**
 * Extract parameters from JSON function calls
 */
export const extractJSONParameters = (content: string): Record<string, any> => {
  const parameters: Record<string, any> = Object.create(null);

  if (!content || typeof content !== 'string') {
    if (CONFIG.debug) {
      logger.debug('[JSON Parser] extractJSONParameters: Invalid content');
    }
    return {};
  }

  const lines = rowsFor(content);

  let partial = '';
  for (const { line, parsed } of lines) {
    if (!parsed) {
      partial = line;
      continue;
    }

    if (parsed.type === 'parameter' && parsed.key) {
      const value = parsed.value ?? '';
      parameters[parsed.key] = typeof value === 'object' ? structuredClone(value) : value;
    }
  }

  // Second pass: Fallback regex extraction for incomplete/streaming parameter lines
  // This handles cases where parameter values are long and arrive in chunks
  // Pattern matches: {"type": "parameter", "key": "keyname", "value": "partial content...
  // Even if the closing quote and brace are missing (streaming incomplete JSON)
  // Note: No trailing quote required - matches partial values during streaming
  const parameterPattern = /"type"\s*:\s*"parameter"[^}]*"key"\s*:\s*"([^"]+)"[^}]*"value"\s*:\s*"((?:[^"\\]|\\.)*)/g;

  let match;
  while ((match = parameterPattern.exec(partial)) !== null) {
    const key = match[1];
    const value = match[2];
    if (!key || value === undefined) continue;

    // Only use regex-extracted value if we don't already have this parameter
    // (prefer complete values from successfully parsed JSON lines)
    if (!Object.hasOwn(parameters, key)) {
      // Unescape the value (handle \n, \t, \", etc.)
      const unescapedValue = value
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\r/g, '\r')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');

      parameters[key] = unescapedValue;

      if (CONFIG.debug) {
        logger.debug(`Extracted partial parameter via regex: ${key} (${unescapedValue.length} chars)`);
      }
    }
  }

  if (CONFIG.debug && Object.keys(parameters).length > 0) {
    logger.debug('[JSON Parser] extractJSONParameters result:', Object.keys(parameters));
  }

  return { ...parameters };
};

/**
 * Check if JSON function call is streaming (incomplete)
 */
export const isJSONFunctionStreaming = (content: string): boolean => {
  if (hasFinalLiteralError(content)) return false;
  return !!literalError(content) || groupsFor(content).some(group => !group.complete);
};
