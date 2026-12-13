import { describe, expect, it } from 'vitest';

import {
  classifyConnectionError,
  redactUrlQuery,
} from '../../packages/shared/lib/connection-diagnostics';

describe('classifyConnectionError', () => {
  it('maps fetch network failures to unreachable with ordered fixes', () => {
    const d = classifyConnectionError(new Error('SSE error: Failed to fetch'));
    expect(d.code).toBe('unreachable');
    expect(d.title).toContain("Can't reach");
    expect(d.fixes[0]).toContain('Start the local proxy');
  });

  it('detects timeout, 404, auth, protocol in probe order', () => {
    expect(classifyConnectionError('Request timeout after 8000ms').code).toBe('timeout');
    expect(classifyConnectionError('GET 404 Not Found /mcp').code).toBe('not_found');
    expect(classifyConnectionError('403 Forbidden').code).toBe('auth');
    expect(classifyConnectionError('protocol version negotiation failed').code).toBe('protocol');
  });

  it('flags unparseable or wrong-scheme URIs as invalid_url', () => {
    expect(classifyConnectionError('boom', { uri: 'not a url' }).code).toBe('invalid_url');
    expect(classifyConnectionError('boom', { uri: 'ftp://x.test/sse' }).code).toBe('invalid_url');
    expect(classifyConnectionError('boom', { uri: 'http://localhost:3006/sse' }).code).toBe('other');
  });

  it('redacts URL query strings from raw', () => {
    const d = classifyConnectionError('connect failed http://localhost:3006/message?sessionId=abc123&token=xyz');
    expect(d.raw).not.toContain('sessionId');
    expect(d.raw).not.toContain('xyz');
    expect(redactUrlQuery('ws://h/ws?key=1 tail')).toBe('ws://h/ws tail');
  });

  it('falls back to other for unknown errors', () => {
    expect(classifyConnectionError(undefined).code).toBe('other');
    expect(classifyConnectionError('something odd').raw).toBe('something odd');
  });
});
