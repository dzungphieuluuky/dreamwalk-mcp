import { useEffect, useState } from 'react';
import {
  describeBridgePolicyState,
  migrateLegacyBridgePolicies,
  type BridgePolicies,
  type BridgePolicy,
  type BridgePolicyState,
} from '../../../chrome-extension/src/background/callGate';
import { Card, buttonClass, inputClass } from './ui';

const EMPTY_POLICY: BridgePolicy = { trusted: false, allowedTools: [] };

const POLICY_STATE_LABELS: Record<BridgePolicyState, string> = {
  explicit_policy: 'Explicit policy configured',
  local_default_deny: 'Default-deny (fail-closed; no tools auto-approved)',
  legacy_policy: 'Legacy proxy policy active',
  no_policy: 'No explicit policy',
};

export function LocalBridge() {
  const [mode, setMode] = useState('off');
  const [note, setNote] = useState('');
  const [policies, setPolicies] = useState<BridgePolicies>({});
  const [legacyRetained, setLegacyRetained] = useState(false);

  useEffect(() => {
    void chrome.storage.local
      .get(['mcpBridgeMode', 'mcpBridgePolicies', 'mcpTrustedBridges', 'mcpAllowedTools'])
      .then(async data => {
        setMode(typeof data.mcpBridgeMode === 'string' ? data.mcpBridgeMode : 'off');
        const result = migrateLegacyBridgePolicies(data);
        setPolicies(result.bridgePolicies);
        setLegacyRetained(result.legacyRetained);
        if (result.migrated) {
          await chrome.storage.local.set({ mcpBridgePolicies: result.bridgePolicies });
        }
        if (result.removeLegacyKeys) {
          await chrome.storage.local.remove(['mcpTrustedBridges', 'mcpAllowedTools']);
        }
      });
  }, []);

  const currentPolicy: BridgePolicy = policies[mode] ?? EMPTY_POLICY;
  const policyState =
    mode === 'off' ? undefined : describeBridgePolicyState({ bridgeMode: mode, bridgePolicies: policies });

  async function saveModePolicy(targetMode: string, nextPolicy: BridgePolicy) {
    const nextPolicies: BridgePolicies = { ...policies, [targetMode]: nextPolicy };
    setPolicies(nextPolicies);
    await chrome.storage.local.set({ mcpBridgePolicies: nextPolicies });
  }

  async function clearLegacyRestrictions() {
    await chrome.storage.local.remove(['mcpTrustedBridges', 'mcpAllowedTools']);
    setLegacyRetained(false);
    setNote('Cleared legacy shared proxy restrictions.');
  }

  async function select(value: string) {
    try {
      const permission: chrome.permissions.Permissions =
        value === 'native' ? { permissions: ['nativeMessaging'] } : { origins: ['http://127.0.0.1/*'] };
      if (value !== 'off' && !(await chrome.permissions.request(permission))) {
        setNote('Permission was declined.');
        return;
      }
      await chrome.storage.local.set({ mcpBridgeMode: value });
      setMode(value);
      setNote('');
    } catch (error) {
      setNote(String(error));
    }
  }

  return (
    <Card title="Local MCP bridge" description="Connect the XML tool runner to your configured local server.">
      <label>
        Connection{' '}
        <select className={inputClass} value={mode} onChange={e => void select(e.target.value)}>
          <option value="off">Off</option>
          <option value="loopback">Loopback HTTP · port 3006</option>
          <option value="native">Native Messaging</option>
        </select>
      </label>
      {policyState && (
        <p className="text-xs text-slate-600 dark:text-slate-300" data-policy-state={policyState}>
          Policy state: {POLICY_STATE_LABELS[policyState]}
        </p>
      )}
      {mode !== 'off' && (
        <label>
          <input
            type="checkbox"
            checked={currentPolicy.trusted}
            onChange={async e => {
              await saveModePolicy(mode, { ...currentPolicy, trusted: e.target.checked });
            }}
          />{' '}
          Trust this bridge for automatic read-only tool calls
        </label>
      )}
      {mode === 'loopback' && (
        <button
          className={buttonClass}
          onClick={async () => {
            try {
              const reply = await chrome.runtime.sendMessage({ type: 'mcp:protocol', op: 'pair' });
              if (!reply.ok) throw Error(reply.error);
              await navigator.clipboard.writeText(reply.value);
              setNote('Token copied. Set token in native.json to pair the loopback proxy.');
            } catch (error) {
              setNote(String(error));
            }
          }}>
          Copy pairing token
        </button>
      )}
      {mode !== 'off' && (
        <label>
          Always approve these tools on this bridge (one name per line)
          <textarea
            key={mode + currentPolicy.allowedTools.join(',')}
            className={inputClass}
            defaultValue={currentPolicy.allowedTools.join('\n')}
            onBlur={async e => {
              const names = [
                ...new Set(
                  e.target.value
                    .split(/\r?\n/)
                    .map(n => n.trim())
                    .filter(Boolean),
                ),
              ];
              await saveModePolicy(mode, { ...currentPolicy, allowedTools: names });
            }}
          />
        </label>
      )}
      {legacyRetained && (
        <div>
          <p role="note">
            Legacy shared proxy restrictions are still active for standard MCP servers because they could not be scoped
            automatically.
          </p>
          <button className={buttonClass} onClick={() => void clearLegacyRestrictions()}>
            Clear legacy proxy restrictions
          </button>
        </div>
      )}
      {note && <p role="status">{note}</p>}
    </Card>
  );
}
