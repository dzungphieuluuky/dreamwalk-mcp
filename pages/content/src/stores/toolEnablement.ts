import { isLocalBrowserTool, toolParts, type ToolIdentity } from '../../../../packages/core-protocol/src/tool-identity';
// Match against the entire catalog so disabling one server cannot redirect a short call.
export function resolveToolName(name: string, tools: readonly ToolIdentity[]): string {
  if (isLocalBrowserTool(name) || tools.some(t => t.name === name)) return name;
  const matches = tools.filter(t => (t.providerId || !name.includes('.')) && toolParts(t).member === name);
  if (matches.length > 1) {
    throw new Error(`Ambiguous tool "${name}". Use the full name: ${matches.map(t => t.name).join(', ')}.`);
  }
  return matches[0]?.name ?? name;
}

/**
 * Which tools are enabled, given what is stored. Tools never seen before start enabled, so a new
 * MCP server (or tools from a newer proxy) are on by default while the user's earlier choices hold.
 * Stored names for tools that are not listed right now are kept, so choices for a server that is
 * temporarily disconnected survive.
 *
 * `known` is null on the first run after upgrading (no record of seen tools yet). If the stored set
 * shares names with the current tools, the current tools count as already seen, so their on/off state
 * is kept. Otherwise the stored set describes some other server, and every current tool starts on.
 */
export function resolveEnablement(stored: Set<string>, known: Set<string> | null, current: string[]) {
  const seen = known ?? new Set(current.some(n => stored.has(n)) ? [...stored, ...current] : stored);
  const enabled = new Set(stored);
  const nextKnown = new Set(seen);
  for (const name of current) {
    if (seen.has(name)) continue;
    enabled.add(name);
    nextKnown.add(name);
  }
  return { enabled, known: nextKnown };
}

/**
 * Pinned hash transitions for approved first-party builtin upgrades (e.g. Step 4 descriptions & defaults).
 * Unlisted transitions and all third-party tool mutations remain rug-pull blocked.
 */
export const APPROVED_BUILTIN_HASH_TRANSITIONS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  'dreamwalk.read': [['df3e535507b7fe76', 'f2587c64479e9678']],
  'dreamwalk.edit': [
    ['5a9d60996e1c9a3a', '392d49bc5ee5f782'],
    ['5a9d60996e1c9a3a', 'ee53dd72425e4405'],
    ['392d49bc5ee5f782', 'ee53dd72425e4405'],
  ],
  'dreamwalk.sh': [['395629d00c413ea6', '67ca99b495227122']],
  'dreamwalk.search': [['bd611ac48779403d', '49f05be2a82c0256']],
};

function isApprovedBuiltinTransition(name: string, prev: string, next: string): boolean {
  if (!Object.hasOwn(APPROVED_BUILTIN_HASH_TRANSITIONS, name)) return false;
  return APPROVED_BUILTIN_HASH_TRANSITIONS[name].some(([from, to]) => from === prev && to === next);
}

/**
 * Rug-pull detection: compare stored full-definition hashes against the current catalog.
 * Any tool whose definition hash mutated since last approval is disabled until re-approved,
 * except for pinned transitions in APPROVED_BUILTIN_HASH_TRANSITIONS.
 */
export function applyRugPullPinning(
  enabled: Set<string>,
  storedHashes: Record<string, string>,
  currentHashes: Record<string, string>,
): { enabled: Set<string>; mutated: string[]; nextHashes: Record<string, string> } {
  const nextEnabled = new Set(enabled);
  const nextHashes: Record<string, string> = { ...storedHashes };
  const mutated: string[] = [];

  for (const [name, hash] of Object.entries(currentHashes)) {
    const prev = storedHashes[name];
    if (prev && prev !== hash && !isApprovedBuiltinTransition(name, prev, hash)) {
      mutated.push(name);
      nextEnabled.delete(name);
    }
    nextHashes[name] = hash;
  }

  return { enabled: nextEnabled, mutated, nextHashes };
}
