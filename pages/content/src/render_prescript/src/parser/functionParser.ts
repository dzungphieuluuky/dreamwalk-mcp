import type { FunctionInfo } from '../core/types';
import { extractLanguageTag } from './languageParser';
import { containsJSONFunctionCalls, extractJSONFunctionInfo } from './jsonFunctionParser';

/**
 * Read a single- or double-quoted attribute value from an XML-like tag's attribute string.
 */
export const readTagAttribute = (attrs: string, attrName: string): string | null => {
  const match = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]+)"|'([^']+)')`, 'i').exec(attrs);
  return match ? (match[1] ?? match[2] ?? null) : null;
};

/**
 * Attribute-order-independent extractor for `<invoke ...>` name and call_id.
 * Shared across parser, renderer, and observer so `<invoke call_id="2" name="x">`
 * and single-quoted attributes parse identically everywhere.
 */
export const extractInvokeInfo = (content: string): { name: string | null; callId: string | null } => {
  const tagMatch = /<invoke\b([^>]*)>/i.exec(content);
  if (!tagMatch) return { name: null, callId: null };
  const attrs = tagMatch[1] ?? '';
  return {
    name: readTagAttribute(attrs, 'name'),
    callId: readTagAttribute(attrs, 'call_id'),
  };
};

export interface AntmlInvokeSegment {
  segment: string;
  functionName: string | null;
  callId: string | null;
  description: string | null;
  isComplete: boolean;
}

/**
 * Structurally scan an antml block into one segment per `<invoke>...</invoke>`,
 * skipping `<parameter>...</parameter>` bodies so tag-like text inside parameter
 * values (e.g. code or prompts containing `<invoke` or `<parameter>`) never
 * poisons invoke splitting or completeness checks.
 */
export const splitAntmlInvokeSegments = (content: string): AntmlInvokeSegment[] => {
  const segments: AntmlInvokeSegment[] = [];
  const len = content.length;
  let pos = 0;

  while (pos < len) {
    const invokeIdx = content.indexOf('<invoke', pos);
    if (invokeIdx === -1) break;
    const afterInvoke = content.charAt(invokeIdx + 7);
    if (
      afterInvoke !== ' ' &&
      afterInvoke !== '\t' &&
      afterInvoke !== '\n' &&
      afterInvoke !== '\r' &&
      afterInvoke !== '>'
    ) {
      pos = invokeIdx + 7;
      continue;
    }

    const openEnd = content.indexOf('>', invokeIdx + 7);
    if (openEnd === -1) {
      const raw = content.slice(invokeIdx);
      segments.push({
        segment: `<function_calls>${raw}</function_calls>`,
        functionName: null,
        callId: null,
        description: null,
        isComplete: false,
      });
      break;
    }

    const openTag = content.slice(invokeIdx, openEnd + 1);
    const { name, callId } = extractInvokeInfo(openTag);

    let cursor = openEnd + 1;
    let closedInvoke = false;
    let invokeEnd = len;
    let allParamsValid = true;
    const seenParams = new Set<string>();

    while (cursor < len) {
      const nextParam = content.indexOf('<parameter', cursor);
      const nextCloseInvoke = content.indexOf('</invoke>', cursor);

      const hasParamBeforeClose =
        nextParam !== -1 && (nextCloseInvoke === -1 || nextParam < nextCloseInvoke);

      if (hasParamBeforeClose) {
        const afterParam = content.charAt(nextParam + 10);
        if (
          afterParam !== ' ' &&
          afterParam !== '\t' &&
          afterParam !== '\n' &&
          afterParam !== '\r' &&
          afterParam !== '>'
        ) {
          cursor = nextParam + 10;
          continue;
        }
        const paramOpenEnd = content.indexOf('>', nextParam + 10);
        if (paramOpenEnd === -1) {
          allParamsValid = false;
          cursor = len;
          break;
        }

        const paramAttrs = content.slice(nextParam + 10, paramOpenEnd);
        const paramNameMatch = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(paramAttrs);
        const paramTypeMatch = /\btype\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(paramAttrs);
        const paramName = paramNameMatch ? (paramNameMatch[1] ?? paramNameMatch[2] ?? '') : '';
        const paramType = (paramTypeMatch ? (paramTypeMatch[1] ?? paramTypeMatch[2] ?? '') : '').toLowerCase();

        if (!paramName || seenParams.has(paramName)) {
          allParamsValid = false;
        } else {
          seenParams.add(paramName);
        }

        // Walk to matching </parameter> respecting balanced nested <parameter> tags.
        // Stop early only at a REAL invoke boundary (`</invoke>` followed by whitespace +
        // `<invoke` or `</function_calls>` or EOF), NOT at a literal `</invoke>` inside text.
        const isRealInvokeClose = (idx: number): boolean => {
          const rest = content.slice(idx + 9).trimStart();
          return rest.length === 0 || rest.startsWith('<invoke') || rest.startsWith('</function_calls>');
        };
        let nest = 1;
        let pCursor = paramOpenEnd + 1;
        let foundParamClose = false;
        let paramValueEnd = len;
        let firstClose = -1;
        while (pCursor < len) {
          if (pCursor + 9 <= len && content.slice(pCursor, pCursor + 9) === '</invoke>' && isRealInvokeClose(pCursor)) {
            break;
          }
          if (pCursor + 10 <= len && content.slice(pCursor, pCursor + 10) === '<parameter') {
            const ch = content.charAt(pCursor + 10);
            if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '>') {
              nest++;
              pCursor += 10;
              continue;
            }
          } else if (pCursor + 12 <= len && content.slice(pCursor, pCursor + 12) === '</parameter>') {
            if (firstClose === -1) firstClose = pCursor;
            nest--;
            if (nest === 0) {
              paramValueEnd = pCursor;
              foundParamClose = true;
              pCursor += 12;
              break;
            }
            pCursor += 12;
            continue;
          }
          pCursor++;
        }

        if (!foundParamClose && firstClose !== -1) {
          paramValueEnd = firstClose;
          foundParamClose = true;
          pCursor = firstClose + 12;
        }

        if (!foundParamClose) {
          allParamsValid = false;
          // Resync at the next </invoke> or <invoke boundary instead of swallowing
          // every subsequent invoke into this broken segment.
          const nextClose = content.indexOf('</invoke>', paramOpenEnd + 1);
          const nextOpen = content.indexOf('<invoke', paramOpenEnd + 1);
          if (nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen)) {
            invokeEnd = nextClose + 9;
            cursor = invokeEnd;
          } else if (nextOpen !== -1) {
            invokeEnd = nextOpen;
            cursor = nextOpen;
          } else {
            cursor = len;
          }
          break;
        }

        if (paramType === 'json') {
          let rawVal = content.slice(paramOpenEnd + 1, paramValueEnd).trim();
          const cdata = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(rawVal);
          if (cdata?.[1] !== undefined) rawVal = cdata[1].trim();
          try {
            JSON.parse(rawVal);
          } catch {
            allParamsValid = false;
          }
        }

        cursor = pCursor;
        continue;
      }

      if (nextCloseInvoke !== -1) {
        closedInvoke = true;
        invokeEnd = nextCloseInvoke + 9;
        cursor = invokeEnd;
        break;
      }

      cursor = len;
      break;
    }

    const rawInvoke = content.slice(invokeIdx, invokeEnd);
    segments.push({
      segment: `<function_calls>${rawInvoke}</function_calls>`,
      functionName: name,
      callId,
      description: null,
      isComplete: closedInvoke && Boolean(name) && allParamsValid,
    });
    pos = cursor;
  }

  return segments;
};

/**
 * Analyzes content to determine if it contains function calls
 * and related information about their completeness
 *
 * @param block The HTML element containing potential function call content
 * @returns Information about the detected function calls
 */
export const containsFunctionCalls = (block: HTMLElement): FunctionInfo => {
  const content = block.textContent?.trim() || '';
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

  // First, check for JSON function calls
  const jsonResult = containsJSONFunctionCalls(block);
  if (jsonResult.hasFunctionCalls) {
    // Extract description for JSON format
    const { description } = extractJSONFunctionInfo(content);
    return {
      ...jsonResult,
      description: description ?? undefined,
    };
  }

  // Check for XML function call content
  if (
    !content.includes('<') &&
    !content.includes('<function_calls>') &&
    !content.includes('<invoke') &&
    !content.includes('</invoke>') &&
    !content.includes('<parameter')
  ) {
    return result;
  }

  // Detect language tag and update content to examine
  const langTagResult = extractLanguageTag(content);
  if (langTagResult.tag) {
    result.languageTag = langTagResult.tag;
  }

  // The content to analyze (with or without language tag)
  const contentToExamine = langTagResult.content || content;

  // Check for Claude Opus style function calls (XML)
  if (contentToExamine.includes('<function_calls>') || contentToExamine.includes('<invoke')) {
    result.hasFunctionCalls = true;
    result.detectedBlockType = 'antml';

    result.hasInvoke = contentToExamine.includes('<invoke');
    result.hasParameters = contentToExamine.includes('<parameter');

    // Extract function name from invoke tag (any attribute order / quote style)
    if (result.hasInvoke) {
      const invokeInfo = extractInvokeInfo(contentToExamine);
      if (invokeInfo.name) {
        result.invokeName = invokeInfo.name;
      }
    }

    // Structural completeness check: skips parameter bodies so tag-like text inside
    // values cannot poison completeness, and supports parallel <invoke> blocks.
    const hasOpeningTag = contentToExamine.includes('<function_calls>');
    const hasClosingTag = contentToExamine.includes('</function_calls>');
    const segments = splitAntmlInvokeSegments(contentToExamine);

    result.hasClosingTags = hasOpeningTag && hasClosingTag;
    result.isComplete =
      result.hasClosingTags &&
      segments.length > 0 &&
      segments.every(seg => seg.isComplete);
  }

  return result;
};
