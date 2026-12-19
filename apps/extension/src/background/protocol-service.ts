import { traces } from './trace-store';
import type { RpcTrace } from '../../../../packages/core-protocol/src/client';
import { McpClient } from '../../../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../../../packages/core-protocol/src/streamable-http';
import { NativeMessagingTransport, installationToken } from './native-transport';
import { evaluateCallGate } from '../../../../chrome-extension/src/background/callGate';

type BridgeMode = 'native' | 'loopback';
let connection: Promise<Awaited<ReturnType<typeof open>>> | undefined;
let native: NativeMessagingTransport | undefined;
// Bumped on every mode switch: stale async completions from a previous
// mode must not mutate the new mode's connection/native references.
let generation = 0;
let activeTrace: RpcTrace = () => {};
async function open(mode: BridgeMode, modeGeneration: number) {
  const transport = mode === 'native'
    ? (native = new NativeMessagingTransport(() => {
        if (modeGeneration === generation) {
          native = undefined;
          connection = undefined;
        }
      }))
    : new StreamableHttpTransport('http://127.0.0.1:3006/mcp', installationToken);
  const client = new McpClient(mode, transport, (kind, detail) => activeTrace(kind, detail));
  await client.connect();
  const { catalog, warnings } = await client.listTools();
  return { client, catalog, warnings };
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.mcpBridgeMode) { generation++; native?.close(); native = undefined; connection = undefined; }
});

export async function bridgeRequest(
  message: { op: string; turnId?: string; name?: string; args?: Record<string, unknown>; automated?: boolean },
  sender: chrome.runtime.MessageSender,
) {
  if (sender.id !== chrome.runtime.id) throw new Error('Unknown extension sender');
  if (message.op === 'pair') {
    if (!sender.url?.startsWith(chrome.runtime.getURL('options/'))) throw new Error('Open extension settings to pair');
    return installationToken();
  }
  const { mcpBridgeMode: mode } = await chrome.storage.local.get('mcpBridgeMode');
  if (mode !== 'native' && mode !== 'loopback') throw new Error('Local bridge is disabled');
  const trace:RpcTrace=(kind,detail)=>{if(sender.tab?.id!==undefined)traces.append(sender.tab.id,{time:Date.now(),turnId:message.turnId||'connection',kind:'rpc_'+kind,detail});};
  activeTrace = trace;
  const modeGeneration = generation;
  connection ??= open(mode, modeGeneration).catch(error => {
    if (modeGeneration === generation) { native?.close(); native = undefined; connection = undefined; }
    throw error;
  });
  const { client, catalog, warnings } = await connection;
  if (modeGeneration !== generation) {
    throw new Error('Bridge mode changed while connecting; please retry');
  }
  switch (message.op) {
    case 'list': return { manifest: catalog.manifest(), warnings };
    case 'describe': {
      const targetName = message.name || '';
      const gateStorage = await chrome.storage.local.get('mcp_tool_enablement');
      const enabledDecision = evaluateCallGate({
        toolName: targetName,
        automated: false,
        storedEnablement: gateStorage.mcp_tool_enablement,
      });
      if (!enabledDecision.ok) {
        throw new Error(enabledDecision.reason || `Tool "${targetName}" is disabled`);
      }
      return catalog.describe_tool({ name: targetName });
    }
    case 'call': {
      if (message.name === 'describe_tool') {
        const targetName = String(message.args?.name ?? '');
        const gateStorage = await chrome.storage.local.get('mcp_tool_enablement');
        const enabledDecision = evaluateCallGate({
          toolName: targetName,
          automated: false,
          storedEnablement: gateStorage.mcp_tool_enablement,
        });
        if (!enabledDecision.ok) {
          throw new Error(enabledDecision.reason || `Tool "${targetName}" is disabled`);
        }
        const tool = catalog.describe_tool({ name: targetName });
        return {result: {content: [{type:'text', text: JSON.stringify(tool)}]}, isToolError: false};
      }
      const desc = catalog.describe_tool({ name: message.name || '' });
      const gateStorage = await chrome.storage.local.get([
        'mcp_tool_enablement',
        'mcpTrustedBridges',
        'mcpAllowedTools',
      ]);
      const ann = (desc as { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }).annotations;
      // Derive automated from trusted sender URL, never from caller payload.
      const isOptionsSender = Boolean(sender.url?.startsWith(chrome.runtime.getURL('options/')));
      const decision = evaluateCallGate({
        toolName: desc.name,
        automated: !isOptionsSender,
        bridgeMode: mode,
        readOnly: ann?.readOnlyHint === true,
        destructive: ann?.destructiveHint === true,
        storedEnablement: gateStorage.mcp_tool_enablement,
        trustedBridges: gateStorage.mcpTrustedBridges,
        allowedTools: gateStorage.mcpAllowedTools,
      });
      if (!decision.ok) {
        throw new Error(decision.reason || `Tool "${desc.name}" is not permitted`);
      }
      // Recheck generation after the gate storage await so a mode switch or disable
      // never lets an in-flight call run on the old bridge.
      if (modeGeneration !== generation) {
        throw new Error('Bridge mode changed before tool call; please retry');
      }
      try {
        return await client.callTool(desc.name, message.args || {}, trace);
      } catch (error) {
        // Loopback HTTP has no disconnect event; evict the cached client on failure
        // so the next call reconnects cleanly once the loopback host is back.
        if (mode === 'loopback' && modeGeneration === generation) {
          connection = undefined;
        }
        throw error;
      }
    }
    default: throw new Error('Unknown bridge operation');
  }
}
