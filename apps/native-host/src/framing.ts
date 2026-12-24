import { isRecord } from '../../../packages/core-protocol/src/schema-sanitizer';

export function extractRequestId(message: unknown): string | number | null {
  if (!isRecord(message)) return null;
  const id = message.id;
  if (typeof id === 'string') return id;
  if (typeof id === 'number' && Number.isFinite(id)) return id;
  return null;
}

export function buildNativeErrorReply(
  message: unknown,
  error: unknown,
): { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } } {
  const candidateCode = isRecord(error) ? error.code : undefined;
  const code = typeof candidateCode === 'number' && Number.isFinite(candidateCode) ? candidateCode : -32603;
  const text = error instanceof Error ? error.message : String(error);
  return {
    jsonrpc: '2.0',
    id: extractRequestId(message),
    error: { code, message: text },
  };
}

export function formatNativeReply(reply: unknown, messageId: unknown, maxBytes: number): Buffer {
  const body = Buffer.from(JSON.stringify(reply), 'utf8');
  if (body.byteLength <= maxBytes) return body;
  const id =
    typeof messageId === 'string' || (typeof messageId === 'number' && Number.isFinite(messageId)) ? messageId : null;
  return Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: 'Reply exceeds Chrome native message size limit' },
    }),
    'utf8',
  );
}
