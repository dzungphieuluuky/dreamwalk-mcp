import { applyRugPullPinning, resolveEnablement } from '../../../pages/content/src/stores/toolEnablement';
import { isRecord } from '../../../packages/core-protocol/src/schema-sanitizer';
import { isLocalBrowserTool } from '../../../packages/core-protocol/src/tool-identity';

const LOCAL_SCOPE = 'local:browser';
const SCOPED_PREFS_KEY = 'mcp_tool_preferences_by_scope';
const MIGRATED_SCOPE_KEY = 'mcp_tool_migrated_scope';
const ACTIVE_SCOPE_KEY = 'mcp_tool_active_scope';
const HASH_RE = /^[a-f0-9]{16}$/;

interface ScopedToolPreferences {
  enabled: string[];
  known: string[];
  hashes: Record<string, string>;
}

interface BucketState {
  enabled: Set<string>;
  known: Set<string> | null;
  hashes: Record<string, string>;
}

function readBucket(raw: unknown): BucketState {
  if (!isRecord(raw)) {
    return { enabled: new Set<string>(), known: null, hashes: {} };
  }
  return {
    enabled: new Set<string>(
      Array.isArray(raw.enabled) ? raw.enabled.filter((n): n is string => typeof n === 'string') : [],
    ),
    known: Array.isArray(raw.known)
      ? new Set<string>(raw.known.filter((n): n is string => typeof n === 'string'))
      : null,
    hashes: isRecord(raw.hashes)
      ? (Object.fromEntries(
          Object.entries(raw.hashes).filter((e): e is [string, string] => typeof e[1] === 'string'),
        ) as Record<string, string>)
      : {},
  };
}

function serializeBucket(bucket: BucketState): ScopedToolPreferences {
  return {
    enabled: [...bucket.enabled],
    known: [...(bucket.known ?? bucket.enabled)],
    hashes: bucket.hashes,
  };
}

let pending = Promise.resolve();

// Every tab shares this worker. Serialize catalog refreshes with user edits.
export function updateToolEnablement(change: unknown, scopeKey?: string) {
  const result = pending.then(async () => {
    if (!isRecord(change)) throw new Error('Invalid tool preference');
    const resolvedScope =
      typeof scopeKey === 'string' && scopeKey.trim()
        ? scopeKey.trim()
        : typeof change.scopeKey === 'string' && change.scopeKey.trim()
          ? change.scopeKey.trim()
          : undefined;

    if (!resolvedScope) {
      const data = await chrome.storage.local.get(['mcp_tool_enablement', 'mcp_tool_known', 'mcp_tool_hashes']);
      const stored = new Set<string>(Array.isArray(data.mcp_tool_enablement) ? data.mcp_tool_enablement : []);
      const known = Array.isArray(data.mcp_tool_known) ? new Set<string>(data.mcp_tool_known) : null;
      if (isRecord(change.hashes)) {
        const hashes = change.hashes;
        if (!Object.values(hashes).every(h => typeof h === 'string' && HASH_RE.test(h))) {
          throw new Error('Invalid tool hashes');
        }
        const names = Object.keys(hashes);
        if (!names.length) return [...stored];
        const base = resolveEnablement(stored, known, names);
        const previous = isRecord(data.mcp_tool_hashes) ? data.mcp_tool_hashes : {};
        const { enabled, mutated, nextHashes } = applyRugPullPinning(
          base.enabled,
          previous as Record<string, string>,
          hashes as Record<string, string>,
        );
        if (mutated.length) console.warn('Disabled tools with changed definitions', mutated);
        await chrome.storage.local.set({
          mcp_tool_enablement: [...enabled],
          mcp_tool_known: [...base.known],
          mcp_tool_hashes: nextHashes,
        });
        return [...enabled];
      }
      if (
        typeof change.enabled !== 'boolean' ||
        !Array.isArray(change.names) ||
        !change.names.every(name => typeof name === 'string' && name.length)
      ) {
        throw new Error('Invalid tool preference');
      }
      const seen = known ?? new Set(stored);
      for (const name of change.names) {
        seen.add(name);
        if (change.enabled) stored.add(name);
        else stored.delete(name);
      }
      await chrome.storage.local.set({ mcp_tool_enablement: [...stored], mcp_tool_known: [...seen] });
      return [...stored];
    }

    const data = await chrome.storage.local.get([
      'mcp_tool_enablement',
      'mcp_tool_known',
      'mcp_tool_hashes',
      SCOPED_PREFS_KEY,
      MIGRATED_SCOPE_KEY,
    ]);

    const byScope: Record<string, ScopedToolPreferences> = {};
    if (isRecord(data[SCOPED_PREFS_KEY])) {
      for (const [k, v] of Object.entries(data[SCOPED_PREFS_KEY])) {
        if (isRecord(v)) byScope[k] = serializeBucket(readBucket(v));
      }
    }

    let migratedScope = typeof data[MIGRATED_SCOPE_KEY] === 'string' ? data[MIGRATED_SCOPE_KEY] : '';
    if (!migratedScope) {
      const hasLegacy =
        Array.isArray(data.mcp_tool_enablement) || Array.isArray(data.mcp_tool_known) || isRecord(data.mcp_tool_hashes);
      if (hasLegacy) {
        const legacyEnabled = Array.isArray(data.mcp_tool_enablement) ? data.mcp_tool_enablement : [];
        const legacyKnown = Array.isArray(data.mcp_tool_known) ? data.mcp_tool_known : null;
        const legacyHashes = isRecord(data.mcp_tool_hashes) ? data.mcp_tool_hashes : {};

        const partitionLegacy = (predicate: (name: string) => boolean): ScopedToolPreferences => ({
          enabled: legacyEnabled.filter((n): n is string => typeof n === 'string' && predicate(n)),
          known: legacyKnown ? legacyKnown.filter((n): n is string => typeof n === 'string' && predicate(n)) : [],
          hashes: Object.fromEntries(
            Object.entries(legacyHashes).filter(
              (e): e is [string, string] => typeof e[1] === 'string' && predicate(e[0]),
            ),
          ),
        });

        if (!byScope[resolvedScope]) {
          const remoteLegacy = partitionLegacy(n => !isLocalBrowserTool(n));
          byScope[resolvedScope] = {
            enabled: remoteLegacy.enabled,
            known: legacyKnown ? remoteLegacy.known : remoteLegacy.enabled,
            hashes: remoteLegacy.hashes,
          };
        }
        if (!byScope[LOCAL_SCOPE]) {
          const localLegacy = partitionLegacy(isLocalBrowserTool);
          byScope[LOCAL_SCOPE] = {
            enabled: localLegacy.enabled,
            known: legacyKnown ? localLegacy.known : localLegacy.enabled,
            hashes: localLegacy.hashes,
          };
        }
      }
      migratedScope = resolvedScope;
    }

    const remoteBucket = readBucket(byScope[resolvedScope]);
    const localBucket = readBucket(byScope[LOCAL_SCOPE]);

    const applyHashesToBucket = (bucket: BucketState, incoming: Record<string, string>) => {
      const names = Object.keys(incoming);
      if (!names.length) return bucket;
      const base = resolveEnablement(bucket.enabled, bucket.known, names);
      const { enabled, mutated, nextHashes } = applyRugPullPinning(base.enabled, bucket.hashes, incoming);
      if (mutated.length) console.warn('Disabled tools with changed definitions', mutated);
      return { enabled, known: base.known, hashes: nextHashes };
    };

    let nextRemote = remoteBucket;
    let nextLocal = localBucket;

    if (isRecord(change.hashes)) {
      const hashes = change.hashes;
      if (!Object.values(hashes).every(h => typeof h === 'string' && HASH_RE.test(h))) {
        throw new Error('Invalid tool hashes');
      }
      const remoteHashes: Record<string, string> = {};
      const localHashes: Record<string, string> = {};
      for (const [name, hash] of Object.entries(hashes)) {
        if (isLocalBrowserTool(name)) localHashes[name] = hash as string;
        else remoteHashes[name] = hash as string;
      }
      nextRemote = applyHashesToBucket(remoteBucket, remoteHashes);
      nextLocal = applyHashesToBucket(localBucket, localHashes);
    } else {
      if (
        typeof change.enabled !== 'boolean' ||
        !Array.isArray(change.names) ||
        !change.names.every(name => typeof name === 'string' && name.length)
      ) {
        throw new Error('Invalid tool preference');
      }
      for (const name of change.names) {
        const bucket = isLocalBrowserTool(name) ? nextLocal : nextRemote;
        if (!bucket.known) bucket.known = new Set(bucket.enabled);
        bucket.known.add(name);
        if (change.enabled) bucket.enabled.add(name);
        else bucket.enabled.delete(name);
      }
    }

    byScope[resolvedScope] = serializeBucket(nextRemote);
    byScope[LOCAL_SCOPE] = serializeBucket(nextLocal);
    const activeEnabled = [...new Set([...nextRemote.enabled, ...nextLocal.enabled])];

    await chrome.storage.local.set({
      [SCOPED_PREFS_KEY]: byScope,
      [MIGRATED_SCOPE_KEY]: migratedScope,
      [ACTIVE_SCOPE_KEY]: resolvedScope,
      mcp_tool_enablement: activeEnabled,
    });
    return activeEnabled;
  });
  pending = result.then(
    () => {},
    () => {},
  );
  return result;
}
