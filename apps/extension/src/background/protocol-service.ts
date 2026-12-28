import { diagnostic } from '../../../../packages/core-automation/src/diagnostics';
import { traces } from './trace-store';
import type { RpcTrace } from '../../../../packages/core-protocol/src/client';
import { McpCallError } from '../../../../packages/core-protocol/src/call-error';
import { McpClient } from '../../../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../../../packages/core-protocol/src/streamable-http';
import { NativeMessagingTransport, installationToken } from './native-transport';
import { evaluateCallGate } from '../../../../chrome-extension/src/background/callGate';
import { callEffect, toolHints } from '../../../../chrome-extension/src/background/processCommand';
import { isLocalBrowserTool } from '../../../../packages/core-protocol/src/tool-identity';
import {
  checkExecutionDuplicate,
  executionLedger,
  computeExecutionKeys,
  type ExecutionMode,
  type UnknownReason,
} from '../../../../chrome-extension/src/background/executionLedger';

type BridgeMode = 'native' | 'loopback';
let connection: Promise<Awaited<ReturnType<typeof open>>> | undefined;
let native: NativeMessagingTransport | undefined;
// Bumped on every mode switch: stale async completions from a previous
// mode must not mutate the new mode's connection/native references.
let generation = 0;
async function open(mode: BridgeMode, modeGeneration: number, trace: RpcTrace) {
  let createdNative: NativeMessagingTransport | undefined;
  const transport =
    mode === 'native'
      ? (createdNative = new NativeMessagingTransport(() => {
          if (modeGeneration === generation && native === createdNative) {
            native = undefined;
            connection = undefined;
          }
        }))
      : new StreamableHttpTransport('http://127.0.0.1:3006/mcp', installationToken);
  if (modeGeneration !== generation) {
    createdNative?.close();
    throw new Error('Bridge mode changed while connecting; please retry');
  }
  if (createdNative) {
    native = createdNative;
  }
  const client = new McpClient(mode, transport);
  try {
    await client.connect(trace);
    if (modeGeneration !== generation) {
      throw new Error('Bridge mode changed while connecting; please retry');
    }
    const { catalog, warnings } = await client.listTools(trace);
    if (modeGeneration !== generation) {
      throw new Error('Bridge mode changed while connecting; please retry');
    }
    return { client, catalog, warnings };
  } catch (error) {
    createdNative?.close();
    if (createdNative && native === createdNative) {
      native = undefined;
    }
    throw error;
  }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.mcpBridgeMode) {
    generation++;
    native?.close();
    native = undefined;
    connection = undefined;
  }
});

function resolveScopedEnablement(storage: Record<string, unknown>, scopeKey: string): unknown {
  const preferencesByScope =
    storage.mcp_tool_preferences_by_scope &&
    typeof storage.mcp_tool_preferences_by_scope === 'object' &&
    !Array.isArray(storage.mcp_tool_preferences_by_scope)
      ? (storage.mcp_tool_preferences_by_scope as Record<string, { enabled?: unknown }>)
      : undefined;
  const scopedBucket = preferencesByScope?.[scopeKey];
  return scopedBucket && Array.isArray(scopedBucket.enabled) ? scopedBucket.enabled : storage.mcp_tool_enablement;
}

export async function bridgeRequest(
  message: {
    op: string;
    turnId?: string;
    name?: string;
    args?: Record<string, unknown>;
    automated?: boolean;
    idempotencyKey?: string;
    scopeUrl?: string;
    executionMode?: ExecutionMode;
    confirmUnknown?: boolean;
  },
  sender: chrome.runtime.MessageSender,
) {
  if (sender.id !== chrome.runtime.id) throw new Error('Unknown extension sender');
  if (message.op === 'pair') {
    if (!sender.url?.startsWith(chrome.runtime.getURL('options/'))) throw new Error('Open extension settings to pair');
    return installationToken();
  }
  const modeGeneration = generation;
  const { mcpBridgeMode: mode } = await chrome.storage.local.get('mcpBridgeMode');
  if (modeGeneration !== generation) {
    throw new Error('Bridge mode changed while connecting; please retry');
  }
  if (mode !== 'native' && mode !== 'loopback') throw new Error('Local bridge is disabled');
  let turnId: string | undefined;
  const trace: RpcTrace = kind => {
    if (sender.tab?.id === undefined) return;
    if (kind === 'request' || !turnId) turnId = crypto.randomUUID();
    const context = {
      turnId,
      adapter: 'RPC',
      connection: 'unknown',
      autoExecute: null,
      autoInsert: null,
      autoSubmit: null,
    } as const;
    traces.append(
      sender.tab.id,
      diagnostic(context, kind === 'request' ? 'request' : 'reply', undefined, {
        transport: mode === 'native' ? 'local' : 'streamable-http',
      }),
    );
    if (kind === 'response') turnId = undefined;
  };
  connection ??= open(mode, modeGeneration, trace).catch(error => {
    if (modeGeneration === generation) {
      native?.close();
      native = undefined;
      connection = undefined;
    }
    throw error;
  });
  const { client, catalog, warnings } = await connection;
  if (modeGeneration !== generation) {
    throw new Error('Bridge mode changed while connecting; please retry');
  }
  switch (message.op) {
    case 'list':
      return { manifest: catalog.manifest(), warnings };
    case 'describe': {
      const targetName = message.name || '';
      if (isLocalBrowserTool(targetName)) {
        throw new McpCallError('policy_denied', `Local browser tool "${targetName}" is not permitted via local bridge`);
      }
      const gateStorage = await chrome.storage.local.get(['mcp_tool_enablement', 'mcp_tool_preferences_by_scope']);
      const enabledDecision = evaluateCallGate({
        toolName: targetName,
        automated: false,
        storedEnablement: resolveScopedEnablement(gateStorage, `bridge:${mode}`),
      });
      if (!enabledDecision.ok) {
        throw new McpCallError(
          enabledDecision.code ?? 'tool_disabled',
          enabledDecision.reason || `Tool "${targetName}" is disabled`,
        );
      }
      return catalog.describe_tool({ name: targetName });
    }
    case 'call': {
      if (message.name === 'describe_tool') {
        const targetName = String(message.args?.name ?? '');
        if (isLocalBrowserTool(targetName)) {
          throw new McpCallError(
            'policy_denied',
            `Local browser tool "${targetName}" is not permitted via local bridge`,
          );
        }
        const gateStorage = await chrome.storage.local.get(['mcp_tool_enablement', 'mcp_tool_preferences_by_scope']);
        const enabledDecision = evaluateCallGate({
          toolName: targetName,
          automated: false,
          storedEnablement: resolveScopedEnablement(gateStorage, `bridge:${mode}`),
        });
        if (!enabledDecision.ok) {
          throw new McpCallError(
            enabledDecision.code ?? 'tool_disabled',
            enabledDecision.reason || `Tool "${targetName}" is disabled`,
          );
        }
        const tool = catalog.describe_tool({ name: targetName });
        return { result: { content: [{ type: 'text', text: JSON.stringify(tool) }] }, isToolError: false };
      }
      const requestedName = message.name || '';
      if (isLocalBrowserTool(requestedName)) {
        throw new McpCallError(
          'policy_denied',
          `Local browser tool "${requestedName}" is not permitted via local bridge`,
        );
      }
      const desc = catalog.describe_tool({ name: requestedName });
      const gateStorage = await chrome.storage.local.get([
        'mcp_tool_enablement',
        'mcp_tool_preferences_by_scope',
        'mcpBridgePolicies',
        'mcpTrustedBridges',
        'mcpAllowedTools',
      ]);
      const hints = toolHints(desc);
      // Derive automated from trusted sender URL, never from caller payload.
      const isOptionsSender = Boolean(sender.url?.startsWith(chrome.runtime.getURL('options/')));
      const derivedAutomated = !isOptionsSender;
      const mutating = callEffect(desc.name, message.args, hints) !== 'readonly';
      const scopeUrl =
        typeof message.scopeUrl === 'string' && message.scopeUrl
          ? message.scopeUrl
          : (sender.url ?? sender.tab?.url ?? 'extension://internal');
      const effectiveCallId = message.idempotencyKey || crypto.randomUUID();
      await executionLedger.ready;
      const effectiveMode: ExecutionMode = isOptionsSender ? 'manual' : 'automatic';
      const keys = await computeExecutionKeys({
        scopeUrl,
        callId: effectiveCallId,
        toolName: desc.name,
        args: message.args || {},
        providerKey: `bridge:${mode}`,
      });
      const exactVerdict = checkExecutionDuplicate(executionLedger, keys, {
        mutating,
        mode: effectiveMode,
        hasExact: Boolean(message.idempotencyKey),
        confirmUnknown: message.confirmUnknown,
        includeSemantic: false,
      });
      if (derivedAutomated && exactVerdict === 'duplicate_completed') {
        throw new McpCallError(
          'duplicate_completed',
          'Already executed: this call already completed. Use Run again to execute intentionally.',
        );
      }
      if (derivedAutomated && exactVerdict === 'duplicate_unknown') {
        throw new McpCallError(
          'duplicate_unknown',
          'Execution outcome unknown: this call may already have run. Check side effects before rerunning manually.',
        );
      }
      const priorSemantic = mutating ? executionLedger.findRecentBySemanticKey(keys.semanticKey) : undefined;
      const decision = evaluateCallGate({
        toolName: desc.name,
        args: message.args,
        automated: derivedAutomated,
        bridgeMode: mode,
        ...hints,
        storedEnablement: resolveScopedEnablement(gateStorage, `bridge:${mode}`),
        bridgePolicies: gateStorage.mcpBridgePolicies,
        trustedBridges: gateStorage.mcpTrustedBridges,
        allowedTools: gateStorage.mcpAllowedTools,
      });
      if (!decision.ok) {
        throw new McpCallError(
          decision.code ?? 'policy_denied',
          decision.reason || `Tool "${desc.name}" is not permitted`,
        );
      }
      if (derivedAutomated && mutating) {
        const repeatVerdict = checkExecutionDuplicate(executionLedger, keys, {
          mutating,
          mode: effectiveMode,
          hasExact: false,
          includeSemantic: true,
        });
        if (repeatVerdict !== 'allow') {
          throw new McpCallError(
            repeatVerdict === 'duplicate_unknown' ? 'duplicate_unknown' : 'duplicate_repeat',
            `Repeated model command blocked — identical command already ran (${priorSemantic?.status ?? 'unknown'}). This call requires manual approval.`,
          );
        }
      }
      // Recheck generation after the gate storage await so a mode switch or disable
      // never lets an in-flight call run on the old bridge.
      if (modeGeneration !== generation) {
        throw new Error('Bridge mode changed before tool call; please retry');
      }
      const ledgerRecord = executionLedger.claim({
        ...keys,
        mutating,
        mode: isOptionsSender ? 'manual' : 'automatic',
        tabId: sender.tab?.id,
        callId: message.idempotencyKey || undefined,
      });
      const { persisted } = await executionLedger.markDispatched(ledgerRecord.recordId);
      if (!persisted && mutating && derivedAutomated) {
        await executionLedger.markFailedBeforeDispatch(ledgerRecord.recordId);
        throw new Error('Execution ledger storage unavailable; refusing automatic mutating dispatch.');
      }
      if (modeGeneration !== generation) {
        await executionLedger.markFailedBeforeDispatch(ledgerRecord.recordId);
        throw new Error('Bridge mode changed before tool call; please retry');
      }
      try {
        const out = await client.callTool(desc.name, message.args || {}, trace);
        await executionLedger.markSettled(ledgerRecord.recordId, out?.isToolError ? 'tool_error' : 'succeeded');
        return out;
      } catch (error) {
        const errMessage = error instanceof Error ? error.message : '';
        const unknownReason: UnknownReason = /timed? ?out/i.test(errMessage)
          ? 'timeout'
          : /connect|closed|network|fetch failed|transport|unavailable|lost/i.test(errMessage)
            ? 'transport_lost'
            : 'other';
        await executionLedger.markUnknown(ledgerRecord.recordId, unknownReason);
        // Loopback HTTP has no disconnect event; evict the cached client on failure
        // so the next call reconnects cleanly once the loopback host is back.
        if (mode === 'loopback' && modeGeneration === generation) {
          connection = undefined;
        }
        throw error;
      }
    }
    default:
      throw new Error('Unknown bridge operation');
  }
}
