import { diagnostic } from '../../../../packages/core-automation/src/diagnostics';
import { traces } from './trace-store';
import type { RpcTrace } from '../../../../packages/core-protocol/src/client';
import { McpCallError } from '../../../../packages/core-protocol/src/call-error';
import { McpClient } from '../../../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../../../packages/core-protocol/src/streamable-http';
import { NativeMessagingTransport, installationToken } from './native-transport';
import { evaluateCallGate } from '../../../../chrome-extension/src/background/callGate';
import { toolHints } from '../../../../chrome-extension/src/background/processCommand';
import { isLocalBrowserTool } from '../../../../packages/core-protocol/src/tool-identity';
import {
  executeGatedToolCall,
  resolveScopedEnablement,
  type ExecutionMode,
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
      const hints = toolHints(desc);
      const isOptionsSender = Boolean(sender.url?.startsWith(chrome.runtime.getURL('options/')));
      const scopeUrl =
        typeof message.scopeUrl === 'string' && message.scopeUrl
          ? message.scopeUrl
          : (sender.url ?? sender.tab?.url ?? 'extension://internal');
      return executeGatedToolCall({
        toolName: desc.name,
        args: message.args,
        scopeUrl,
        providerKey: `bridge:${mode}`,
        idempotencyKey: message.idempotencyKey,
        effectiveMode: isOptionsSender ? 'manual' : 'automatic',
        derivedAutomated: !isOptionsSender,
        isOptionsSender,
        confirmUnknown: message.confirmUnknown,
        bridgeMode: mode,
        tabId: sender.tab?.id,
        resolveHints: async () => ({ hints, gateArgs: message.args }),
        isStale: () => modeGeneration !== generation,
        staleMessage: 'Bridge mode changed before tool call; please retry',
        dispatch: () => client.callTool(desc.name, message.args || {}, trace),
        isToolError: out => Boolean(out?.isToolError),
        onError: () => {
          // Loopback HTTP has no disconnect event; evict the cached client on failure
          // so the next call reconnects cleanly once the loopback host is back.
          if (mode === 'loopback' && modeGeneration === generation) {
            connection = undefined;
          }
        },
      });
    }
    default:
      throw new Error('Unknown bridge operation');
  }
}
