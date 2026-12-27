import { createLogger } from '@extension/shared/lib/logger';
import { CONFIG } from '../core/config';
import { readTagAttribute } from '../parser/functionParser';
import { extractParameters } from '../parser/parameterParser';

const logger = createLogger('AdapterAccess');

const CDATA_REGEX = /<!\[CDATA\[([\s\S]*?)\]\]>/;
const NUMBER_REGEX = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const BOOLEAN_REGEX = /^(true|false)$/i;

export function stableCallIdFallback(functionName: string, rawContent: string): string {
  const input = `${functionName}\0${rawContent}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `call-${(hash >>> 0).toString(16)}`;
}

export const extractFunctionParameters = (
  rawContent: string,
  inputSchema?: Record<string, any>,
): Record<string, any> => {
  const parameters: Record<string, any> = {};
  const firstInvokeMatch = /<invoke\b[^>]*>([\s\S]*?)<\/invoke>/.exec(rawContent);
  const scope = firstInvokeMatch ? firstInvokeMatch[1] : rawContent;

  const typeByName = new Map<string, string>();
  const openTagRegex = /<parameter\s+([^>]+)>/gi;
  let openMatch;
  while ((openMatch = openTagRegex.exec(scope)) !== null) {
    const pName = readTagAttribute(openMatch[1], 'name');
    const pType = readTagAttribute(openMatch[1], 'type');
    if (pName && pType) typeByName.set(pName, pType.toLowerCase());
  }

  for (const param of extractParameters(scope)) {
    if (!param.isComplete || param.isIncompleteTag) continue;
    const name = param.name;
    const explicitType = typeByName.get(name)?.toLowerCase();
    const schemaType =
      typeof inputSchema?.properties?.[name]?.type === 'string'
        ? inputSchema.properties[name].type.toLowerCase()
        : undefined;
    const forceString = explicitType === 'string' || (!explicitType && schemaType === 'string');

    let value: any = param.value;
    if (typeof value === 'string') {
      if (forceString) {
        const cdataMatch = CDATA_REGEX.exec(value);
        if (cdataMatch) value = cdataMatch[1];
      } else {
        value = value.trim();
        const cdataMatch = CDATA_REGEX.exec(value);
        if (cdataMatch) value = cdataMatch[1].trim();

        if (explicitType === 'json') {
          try {
            value = JSON.parse(value);
          } catch (e) {
            logger.warn(`Failed to parse JSON for parameter '${name}'.`, e);
          }
        } else if (explicitType === 'number') {
          const num = parseFloat(value);
          if (!isNaN(num)) value = num;
        } else if (explicitType === 'boolean') {
          value = value.toLowerCase() === 'true';
        } else if (NUMBER_REGEX.test(value)) {
          value = parseFloat(value);
        } else if (BOOLEAN_REGEX.test(value)) {
          value = value.toLowerCase() === 'true';
        } else if ((value.startsWith('{') && value.endsWith('}')) || (value.startsWith('[') && value.endsWith(']'))) {
          try {
            value = JSON.parse(value);
          } catch {
            if (CONFIG.debug) logger.debug(`Keeping string for ${name}`);
          }
        }
      }
    }
    parameters[name] = value;
  }
  return parameters;
};
