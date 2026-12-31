import { hasLiteralCommand, parseLiteralDirect } from '../parser/literalCommand';
import { literalError, normalizeJSONLines } from '../parser/jsonFunctionParser';

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const next = (value as Record<string, unknown>)[key];
      if (next !== undefined) sorted[key] = canonicalizeValue(next);
    }
    return sorted;
  }
  return value;
}

export function canonicalCommandSignature(raw: string): string | null {
  const parsed = parseLiteralDirect(raw);
  if (!parsed.complete || parsed.error || !parsed.tool) return null;
  return JSON.stringify(
    canonicalizeValue({
      tool: parsed.tool,
      id: parsed.id,
      args: parsed.args,
      items: parsed.items,
    }),
  );
}

/**
 * Returns true only when a connected source's parsed tool call semantically changed.
 * Detached sources (host DOM re-renders/virtualization) and formatting-only edits are non-stale.
 */
export function isLiteralCommandStale(current: string, rawContent: string, sourceConnected = true): boolean {
  if (!sourceConnected) return false;
  if (normalizeJSONLines(current) === normalizeJSONLines(rawContent)) return false;
  if (!hasLiteralCommand(current) || literalError(current)) return true;
  const sigCurrent = canonicalCommandSignature(current);
  const sigOriginal = canonicalCommandSignature(rawContent);
  if (sigCurrent !== null && sigOriginal !== null) return sigCurrent !== sigOriginal;
  return true;
}
