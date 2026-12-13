import { traces } from './trace-store';
import type { RpcTrace } from '../../../../packages/core-protocol/src/client';
import { McpClient } from '../../../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../../../packages/core-protocol/src/streamable-http';
import { NativeMessagingTransport, installationToken } from './native-transport';

type BridgeMode = 'native' | 'loopback';
let connection: Promise<Awaited<ReturnType<typeof open>>> | undefined;
let native: NativeMessagingTransport | undefined;
// Bumped on every mode switch: stale async completions from a previous
// mode must not mutate the new mode's connection/native references.
let generation = 0;
async function open(mode: BridgeMode,trace:RpcTrace) {
  const transport = mode === 'native' ? (native = new NativeMessagingTransport()) :
    new StreamableHttpTransport('http://127.0.0.1:3006/mcp', installationToken);
  const client = new McpClient(mode, transport,trace);
  await client.connect();
  const { catalog, warnings } = await client.listTools();
  return { client, catalog, warnings };
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.mcpBridgeMode) { generation++; native?.close(); native = undefined; connection = undefined; }
});

export async function bridgeRequest(message: { op: string; turnId?:string; name?: string; args?: Record<string, unknown> }, sender: chrome.runtime.MessageSender) {
  if (sender.id !== chrome.runtime.id) throw new Error('Unknown extension sender');
  if (message.op === 'pair') {
    if (!sender.url?.startsWith(chrome.runtime.getURL('options/'))) throw new Error('Open extension settings to pair');
    return installationToken();
  }
  const { mcpBridgeMode: mode } = await chrome.storage.local.get('mcpBridgeMode');
  if (mode !== 'native' && mode !== 'loopback') throw new Error('Local bridge is disabled');
  const trace:RpcTrace=(kind,detail)=>{if(sender.tab?.id!==undefined)traces.append(sender.tab.id,{time:Date.now(),turnId:message.turnId||'connection',kind:'rpc_'+kind,detail});};
  const modeGeneration = generation;
  connection ??= open(mode,trace).catch(error => {
    if (modeGeneration === generation) { native?.close(); native = undefined; connection = undefined; }
    throw error;
  });
  const { client, catalog, warnings } = await connection;
  switch (message.op) {
    case 'list': return { manifest: catalog.manifest(), warnings };
    case 'describe': return catalog.describe_tool({ name: message.name || '' });
    case 'call':
      if (message.name === 'describe_tool') {
        const tool = catalog.describe_tool({name: String(message.args?.name)});
        return {result: {content: [{type:'text', text: JSON.stringify(tool)}]}, isToolError: false};
      }
      return client.callTool(catalog.describe_tool({name: message.name || ''}).name, message.args || {},trace);
    default: throw new Error('Unknown bridge operation');
  }
}
