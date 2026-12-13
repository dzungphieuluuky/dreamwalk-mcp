// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://chat.deepseek.com/" }
import { describe, expect, it } from 'vitest';

import { WebSocketTransport } from '../../chrome-extension/src/mcpclient/plugins/websocket/WebSocketTransport';
import { getUserTurnSelector } from '../../pages/content/src/render_prescript/src/core/config';
import { stableCallIdFallback } from '../../pages/content/src/render_prescript/src/renderer/components';

describe('stableCallIdFallback', () => {
  it('is deterministic for the same name+content and differs on change', () => {
    const a = stableCallIdFallback('read_file', '<invoke name="read_file">x</invoke>');
    const b = stableCallIdFallback('read_file', '<invoke name="read_file">x</invoke>');
    const c = stableCallIdFallback('read_file', '<invoke name="read_file">y</invoke>');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^call-[0-9a-f]+$/);
  });
});

describe('getUserTurnSelector (config-derived guard)', () => {
  it('resolves the DeepSeek host entry from WEBSITE_CONFIGS', () => {
    expect(getUserTurnSelector()).toContain('_9663006');
  });
});

describe('WebSocketTransport.connect', () => {
  it('shares one in-flight attempt and rejects instead of hanging when the socket fails before open', async () => {
    const transport = new WebSocketTransport('ws://127.0.0.1:9/');
    const first = transport.connect();
    const second = transport.connect();
    expect(second).toBe(first);
    await expect(first).rejects.toThrow(/closed before open|connection failed/i);
  });
});
