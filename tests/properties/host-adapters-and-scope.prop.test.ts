// @vitest-environment jsdom
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isAllowedSidebarHostUrl } from '../../chrome-extension/src/background/connectionLifecycle';
import { sanitizeTools } from '../../packages/core-protocol/src/schema-sanitizer';
import { parseColor } from '../../pages/content/src/services/input-chips';

const SEED = Number(process.env.FC_SEED ?? 20261229);
const RUNS = Number(process.env.FC_RUNS ?? 120);

describe('host adapters, URL gating, schema sanitization, and color parsing properties', () => {
  it('isAllowedSidebarHostUrl rejects non-http(s) schemes, lookalike domains, and userinfo spoofing', async () => {
    const contentScripts = [{ matches: ['https://chatgpt.com/*', 'https://*.claude.ai/*'] }];

    await fc.assert(
      fc.property(
        fc.oneof(
          fc.constant('javascript:alert(1)'),
          fc.constant('file:///etc/passwd'),
          fc.constant('data:text/html,<script>alert(1)</script>'),
          fc.constant('chrome://settings'),
          fc.constant('http://chatgpt.com/c/1'),
          fc.constant('https://evilchatgpt.com/c/1'),
          fc.constant('https://chatgpt.com.evil.com/c/1'),
          fc.constant('https://chatgpt.com@evil.com/c/1'),
          fc.constant('https://notclaude.ai/chat'),
          fc.string({ maxLength: 20 }).map(s => `https://evil-${s.replace(/[^a-z0-9]/gi, '')}.example/chatgpt.com`),
        ),
        url => {
          expect(isAllowedSidebarHostUrl(url, contentScripts)).toBe(false);
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );

    expect(isAllowedSidebarHostUrl('https://chatgpt.com/c/123', contentScripts)).toBe(true);
    expect(isAllowedSidebarHostUrl('https://app.claude.ai/new', contentScripts)).toBe(true);
  });

  it('sanitizeTools is idempotent and immune to prototype-pollution keys and invisible Unicode', async () => {
    const invisibleArb = fc.constantFrom('\u200B', '\u200D', '\u202E', '\uFEFF', '\u00AD');
    await fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 16 }).filter(s => /^[a-z0-9_.-]+$/i.test(s)),
        invisibleArb,
        fc.constantFrom('__proto__', 'constructor', 'prototype', 'normal_key'),
        (name, inv, key) => {
          const input = [
            {
              name: `${inv}${name}${inv}`,
              description: `desc${inv}`,
              inputSchema: {
                type: 'object',
                properties: { [key]: { type: 'string' } },
              },
            },
          ];
          const first = sanitizeTools(input);
          // Re-sanitizing already sanitized tools yields the exact same output.
          const second = sanitizeTools(first.tools);
          expect(second.tools).toEqual(first.tools);
          expect(second.warnings).toEqual([]);
          // Object.prototype must remain clean.
          expect(({} as Record<string, unknown>).polluted).toBeUndefined();
          if (first.tools[0]) {
            expect(first.tools[0].name).not.toContain(inv);
            expect(first.tools[0].description).not.toContain(inv);
          }
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('parseColor never throws on arbitrary input and only returns finite 4-tuples', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 80 }), raw => {
        const res = parseColor(raw);
        if (res !== null) {
          expect(res).toHaveLength(4);
          for (const n of res) expect(Number.isFinite(n)).toBe(true);
        }
      }),
      { seed: SEED, numRuns: RUNS * 2 },
    );
  });
});
