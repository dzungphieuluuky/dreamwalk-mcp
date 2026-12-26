// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://gemini.google.com/app"}
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SCRIPT_PATH = resolve(__dirname, '../../chrome-extension/public/dragDropListener.js');
const SCRIPT_SOURCE = readFileSync(SCRIPT_PATH, 'utf8');
const TOKEN = 'test-drop-token-12345';

function loadListener(token?: string): HTMLScriptElement {
  const scriptEl = document.createElement('script');
  if (token !== undefined) {
    scriptEl.dataset.mcpDropToken = token;
  }
  Object.defineProperty(document, 'currentScript', {
    value: scriptEl,
    configurable: true,
  });
  new Function(SCRIPT_SOURCE)();
  delete (document as { currentScript?: unknown }).currentScript;
  return scriptEl;
}

function dispatchDropMessage(
  data: unknown,
  origin = window.location.origin,
  source: MessageEventSource | null = window,
) {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
}

async function readBlobText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise((resolveText, rejectText) => {
    const reader = new FileReader();
    reader.onload = () => resolveText(String(reader.result));
    reader.onerror = () => rejectText(reader.error);
    reader.readAsText(file);
  });
}

describe('dragDropListener', () => {
  let dropZone: HTMLDivElement;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let dispatched: Array<{ type: string; file?: File }>;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    (window as unknown as { __mcpDragListenerDispose?: () => void }).__mcpDragListenerDispose?.();
    delete (window as unknown as Record<string, unknown>).__mcpDragListener;

    document.body.innerHTML = '<div class="ql-editor"></div>';
    dropZone = document.querySelector('.ql-editor')!;
    dispatched = [];
    for (const type of ['dragenter', 'dragover', 'drop'] as const) {
      dropZone.addEventListener(type, event => {
        const dt = (event as DragEvent).dataTransfer as unknown as { files?: File[] } | undefined;
        dispatched.push({ type, file: dt?.files?.[0] });
      });
    }

    fetchSpy = vi.fn(() => {
      throw new Error('fetch must not be called');
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    // Remove listeners by verifying fresh window state isn't polluted and resetting stubs
    (window as unknown as { __mcpDragListenerDispose?: () => void }).__mcpDragListenerDispose?.();
    delete (window as unknown as Record<string, unknown>).__mcpDragListener;
    delete (document as { currentScript?: unknown }).currentScript;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('removes dataset.mcpDropToken synchronously and does not expose token on window', () => {
    const scriptEl = loadListener(TOKEN);
    expect(scriptEl.dataset.mcpDropToken).toBeUndefined();
    expect((Object.values(window) as unknown[]).includes(TOKEN)).toBe(false);
    expect((window as unknown as Record<string, unknown>).__mcpDragListener).toBe(true);
  });

  it('does not register a listener when loaded without a token', () => {
    loadListener(undefined);
    expect((window as unknown as Record<string, unknown>).__mcpDragListener).toBeUndefined();
    dispatchDropMessage({
      type: 'MCP_DROP_FILE',
      token: '',
      fileName: 'a.txt',
      fileType: 'text/plain',
      fileData: 'data:text/plain;base64,aGVsbG8=',
    });
    expect(dispatched).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('decodes valid base64 data URL with matching origin and token without calling fetch', async () => {
    const token = 'token-b64-valid';
    loadListener(token);
    const lastModified = 1700000000000;
    dispatchDropMessage({
      type: 'MCP_DROP_FILE',
      token,
      fileName: 'result.txt',
      fileType: 'text/plain',
      lastModified,
      fileData: `data:text/plain;base64,${btoa('hello from mcp')}`,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dispatched.map(d => d.type)).toEqual(['dragenter', 'dragover', 'drop']);
    const file = dispatched[2].file!;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe('result.txt');
    expect(file.type).toBe('text/plain');
    expect(file.lastModified).toBe(lastModified);
    expect(await readBlobText(file)).toBe('hello from mcp');
  });

  it('decodes non-base64 data URL with matching origin and token', async () => {
    const token = 'token-plain-valid';
    loadListener(token);
    dispatchDropMessage({
      type: 'MCP_DROP_FILE',
      token,
      fileName: 'greeting.txt',
      fileData: 'data:text/plain,hello%20world',
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dispatched.map(d => d.type)).toEqual(['dragenter', 'dragover', 'drop']);
    const file = dispatched[2].file!;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe('greeting.txt');
    expect(file.type).toBe('text/plain');
    expect(await readBlobText(file)).toBe('hello world');
  });

  it('rejects wrong origin, missing/wrong token, missing fileData, and non-data URLs', () => {
    const token = 'token-reject-cases';
    loadListener(token);

    const invalidCases: Array<{ data: unknown; origin?: string; source?: MessageEventSource | null }> = [
      // Wrong origin
      {
        origin: 'https://evil.example',
        data: {
          type: 'MCP_DROP_FILE',
          token,
          fileName: 'evil.txt',
          fileData: 'data:text/plain;base64,aGVsbG8=',
        },
      },
      // Wrong source
      {
        source: null,
        data: {
          type: 'MCP_DROP_FILE',
          token,
          fileName: 'evil.txt',
          fileData: 'data:text/plain;base64,aGVsbG8=',
        },
      },
      // Missing token
      {
        data: {
          type: 'MCP_DROP_FILE',
          fileName: 'a.txt',
          fileData: 'data:text/plain;base64,aGVsbG8=',
        },
      },
      // Wrong token
      {
        data: {
          type: 'MCP_DROP_FILE',
          token: 'wrong-token',
          fileName: 'a.txt',
          fileData: 'data:text/plain;base64,aGVsbG8=',
        },
      },
      // Missing fileData
      {
        data: {
          type: 'MCP_DROP_FILE',
          token,
          fileName: 'a.txt',
        },
      },
      // Non-data URLs
      ...[
        'https://example.com/a.txt',
        'http://localhost/a.txt',
        'blob:https://gemini.google.com/id',
        'file:///etc/passwd',
        '/relative/path',
      ].map(fileData => ({
        data: {
          type: 'MCP_DROP_FILE',
          token,
          fileName: 'a.txt',
          fileData,
        },
      })),
      // Malformed base64 / URI escapes
      {
        data: {
          type: 'MCP_DROP_FILE',
          token,
          fileName: 'bad-b64.txt',
          fileData: 'data:text/plain;base64,!!!not-base64!!!',
        },
      },
      {
        data: {
          type: 'MCP_DROP_FILE',
          token,
          fileName: 'bad-uri.txt',
          fileData: 'data:text/plain,%E0%A4%A',
        },
      },
    ];

    for (const tc of invalidCases) {
      expect(() => dispatchDropMessage(tc.data, tc.origin, tc.source)).not.toThrow();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
  });

  it('replaces the previous listener when re-injected with a new token without exposing tokens on window', () => {
    loadListener('token-old');
    loadListener('token-new');

    expect((Object.values(window) as unknown[]).includes('token-old')).toBe(false);
    expect((Object.values(window) as unknown[]).includes('token-new')).toBe(false);
    expect(Object.getOwnPropertyNames(window)).not.toContain('token-old');
    expect(Object.getOwnPropertyNames(window)).not.toContain('token-new');
    expect((window as unknown as Record<string, unknown>).__mcpDragListener).toBe(true);

    dispatchDropMessage({
      type: 'MCP_DROP_FILE',
      token: 'token-old',
      fileName: 'old.txt',
      fileType: 'text/plain',
      fileData: 'data:text/plain;base64,aGVsbG8=',
    });
    expect(dispatched).toHaveLength(0);

    dispatchDropMessage({
      type: 'MCP_DROP_FILE',
      token: 'token-new',
      fileName: 'new.txt',
      fileType: 'text/plain',
      fileData: 'data:text/plain;base64,aGVsbG8=',
    });
    expect(dispatched.map(d => d.type)).toEqual(['dragenter', 'dragover', 'drop']);
  });

  it('preserves the active listener when re-injected without a token', () => {
    loadListener('token-active');
    loadListener(undefined);

    expect((window as unknown as Record<string, unknown>).__mcpDragListener).toBe(true);

    dispatchDropMessage({
      type: 'MCP_DROP_FILE',
      token: 'token-active',
      fileName: 'active.txt',
      fileType: 'text/plain',
      fileData: 'data:text/plain;base64,aGVsbG8=',
    });
    expect(dispatched.map(d => d.type)).toEqual(['dragenter', 'dragover', 'drop']);
  });
});
