import {
  canPromoteConversation,
  normalizeConversationKey,
} from '../../../../packages/core-automation/src/conversation-scope';
import { hostBusy } from './automation-batch';
import type { ResultUsage } from '../types/plugins';
import { metricsObserver } from './metrics-observer';
import { isComposerClear } from './automation-delivery';
import type { AdapterPlugin, ChipAnchors } from '../plugins/adapter-controller';
import { createLogger } from '@extension/shared/lib/logger';
import { useAppState } from '../stores/appState';
import { generateBrowserPrimer } from '../components/sidebar/Instructions/instructionGeneratorCompact';
import { telemetry } from '../utils/telemetry';
import { loadChromeJson, saveChromeJsonImmediate } from '../stores/chromeStateStorage';

const logger = createLogger('InputChips');
let programmaticInputDepth = 0;

/**
 * Suppresses user-edit cancellation during synchronous extension-initiated DOM edits.
 * Firefox WebExtension content scripts fire `beforeinput` with `isTrusted: true` for
 * `document.execCommand('insertText')`, unlike Chromium.
 */
export function withProgrammaticInput<T>(fn: () => T): T {
  programmaticInputDepth += 1;
  try {
    return fn();
  } finally {
    programmaticInputDepth -= 1;
  }
}

export function isProgrammaticInputActive(): boolean {
  return programmaticInputDepth > 0;
}
const STAGED_CHIPS_STORAGE_KEY = 'dreamwalk.stagedChips.v1';
const MAX_PERSISTED_CONVERSATIONS = 20;
const MAX_CHIPS_PER_CONVERSATION = 50;
const MAX_PERSISTED_TOTAL_CHARS = 512 * 1024;
const PERSISTED_CHIP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
let instructionsFlushedThisSession = false;

const CHIP_HOST_OVERRIDES: Record<string, { font?: string; radius?: string }> = {
  'gemini.google.com': { font: "'Google Sans', Roboto, sans-serif", radius: '14px' },
  'aistudio.google.com': { font: "'Google Sans', Roboto, sans-serif", radius: '12px' },
  'www.perplexity.ai': { font: "'FK Grotesk Neue', ui-sans-serif, sans-serif", radius: '10px' },
  'perplexity.ai': { font: "'FK Grotesk Neue', ui-sans-serif, sans-serif", radius: '10px' },
  'openrouter.ai': { radius: '8px' },
};

type Rgba = [number, number, number, number];
let colorProbe: HTMLElement | null = null;
let colorCanvasCtx: CanvasRenderingContext2D | null | undefined;

function parseChannel(raw: string, scalePercent = false): number {
  const s = raw.trim();
  if (!s) return NaN;
  const isPct = s.endsWith('%');
  const n = Number(isPct ? s.slice(0, -1) : s);
  return Number.isFinite(n) ? (isPct ? (scalePercent ? n / 100 : (n / 100) * 255) : n) : NaN;
}

function parseColorViaCanvas(c: string): Rgba | null {
  try {
    if (colorCanvasCtx === undefined) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      colorCanvasCtx = canvas.getContext('2d', { willReadFrequently: true });
    }
    const ctx = colorCanvasCtx;
    if (!ctx) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  } catch {
    return null;
  }
}

export function parseColor(c: string, fromProbe = false): Rgba | null {
  const m = c.match(/^\s*rgba?\(([^)]+)\)\s*$/i);
  if (!m) {
    if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function' || !CSS.supports('color', c)) return null;
    if (fromProbe) return parseColorViaCanvas(c);
    colorProbe ??= document.createElement('span');
    if (!colorProbe.isConnected) {
      colorProbe.style.display = 'none';
      document.body?.appendChild(colorProbe);
    }
    colorProbe.style.color = '';
    colorProbe.style.color = c;
    return parseColor(getComputedStyle(colorProbe).color, true);
  }
  const body = m[1].trim();
  let channels: string[], alphaStr: string | undefined;
  if (body.includes(',')) {
    const raw = body.split(',').map(s => s.trim());
    if (raw.length < 3 || raw.length > 4) return null;
    channels = raw.slice(0, 3);
    alphaStr = raw[3];
  } else {
    const parts = body.split('/');
    if (parts.length > 2) return null;
    channels = parts[0].trim().split(/\s+/);
    if (channels.length !== 3) return null;
    alphaStr = parts[1]?.trim();
  }
  const out: Rgba = [
    parseChannel(channels[0]),
    parseChannel(channels[1]),
    parseChannel(channels[2]),
    alphaStr !== undefined ? parseChannel(alphaStr, true) : 1,
  ];
  return out.every(Number.isFinite) ? out : null;
}

function resolveBackground(el: HTMLElement | null): string | null {
  for (let node = el, i = 0; node && i < 12; node = node.parentElement, i++) {
    const p = parseColor(getComputedStyle(node).backgroundColor);
    if (p && p[3] > 0.05) return `rgb(${p[0]}, ${p[1]}, ${p[2]})`;
  }
  return null;
}

const isDarkColor = ([r, g, b]: Rgba) => (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
const shift = ([r, g, b]: Rgba, pct: number) => {
  const f = (c: number) => Math.round(pct >= 0 ? c + (255 - c) * (pct / 100) : c * (1 + pct / 100));
  return `rgb(${f(r)}, ${f(g)}, ${f(b)})`;
};

export type ChipSource = 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
interface Chip {
  conversationKey?: string;
  id: string;
  label: string;
  text: string;
  source: ChipSource;
  usage?: ResultUsage;
}
interface PersistedChipBucket {
  updatedAt: number;
  chips: Chip[];
}
interface PersistedChipsState {
  version: 1;
  buckets: Record<string, PersistedChipBucket>;
}
interface CaptureOptions {
  targetElement?: HTMLElement;
  source?: ChipSource;
  label?: string;
  raw?: boolean;
  blocks?: string[];
  usage?: ResultUsage[];
}

const isValidChip = (c: unknown): c is Chip =>
  !!c && typeof (c as Chip).id === 'string' && typeof (c as Chip).text === 'string';
const formatCount = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function labelFor(source: ChipSource | undefined, text: string): string {
  if (source === 'instructions') return 'MCP Instructions';
  if (source === 'tab-content') return 'Browser tabs';
  if (source === 'capture') return text.match(/^Page: (.+)$/m)?.[1].slice(0, 40) ?? 'Captured page';
  if (source !== 'tool-result') {
    const lower = text.toLowerCase();
    if (lower.includes('[start fresh session from here]') || lower.includes('<system>')) return 'MCP Instructions';
    const tabs = text.match(/^Attached (\d+) browser tabs?/);
    if (tabs) return `${tabs[1]} browser tab${tabs[1] === '1' ? '' : 's'}`;
  }
  const fr = text.match(/<function_result call_id="(\d+)"/);
  return fr ? `Tool result #${fr[1]}` : source === 'tool-result' ? 'Tool result' : 'Injected text';
}

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"${body}</svg>`;
const ICONS: Record<ChipSource, string> = {
  instructions: svg(
    ' stroke-linecap="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="8" cy="18" r="2" fill="currentColor" stroke="none"/>',
  ),
  'tool-result': svg(
    ' stroke-linecap="round" stroke-linejoin="round"><polyline points="5 8 9 12 5 16"/><line x1="12" y1="16" x2="18" y2="16"/>',
  ),
  'tab-content': svg(
    '><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18"/>',
  ),
  capture: svg(
    ' stroke-linejoin="round"><path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3"/>',
  ),
  unknown: svg(
    ' stroke-linecap="round" stroke-linejoin="round"><path d="M21 8.5l-9.2 9.2a4 4 0 0 1-5.7-5.7L15 3.2a2.5 2.5 0 0 1 3.5 3.5L9.4 15.8a1 1 0 0 1-1.4-1.4l8-8"/>',
  ),
};
const EYE_ICON = svg('><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>');
const ACCENTS: Record<ChipSource, string> = {
  instructions: '99 102 241',
  'tool-result': '16 185 129',
  'tab-content': '14 165 233',
  capture: '245 158 11',
  unknown: '100 116 139',
};

const CHIP_STYLES = `
:host { --host-font: system-ui, -apple-system, sans-serif; --host-font-size: 13px; --host-fg: #1f1f1f; --host-radius: 10px; --chip-bg: #f1f3f4; --chip-bg-hover: #e8eaed; --chip-border: rgba(0,0,0,.14); --chip-muted: rgba(0,0,0,.55); }
.bar { display: flex; flex-wrap: wrap; gap: 6px; padding: 4px 0; position: relative; }
.chip { display: inline-flex; align-items: center; gap: 6px; max-width: 260px; font-family: var(--host-font); border-radius: var(--host-radius); padding: 3px 6px 3px 5px; cursor: pointer; border: 1px solid var(--chip-border); background: var(--chip-bg); color: var(--host-fg); box-shadow: inset 2px 0 0 rgb(var(--accent) / 0.55); transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease; }
.chip:hover { background: var(--chip-bg-hover); box-shadow: inset 2px 0 0 rgb(var(--accent) / 0.85), 0 1px 4px rgba(0,0,0,.12); }
.chip-roundel { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; flex-shrink: 0; border-radius: 999px; background: rgb(var(--accent) / 0.16); color: rgb(var(--accent)); }
.chip-roundel svg, .chip-eye svg { width: 14px; height: 14px; display: block; }
.chip-text { display: flex; flex-direction: column; min-width: 0; line-height: 1.2; }
.chip-label { font-size: min(var(--host-font-size), 12px); font-weight: 500; color: var(--host-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip-detail { font-size: 10px; color: var(--chip-muted); }
.chip-eye, .chip-x { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; flex-shrink: 0; border-radius: 999px; color: var(--chip-muted); cursor: pointer; transition: opacity 150ms ease, background 150ms ease, color 150ms ease; }
.chip-eye { opacity: 0; } .chip-x { font-size: 15px; font-weight: 700; line-height: 1; opacity: 0.55; }
.chip:hover .chip-eye, .chip:hover .chip-x { opacity: 1; }
.chip-eye:hover, .chip-x:hover { background: rgb(var(--accent) / 0.18); color: rgb(var(--accent)); }
`;

const OVERLAY_STYLES = `
:host { --host-font: system-ui, -apple-system, sans-serif; --host-fg: #1f1f1f; --host-radius: 10px; --chip-bg: #f1f3f4; --chip-border: rgba(0,0,0,.14); --chip-muted: rgba(0,0,0,.55); --popover-bg: #fff; }
.preview { position: fixed; z-index: 2147483646; max-width: 440px; border-radius: max(var(--host-radius), 10px); overflow: hidden; border: 1px solid var(--chip-border); background: var(--popover-bg); color: var(--host-fg); box-shadow: 0 6px 24px rgba(0,0,0,.22); font-family: var(--host-font); }
.preview-header { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--chip-border); background: var(--chip-bg); }
.preview-roundel { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; flex-shrink: 0; border-radius: 999px; background: rgb(var(--accent) / 0.16); color: rgb(var(--accent)); }
.preview-roundel svg { width: 14px; height: 14px; display: block; }
.preview-title { font-size: 12px; font-weight: 600; color: var(--host-fg); }
.preview-count { font-size: 11px; color: var(--chip-muted); }
.preview-close { margin-left: auto; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 999px; font-size: 15px; font-weight: 700; line-height: 1; color: var(--chip-muted); cursor: pointer; transition: background 150ms ease, color 150ms ease; }
.preview-close:hover { background: rgb(var(--accent) / 0.18); color: rgb(var(--accent)); }
.preview-body { max-height: 240px; overflow: auto; white-space: pre-wrap; font: 12px monospace; padding: 10px; color: var(--host-fg); }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeAction(
  className: string,
  label: string,
  onClick: () => void,
  content: string,
  isHtml = false,
): HTMLElement {
  const node = el('span', className);
  node.setAttribute('role', 'button');
  node.setAttribute('aria-label', label);
  if (isHtml) node.innerHTML = content;
  else node.textContent = content;
  node.addEventListener('click', e => {
    e.stopPropagation();
    onClick();
  });
  return node;
}

function createShadowHost(id: string, styles: string): { host: HTMLElement; shadow: ShadowRoot } {
  const host = document.createElement('div');
  host.id = id;
  const shadow = host.attachShadow({ mode: 'open' }),
    style = document.createElement('style');
  style.textContent = styles;
  shadow.appendChild(style);
  return { host, shadow };
}

class InputChipManager {
  private chips: Chip[] = [];
  private adapter: AdapterPlugin | null = null;
  private flushing = false;
  private listenersAttached = false;
  private openPreviewChipId: string | null = null;
  private host: HTMLElement | null = null;
  private bar: HTMLElement | null = null;
  private shadow: ShadowRoot | null = null;
  private overlayHost: HTMLElement | null = null;
  private overlayShadow: ShadowRoot | null = null;
  private watchdog: number | null = null;
  private themeVars: Record<string, string> = {};
  private persistQueue: Promise<void> = Promise.resolve();

  private mutatePersistedBuckets(mutator: (buckets: Record<string, PersistedChipBucket>) => void): Promise<void> {
    const run = this.persistQueue
      .then(async () => {
        const raw = await loadChromeJson<PersistedChipsState>(STAGED_CHIPS_STORAGE_KEY);
        const state: PersistedChipsState =
          raw?.version === 1 && raw.buckets && typeof raw.buckets === 'object' ? raw : { version: 1, buckets: {} };
        mutator(state.buckets);
        await saveChromeJsonImmediate(STAGED_CHIPS_STORAGE_KEY, this.prunePersistedState(state));
      })
      .catch(error => logger.error('Failed to persist staged chips', error));
    this.persistQueue = run;
    return run;
  }

  private prunePersistedState(state: PersistedChipsState, now = Date.now()): PersistedChipsState {
    const entries: Array<{ key: string; bucket: PersistedChipBucket }> = [];
    for (const [key, b] of Object.entries(state.buckets)) {
      if (!b || typeof b.updatedAt !== 'number' || !Array.isArray(b.chips) || now - b.updatedAt > PERSISTED_CHIP_TTL_MS)
        continue;
      const valid = b.chips.filter(isValidChip);
      if (valid.length)
        entries.push({ key, bucket: { updatedAt: b.updatedAt, chips: valid.slice(-MAX_CHIPS_PER_CONVERSATION) } });
    }
    entries.sort((a, b) => b.bucket.updatedAt - a.bucket.updatedAt);
    const bounded = entries.slice(0, MAX_PERSISTED_CONVERSATIONS);
    let totalChars = bounded.reduce((sum, e) => sum + e.bucket.chips.reduce((s, c) => s + c.text.length, 0), 0);
    while (totalChars > MAX_PERSISTED_TOTAL_CHARS && bounded.length) {
      const oldest = bounded[bounded.length - 1];
      const removed = oldest.bucket.chips.shift();
      if (removed) totalChars -= removed.text.length;
      if (!oldest.bucket.chips.length) bounded.pop();
    }
    const buckets: Record<string, PersistedChipBucket> = {};
    for (const entry of bounded) buckets[entry.key] = entry.bucket;
    return { version: 1, buckets };
  }

  private mergeChipsById(existing: Chip[], incoming: Chip[], key: string): Chip[] {
    const seen = new Set<string>(),
      merged: Chip[] = [];
    for (const chip of [...existing, ...incoming])
      if (!seen.has(chip.id)) {
        seen.add(chip.id);
        merged.push({ ...chip, conversationKey: key });
      }
    return merged;
  }

  private writeBucket(key: string, chips: Chip[]): Promise<void> {
    const snapshot = chips.map(c => ({ ...c, conversationKey: key }));
    return this.mutatePersistedBuckets(b => {
      if (snapshot.length) b[key] = { updatedAt: Date.now(), chips: snapshot };
      else delete b[key];
    });
  }

  private syncKeyBucket(key: string): void {
    void this.writeBucket(
      key,
      this.chips.filter(c => (c.conversationKey ?? key) === key),
    );
  }

  async restoreForAdapter(adapter: AdapterPlugin): Promise<number> {
    this.discardStaleResults();
    const key = normalizeConversationKey(location.href);
    await this.persistQueue;
    const raw = await loadChromeJson<PersistedChipsState>(STAGED_CHIPS_STORAGE_KEY);
    if (normalizeConversationKey(location.href) !== key) return 0;
    const bucket = raw?.version === 1 && raw.buckets && typeof raw.buckets === 'object' ? raw.buckets[key] : undefined;
    if (
      !bucket ||
      typeof bucket.updatedAt !== 'number' ||
      !Array.isArray(bucket.chips) ||
      !bucket.chips.length ||
      Date.now() - bucket.updatedAt > PERSISTED_CHIP_TTL_MS
    )
      return 0;
    const existingIds = new Set(this.chips.map(c => c.id));
    let added = 0;
    for (const chip of bucket.chips)
      if (isValidChip(chip) && !existingIds.has(chip.id)) {
        existingIds.add(chip.id);
        this.chips.push({ ...chip, conversationKey: key });
        added++;
      }
    if (!this.chips.length) return 0;
    this.adapter = adapter;
    this.ensureListeners();
    this.ensureWatchdog();
    const anchors = adapter.getChipAnchors?.();
    if (anchors) this.ensureUI(anchors);
    return added;
  }

  async clearPersistedForTests(): Promise<void> {
    this.teardown();
    await this.persistQueue;
    await saveChromeJsonImmediate(STAGED_CHIPS_STORAGE_KEY, { version: 1, buckets: {} });
  }

  tryCapture(adapter: AdapterPlugin, text: string, options?: CaptureOptions): boolean {
    if (this.flushing || options?.raw) return false;
    const anchors = adapter.getChipAnchors?.();
    if (
      !anchors ||
      (options?.targetElement &&
        options.targetElement !== anchors.input &&
        !anchors.input.contains(options.targetElement))
    )
      return false;
    this.discardStaleResults();
    const key = normalizeConversationKey(location.href);
    const items = options?.blocks?.length ? options.blocks : [text];
    for (const [index, itemText] of items.entries()) {
      this.chips.push({
        conversationKey: key,
        id: crypto.randomUUID(),
        label:
          items.length === 1
            ? (options?.label ?? labelFor(options?.source, itemText))
            : labelFor(options?.source, itemText),
        text: itemText,
        source: options?.source ?? 'unknown',
        usage: options?.usage?.[index],
      });
    }
    this.syncKeyBucket(key);
    this.adapter = adapter;
    this.ensureUI(anchors);
    this.ensureListeners();
    this.ensureWatchdog();
    for (let i = 0; i < items.length; i++) telemetry('chip');
    return true;
  }

  hasPendingChips(adapter?: AdapterPlugin | null): boolean {
    this.discardStaleResults();
    return this.chips.length > 0 && (!adapter || this.adapter === adapter);
  }

  private discardStaleResults(): void {
    const nextKey = normalizeConversationKey(location.href);
    const kept: Chip[] = [];
    const promotedFrom = new Set<string>();
    const shelvedByKey = new Map<string, Chip[]>();
    for (const chip of this.chips) {
      if (chip.conversationKey === undefined || chip.conversationKey === nextKey) kept.push(chip);
      else if (canPromoteConversation(chip.conversationKey, nextKey)) {
        promotedFrom.add(chip.conversationKey);
        chip.conversationKey = nextKey;
        kept.push(chip);
      } else {
        const list = shelvedByKey.get(chip.conversationKey) ?? [];
        list.push(chip);
        shelvedByKey.set(chip.conversationKey, list);
      }
    }
    if (!promotedFrom.size && !shelvedByKey.size) return;
    const keptSnap = kept.map(c => ({ ...c }));
    const shelvedSnap = [...shelvedByKey].map(([k, list]) => [k, list.map(c => ({ ...c }))] as const);
    void this.mutatePersistedBuckets(buckets => {
      const now = Date.now();
      const put = (k: string, merged: Chip[]) => {
        if (merged.length) buckets[k] = { updatedAt: now, chips: merged };
        else delete buckets[k];
      };
      for (const oldKey of promotedFrom) {
        put(nextKey, this.mergeChipsById(buckets[oldKey]?.chips ?? [], keptSnap, nextKey));
        delete buckets[oldKey];
      }
      for (const [oldKey, list] of shelvedSnap)
        put(oldKey, this.mergeChipsById(buckets[oldKey]?.chips ?? [], list, oldKey));
    });
    this.chips = kept;
    if (kept.length) this.renderBar();
    else if (shelvedByKey.size) this.teardown();
  }

  async flushBeforeSubmit(adapter: AdapterPlugin, captureText?: string): Promise<boolean> {
    if (this.flushing) return false;
    this.discardStaleResults();
    if (
      captureText !== undefined &&
      (this.chips.length !== 1 ||
        this.chips[0].source !== 'capture' ||
        this.chips[0].text !== captureText ||
        !isComposerClear(adapter))
    )
      return false;
    if (!this.chips.length) return true;
    if (adapter !== this.adapter || hostBusy()) return false;
    const flushKey = normalizeConversationKey(location.href);
    const flushed = this.chips;
    const payload = this.composePayload(flushed);
    this.chips = [];
    this.renderBar();
    this.flushing = true;
    try {
      if (!(await adapter.insertText?.(payload))) throw Error('Adapter rejected chip insertion');
      this.syncKeyBucket(flushKey);
      if (flushed.some(c => c.source === 'instructions')) instructionsFlushedThisSession = true;
      await new Promise(r => setTimeout(r, 300));
    } catch (error) {
      logger.error('Chip insertion failed', error);
      const restored = this.adapter === adapter ? (this.chips = [...flushed, ...this.chips]) : flushed;
      if (this.adapter === adapter) this.renderBar();
      void this.writeBucket(
        flushKey,
        restored.filter(c => (c.conversationKey ?? flushKey) === flushKey),
      );
      return false;
    } finally {
      this.flushing = false;
    }
    if (!this.chips.length) {
      this.removeListeners();
      this.stopWatchdog();
      this.removeUI();
    }
    const input = adapter.getChipAnchors?.()?.input;
    if (input && normalizeConversationKey(location.href) === flushKey) {
      metricsObserver.markPromptSubmitted(
        'manual',
        input,
        flushed.flatMap(chip => chip.usage ?? []),
      );
    }
    return captureText === undefined || (!this.chips.length && isComposerClear(adapter, payload));
  }

  private composePayload(flushed: Chip[]): string {
    const bySource = (s: ChipSource) => flushed.filter(c => c.source === s);
    const sections: string[] = [];
    const instructions = bySource('instructions');
    if (instructions.length) sections.push(instructions.map(c => c.text).join('\n\n'));
    const context = [...bySource('tab-content'), ...bySource('capture')];
    if (context.length && !instructions.length && !instructionsFlushedThisSession) {
      const state = useAppState.getState();
      const primer = generateBrowserPrimer(state.availableTools.filter(t => state.isToolEnabled(t.name)));
      if (primer) sections.push(primer);
    }
    if (context.length) sections.push(context.map(c => `[Attached: ${c.label}]\n${c.text}`).join('\n\n'));
    for (const s of ['tool-result', 'unknown'] as const) {
      const list = bySource(s);
      if (list.length) sections.push(list.map(c => c.text).join('\n\n'));
    }
    const body = sections.join('\n\n');
    return body ? `\n\n---\n${body}` : '';
  }

  teardown(): void {
    this.chips = [];
    this.openPreviewChipId = null;
    this.removeUI();
    this.removeListeners();
    this.stopWatchdog();
    if (colorProbe?.isConnected) {
      colorProbe.remove();
    }
    colorProbe = null;
    this.adapter = null;
    this.flushing = false;
  }

  private ensureUI(anchors: ChipAnchors): void {
    if (!this.host) {
      const { host, shadow } = createShadowHost('mcp-input-chips-host', CHIP_STYLES),
        bar = el('div', 'bar');
      shadow.appendChild(bar);
      this.host = host;
      this.shadow = shadow;
      this.bar = bar;
    }
    if (this.host.parentElement !== anchors.container) anchors.container.prepend(this.host);
    this.applyHostTheme(anchors);
    this.renderBar();
  }

  private applyHostTheme(anchors: ChipAnchors): void {
    if (!this.host) return;
    const csInput = getComputedStyle(anchors.input),
      csContainer = getComputedStyle(anchors.container);
    const surfaceStr = resolveBackground(anchors.container) ?? resolveBackground(anchors.input) ?? 'rgb(255, 255, 255)';
    const surface = parseColor(surfaceStr) ?? [255, 255, 255, 1];
    const dark = isDarkColor(surface);
    const fgStr = csInput.color || csContainer.color || (dark ? 'rgb(227, 227, 227)' : 'rgb(31, 31, 31)');
    const fg = parseColor(fgStr) ?? (dark ? [227, 227, 227, 1] : [31, 31, 31, 1]);
    const override = CHIP_HOST_OVERRIDES[location.hostname];
    this.themeVars = {
      '--host-font':
        override?.font ?? (csInput.fontFamily || csContainer.fontFamily || 'system-ui, -apple-system, sans-serif'),
      '--host-font-size': csInput.fontSize && csInput.fontSize !== '0px' ? csInput.fontSize : '13px',
      '--host-fg': fgStr,
      '--host-surface': surfaceStr,
      '--host-radius': override?.radius ?? `${Math.min(Math.max(parseFloat(csContainer.borderRadius) || 0, 6), 14)}px`,
      '--chip-bg': shift(surface, dark ? 6 : -6),
      '--chip-bg-hover': shift(surface, dark ? 12 : -11),
      '--chip-border': `rgba(${fg[0]}, ${fg[1]}, ${fg[2]}, 0.14)`,
      '--chip-muted': `rgba(${fg[0]}, ${fg[1]}, ${fg[2]}, 0.62)`,
      '--popover-bg': shift(surface, dark ? 8 : 0),
    };
    this.applyThemeVars(this.host);
    if (this.overlayHost) this.applyThemeVars(this.overlayHost);
  }

  private applyThemeVars(target: HTMLElement): void {
    for (const [k, v] of Object.entries(this.themeVars)) target.style.setProperty(k, v);
  }

  private closePreview(): void {
    this.openPreviewChipId = null;
    this.removeOutsideClose();
  }

  private renderBar(): void {
    if (!this.bar) return;
    if (this.openPreviewChipId && !this.chips.some(c => c.id === this.openPreviewChipId)) this.closePreview();
    this.bar.textContent = '';
    for (const chip of this.chips) {
      const pill = el('button', 'chip');
      pill.type = 'button';
      pill.dataset.chipId = chip.id;
      pill.style.setProperty('--accent', ACCENTS[chip.source]);
      pill.setAttribute('aria-haspopup', 'dialog');
      pill.setAttribute('aria-expanded', String(this.openPreviewChipId === chip.id));
      const roundel = el('span', 'chip-roundel');
      roundel.innerHTML = ICONS[chip.source];
      const text = el('span', 'chip-text');
      text.append(
        el('span', 'chip-label', chip.label),
        el('span', 'chip-detail', `${formatCount(chip.text.length)} chars`),
      );
      pill.append(
        roundel,
        text,
        makeAction('chip-eye', 'Preview contents', () => this.togglePreview(chip.id), EYE_ICON, true),
        makeAction('chip-x', `Remove ${chip.label}`, () => this.removeChip(chip.id), '×'),
      );
      pill.addEventListener('click', e => {
        e.stopPropagation();
        this.togglePreview(chip.id);
      });
      this.bar.appendChild(pill);
    }
    this.renderPreview();
  }

  private renderPreview(): void {
    this.overlayShadow?.querySelector('.preview')?.remove();
    if (!this.openPreviewChipId) return this.removeOverlay();
    const chip = this.chips.find(c => c.id === this.openPreviewChipId);
    const pill = this.bar?.querySelector<HTMLElement>(`[data-chip-id="${this.openPreviewChipId}"]`);
    if (!chip || !pill) return;
    if (!this.overlayHost) {
      const { host, shadow } = createShadowHost('mcp-input-chips-overlay', OVERLAY_STYLES);
      document.body.appendChild(host);
      this.overlayHost = host;
      this.overlayShadow = shadow;
      this.applyThemeVars(host);
    }
    const dialog = el('div', 'preview');
    dialog.setAttribute('role', 'dialog');
    dialog.style.setProperty('--accent', ACCENTS[chip.source]);
    const header = el('div', 'preview-header');
    const roundel = el('span', 'preview-roundel');
    roundel.innerHTML = ICONS[chip.source];
    header.append(
      roundel,
      el('span', 'preview-title', chip.label),
      el('span', 'preview-count', `${formatCount(chip.text.length)} chars`),
      makeAction('preview-close', 'Close preview', () => this.togglePreview(chip.id), '×'),
    );
    dialog.append(header, el('div', 'preview-body', chip.text));
    this.overlayShadow!.appendChild(dialog);
    this.positionPreview(dialog, pill.getBoundingClientRect());
  }

  private positionPreview(dialog: HTMLElement, anchor: DOMRect): void {
    const margin = 8,
      gap = 4,
      { width, height } = dialog.getBoundingClientRect();
    const above = anchor.top,
      below = window.innerHeight - anchor.bottom;
    const rawTop = above >= height + gap || above >= below ? anchor.top - height - gap : anchor.bottom + gap;
    dialog.style.left = `${Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin))}px`;
    dialog.style.top = `${Math.max(margin, Math.min(rawTop, window.innerHeight - height - margin))}px`;
  }

  private removeOverlay(): void {
    this.overlayHost?.remove();
    this.overlayHost = this.overlayShadow = null;
  }
  private togglePreview(chipId: string): void {
    this.openPreviewChipId = this.openPreviewChipId === chipId ? null : chipId;
    if (this.openPreviewChipId) this.ensureOutsideClose();
    else this.removeOutsideClose();
    this.renderBar();
  }

  private removeChip(chipId: string): void {
    const key = this.chips.find(c => c.id === chipId)?.conversationKey ?? normalizeConversationKey(location.href);
    this.chips = this.chips.filter(c => c.id !== chipId);
    if (this.openPreviewChipId === chipId) this.closePreview();
    this.syncKeyBucket(key);
    if (!this.chips.length) this.teardown();
    else this.renderBar();
  }

  private removeUI(): void {
    this.removeOutsideClose();
    this.removeOverlay();
    this.host?.remove();
    this.host = this.shadow = this.bar = null;
  }

  private outsideClose = (e: Event): void => {
    if (!this.openPreviewChipId) return;
    const path = e.composedPath();
    if ((this.host && path.includes(this.host)) || (this.overlayHost && path.includes(this.overlayHost))) return;
    this.closePreview();
    this.renderBar();
  };
  private onEscKeydown = (e: KeyboardEvent): void => {
    if (!this.openPreviewChipId || e.key !== 'Escape') return;
    e.stopPropagation();
    this.closePreview();
    this.renderBar();
  };
  private ensureOutsideClose(): void {
    document.addEventListener('click', this.outsideClose, true);
    document.addEventListener('keydown', this.onEscKeydown, true);
  }
  private removeOutsideClose(): void {
    document.removeEventListener('click', this.outsideClose, true);
    document.removeEventListener('keydown', this.onEscKeydown, true);
  }

  private interceptSubmit(e: Event, matches: (anchors: ChipAnchors) => boolean): void {
    this.discardStaleResults();
    if (!this.chips.length || this.flushing || !this.adapter || hostBusy()) return;
    const anchors = this.adapter.getChipAnchors?.();
    if (!anchors || !matches(anchors)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    void this.adapter.submitForm?.();
  }
  private onKeydown = (e: KeyboardEvent): void => {
    if (!e.isTrusted || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    this.interceptSubmit(e, a => !!(e.target instanceof Node && a.input.contains(e.target)));
  };
  private onClick = (e: MouseEvent): void => {
    if (!e.isTrusted) return;
    const target = e.target as Element | null;
    this.interceptSubmit(e, a =>
      Boolean(target && (target.closest?.(a.submitButtonSelector) || a.isSubmitTarget?.(target))),
    );
  };
  private ensureListeners(): void {
    if (this.listenersAttached) return;
    document.addEventListener('keydown', this.onKeydown, true);
    document.addEventListener('click', this.onClick, true);
    this.listenersAttached = true;
  }
  private removeListeners(): void {
    if (!this.listenersAttached) return;
    document.removeEventListener('keydown', this.onKeydown, true);
    document.removeEventListener('click', this.onClick, true);
    this.listenersAttached = false;
  }

  private ensureWatchdog(): void {
    if (this.watchdog != null) return;
    this.watchdog = window.setInterval(() => {
      if (!this.chips.length) return this.stopWatchdog();
      if (typeof document !== 'undefined' && document.hidden === true) return;
      this.discardStaleResults();
      if (!this.chips.length) return this.stopWatchdog();
      const anchors = this.adapter?.getChipAnchors?.();
      if (!anchors) return this.removeUI();
      if (!this.host?.isConnected || this.host.parentElement !== anchors.container) this.ensureUI(anchors);
    }, 800);
  }
  private stopWatchdog(): void {
    if (this.watchdog != null) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }
}

export const inputChips = new InputChipManager();
