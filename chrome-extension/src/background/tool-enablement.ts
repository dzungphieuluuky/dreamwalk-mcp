import { applyRugPullPinning, resolveEnablement } from '../../../pages/content/src/stores/toolEnablement';
import { isRecord } from '../../../packages/core-protocol/src/schema-sanitizer';

let pending = Promise.resolve();

// Every tab shares this worker. Serialize catalog refreshes with user edits.
export function updateToolEnablement(change: unknown) {
  const result = pending.then(async () => {
    if (!isRecord(change)) throw new Error('Invalid tool preference');
    const data = await chrome.storage.local.get(['mcp_tool_enablement', 'mcp_tool_known', 'mcp_tool_hashes']);
    const stored = new Set<string>(Array.isArray(data.mcp_tool_enablement) ? data.mcp_tool_enablement : []);
    const known = Array.isArray(data.mcp_tool_known) ? new Set<string>(data.mcp_tool_known) : null;
    if (isRecord(change.hashes)) {
      const hashes = change.hashes;
      if (!Object.values(hashes).every(h => typeof h === 'string' && /^[a-f0-9]{16}$/.test(h))) {
        throw new Error('Invalid tool hashes');
      }
      const names = Object.keys(hashes);
      if (!names.length) return [...stored];
      const base = resolveEnablement(stored, known, names);
      const previous = isRecord(data.mcp_tool_hashes) ? data.mcp_tool_hashes : {};
      const { enabled, mutated, nextHashes } = applyRugPullPinning(
        base.enabled, previous as Record<string, string>, hashes as Record<string, string>,
      );
      if (mutated.length) console.warn('Disabled tools with changed definitions', mutated);
      await chrome.storage.local.set({
        mcp_tool_enablement: [...enabled], mcp_tool_known: [...base.known], mcp_tool_hashes: nextHashes,
      });
      return [...enabled];
    }
    if (typeof change.enabled !== 'boolean' || !Array.isArray(change.names) ||
        !change.names.every(name => typeof name === 'string' && name.length)) {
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
  });
  pending = result.then(() => {}, () => {});
  return result;
}
