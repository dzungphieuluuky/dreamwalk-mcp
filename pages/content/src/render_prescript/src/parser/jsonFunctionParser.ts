import { CONFIG } from '../core/config';
import type { FunctionInfo } from '../core/types';
import {
  detectSplitLiteralBlock,
  hasEnvelopeCall,
  parseLiteralDirect,
  reassembleSplitEnvelopeBlock,
  stripInjectedNoise,
} from './literalCommand';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('EnvelopeParser');

export { detectSplitLiteralBlock, hasEnvelopeCall, reassembleSplitEnvelopeBlock };

// Bounded 8-entry exact-string LRU memo so multi-getter cycles parse each block once.
const PARSE_CACHE_LIMIT = 8;
type ParsedLiteral = ReturnType<typeof parseLiteralDirect>;
const parseCache = new Map<string, ParsedLiteral>();

function parseCached(content: string): ParsedLiteral {
  const hit = parseCache.get(content);
  if (hit !== undefined) {
    parseCache.delete(content);
    parseCache.set(content, hit);
    return hit;
  }
  const parsed = parseLiteralDirect(content);
  parseCache.set(content, parsed);
  if (parseCache.size > PARSE_CACHE_LIMIT) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== undefined) parseCache.delete(oldest);
  }
  return parsed;
}

const stripZwsp = (s: string): string => (s.includes('\u200B') ? s.replace(/\u200B/g, '') : s);

export function literalError(content: string, element?: Element): string | undefined {
  if (!hasEnvelopeCall(content)) return undefined;
  const parsed = parseCached(content);
  if (!parsed.error) return undefined;
  if (parsed.missingDelimiter && element instanceof HTMLElement && detectSplitLiteralBlock(element, content)) {
    return `${parsed.error} (Code block appears split across multiple blocks.)`;
  }
  return parsed.error;
}

export function hasFinalLiteralError(content: string, element?: Element): boolean {
  if (!hasEnvelopeCall(content)) return false;
  const parsed = parseCached(content);
  return Boolean(
    parsed.error &&
    (parsed.finalError || (element instanceof HTMLElement && detectSplitLiteralBlock(element, content))),
  );
}

export const extractCleanContent = (content: string): string => {
  const trimmed = content.trim();
  const fence = /^(`{3,}|~{3,})[A-Za-z0-9_+-]*\r?\n/.exec(trimmed);
  if (!fence) return trimmed;
  const closeRe = new RegExp(`\\r?\\n${fence[1][0]}{${fence[1].length},}[ \\t]*$`);
  return trimmed.slice(fence[0].length).replace(closeRe, '').trim();
};

export const normalizeJSONLines = (content: string): string => extractCleanContent(content);

export const extractLanguageTag = (content: string): { tag: string | null; content: string } => {
  const trimmed = content.trimStart();
  const match = /^(?:`{3,}|~{3,})([A-Za-z0-9_+-]+)?[ \t]*\r?\n/.exec(trimmed);
  if (match) {
    return { tag: match[1] || null, content: trimmed.slice(match[0].length) };
  }
  return { tag: null, content };
};

let codeBlockTextExtractor: ((pre: HTMLElement) => string | null) | null = null;

export function setCodeBlockTextExtractor(fn: ((pre: HTMLElement) => string | null) | null): void {
  codeBlockTextExtractor = fn;
}

// Preserve U+FEFF (BOM) when trimming block edges.
const trimEdges = (s: string): string => s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');

export function extractSanitizedBlockText(block: HTMLElement): string {
  if (codeBlockTextExtractor) {
    const extracted = codeBlockTextExtractor(block);
    if (extracted !== null && extracted !== undefined) {
      return trimEdges(stripZwsp(extracted));
    }
  }

  const wrapper = block.closest('.aiModeUiCodeBlock__Container, code-block, div[data-code-block="true"]');
  const rawAttr =
    block.getAttribute('data-raw-code') ||
    block.getAttribute('data-code') ||
    wrapper?.getAttribute('data-raw-code') ||
    wrapper?.getAttribute('data-code');
  if (rawAttr) {
    return trimEdges(stripZwsp(rawAttr));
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
  const isHiddenPre = block.id?.startsWith('cm-hidden-pre-') || block.hasAttribute('data-cm-source');
  if (isHiddenPre && block.textContent) {
    content = trimEdges(stripZwsp(block.textContent));
    if (CONFIG.debug) logger.debug('[EnvelopeParser] Using content from hidden pre element directly');
  }

  if (!content) {
    const sourceId =
      block.getAttribute('data-cm-monitored') ||
      block.getAttribute('data-block-id') ||
      block.getAttribute('data-cm-source');
    if (sourceId) {
      const hiddenPre =
        document.getElementById(`cm-hidden-pre-${sourceId}`) ||
        document.querySelector(`pre[data-cm-source="${sourceId}"]`);
      if (hiddenPre?.textContent) {
        content = trimEdges(stripZwsp(hiddenPre.textContent));
        if (CONFIG.debug) logger.debug('[EnvelopeParser] Using clean content from hidden pre:', sourceId);
      }
    }
  }

  return content || extractSanitizedBlockText(block);
}

export const extractJSONFunctionInfo = (
  content: string,
): { functionName: string | null; callId: string | null; description: string | null } => {
  if (!hasEnvelopeCall(content)) return { functionName: null, callId: null, description: null };
  const parsed = parseCached(content);
  return {
    functionName: parsed.tool,
    callId: parsed.id,
    description: null,
  };
};

export const extractJSONParameters = (content: string): Record<string, any> => {
  if (!hasEnvelopeCall(content)) return {};
  return { ...parseCached(content).args };
};

export const isJSONFunctionStreaming = (content: string): boolean => {
  if (!hasEnvelopeCall(content)) return false;
  const parsed = parseCached(content);
  return !parsed.complete && !parsed.finalError;
};

export const splitJSONFunctionSegments = (content: string): string[] => {
  if (!hasEnvelopeCall(content)) return [];
  return [content];
};

export const analyzeJSONSegment = (
  segment: string,
): { functionName: string | null; callId: string | null; description: string | null; isComplete: boolean } => {
  if (!hasEnvelopeCall(segment)) {
    return { functionName: null, callId: null, description: null, isComplete: false };
  }
  const parsed = parseCached(segment);
  return {
    functionName: parsed.tool,
    callId: parsed.id,
    description: null,
    isComplete: parsed.complete && !parsed.error,
  };
};

export const containsJSONFunctionCalls = (block: HTMLElement): FunctionInfo => {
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
  if (!hasEnvelopeCall(content)) {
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
  const parsed = parseCached(content);
  const { tag } = extractLanguageTag(content);
  return {
    hasFunctionCalls: true,
    isComplete: parsed.complete && !parsed.error,
    hasInvoke: Boolean(parsed.tool),
    invokeName: parsed.tool || undefined,
    hasParameters: Object.keys(parsed.args).length > 0,
    hasClosingTags: parsed.complete,
    languageTag: tag,
    detectedBlockType: 'json',
    partialTagDetected: !parsed.complete && !parsed.finalError,
  };
};

export const containsFunctionCalls = (block: HTMLElement): FunctionInfo => containsJSONFunctionCalls(block);
