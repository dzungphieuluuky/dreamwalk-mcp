import { expect, it } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { McpClient, MODERN, LEGACY, ProtocolError, type RpcRequest } from '../../packages/core-protocol/src/client';
import { authenticatedProxy } from '../../apps/native-host/src/proxy';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';

it('isolates malformed definitions and describes valid tools offline', async () => {
  const requests: RpcRequest[] = [];
  const client = new McpClient('local', { async exchange(request) {
    requests.push(request);
    const inputSchema = { type: 'object' };
    const tools = [{ name: 'a', inputSchema, execution: { newer: true } }, { name: 'b', inputSchema, outputSchema: inputSchema, annotations: { readOnlyHint: true } }, { name: 'invalid', inputSchema, outputSchema: [] }];
    return { jsonrpc: '2.0', id: request.id, result: request.method === 'server/discover' ? { supportedVersions: [MODERN] } : { tools } };
  } });
  await client.connect();
  const { catalog, warnings } = await client.listTools();
  expect(catalog.manifest().map(t => t.toolName)).toEqual(['a', 'b']);
  expect(warnings).toHaveLength(1);
  expect(catalog.describe_tool({name: 'b'}).outputSchema).toEqual({type: 'object'});
  expect(requests).toHaveLength(2);
});

it('negotiates a legacy session and separates tool failures from protocol failures', async () => {
  const calls: string[] = [];
  const client = new McpClient('old', { async exchange(r) {
    calls.push(r.method);
    const envelope = { id: r.id, jsonrpc: '2.0' };
    if (r.method === 'server/discover' || r.params.name === 'missing') return { ...envelope, error: { code: -32601, message: 'Unknown method' } };
    return { ...envelope, result: r.method === 'initialize' ? { protocolVersion: LEGACY } : { isError: true, content: [] } };
  } });
  await client.connect();
  expect(calls).toEqual(['server/discover','initialize','notifications/initialized']);
  expect((await client.callTool('bad', {})).isToolError).toBe(true);
  await expect(client.callTool('missing', {})).rejects.toBeInstanceOf(ProtocolError);
});

it('rejects unauthenticated requests at the listening socket before forwarding', async () => {
  const token = '8f3a9c2e7b1d4056a2f8c3e1904b7d5e6a1c2f4839d0e7b5a1c6f2e849d03b7a';
  const calls: unknown[] = [];
  const server = authenticatedProxy(token, async message => { calls.push(message); return { jsonrpc: '2.0', id: 1, result: { supportedVersions: [MODERN] } }; });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp';
    expect((await fetch(url, {method:'POST', body:'{}'})).status).toBe(401);
    expect(calls).toHaveLength(0);
    await new McpClient('local', new StreamableHttpTransport(url, async () => token)).connect();
    expect(calls).toHaveLength(1);
  } finally { server.closeAllConnections(); server.close(); }
});
