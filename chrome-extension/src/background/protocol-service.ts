import { McpCallError } from '../../../packages/core-protocol/src/call-error';
import { McpClient, ProtocolError } from '../../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../../packages/core-protocol/src/streamable-http';
import { isLocalBrowserTool } from '../../../packages/core-protocol/src/tool-identity';
import { evaluateCallGate } from './callGate';
import { executeGatedToolCall, resolveScopedEnablement, type ExecutionMode } from './daemon-ledger';
import { NativeMessagingTransport, installationToken } from './native-transport';
import { toolHints } from './processCommand';

type BridgeMode = 'native' | 'loopback';
let connection: Promise<Awaited<ReturnType<typeof open>>> | undefined;
let native: NativeMessagingTransport | undefined;
let generation = 0;

async function open(mode: BridgeMode, modeGeneration: number) {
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
    await client.connect();
    if (modeGeneration !== generation) {
      throw new Error('Bridge mode changed while connecting; please retry');
    }
    const { catalog, warnings } = await client.listTools();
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

export function resolveBridgeExecutionMode(
  message: { executionMode?: ExecutionMode; automated?: boolean },
  isOptionsSender: boolean,
): { effectiveMode: ExecutionMode; derivedAutomated: boolean } {
  const effectiveMode: ExecutionMode = isOptionsSender
    ? 'manual'
    : message.executionMode === 'manual' || message.automated === false
      ? 'manual'
      : 'automatic';
  const derivedAutomated = !isOptionsSender && effectiveMode === 'automatic' && message.automated !== false;
  return { effectiveMode, derivedAutomated };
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
  connection ??= open(mode, modeGeneration).catch(error => {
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
      const { effectiveMode, derivedAutomated } = resolveBridgeExecutionMode(message, isOptionsSender);
      return executeGatedToolCall({
        toolName: desc.name,
        args: message.args,
        scopeUrl,
        providerKey: `bridge:${mode}`,
        idempotencyKey: message.idempotencyKey,
        effectiveMode,
        derivedAutomated,
        isOptionsSender,
        confirmUnknown: message.confirmUnknown,
        bridgeMode: mode,
        tabId: sender.tab?.id,
        resolveHints: async () => ({ hints, gateArgs: message.args }),
        commandGuardrail: derivedAutomated
          ? async () => {
              const tabId = sender.tab?.id;
              const origin = sender.origin;
              if (tabId == null || !origin || origin === 'null') return false;
              const key = `commandGuardrailOn:${tabId}`;
              return (await chrome.storage.session.get(key))[key] === origin;
            }
          : undefined,
        isStale: () => modeGeneration !== generation,
        staleMessage: 'Bridge mode changed before tool call; please retry',
        dispatch: executionMeta => client.callTool(desc.name, message.args || {}, undefined, executionMeta),
        isToolError: out => Boolean(out?.isToolError),
        onError: error => {
          if (error instanceof ProtocolError && error.code === -32001) return;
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
