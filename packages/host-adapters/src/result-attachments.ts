// An adapter may report success as soon as it dispatches a drop. Require the host
// to render the unique filename before treating the result as ready to send.
const previews = [
  'gem-attachment',
  'uploader-file-preview',
  'ms-file-chunk',
  '.file-preview-container',
  '.uploader-preview-container',
  '[data-test-id*="file-preview"]',
  '[data-test-id="uploaded-file"]',
  '.file-preview',
  '.attachment-preview',
  '.file-attachment',
  '.uploaded-file',
  '.file-chip',
  '.file-upload-preview',
  '.xap-filed-upload-preview',
  '.prompt-input-file-list',
  '[data-testid*="attachment"]',
  '[data-testid*="file-preview"]',
  '[class*="ChatInput-module__attachment"]',
].join(',');
const uploadBusySelector = [
  'progress:not([value="100"]):not([value="1"][max="1"])',
  '[role="progressbar"]:not([aria-valuenow="100"])',
  '[aria-busy="true"]',
  '[data-uploading="true"]',
  '[data-state="uploading"]',
].join(',');
const uploadErrorSelector = [
  '[data-state="error"]',
  '[data-state="failed"]',
  '[data-upload-status="failed"]',
  '[data-testid*="upload-error"]',
  '.upload-error',
  '.upload-failed',
].join(',');
const blocked = `${uploadBusySelector}, ${uploadErrorSelector}`;
const ignoredAncestors = '.function-block, user-query, model-response, ms-chat-turn';

export type AttachmentWaitStatus = 'attached' | 'failed' | 'unknown';
export type AttachmentConfirmMode = 'name' | 'count' | 'input';
export type AttachmentWaitReason =
  | 'name_match'
  | 'chip_count_increased'
  | 'input_files_ready'
  | 'upload_error'
  | 'missing_picker'
  | 'dispatch_failed'
  | 'no_chip_timeout'
  | 'busy_timeout'
  | 'aborted';

export interface AttachmentWaitResult {
  status: AttachmentWaitStatus;
  confirmedBy?: AttachmentConfirmMode;
  reason: AttachmentWaitReason;
}

export interface WaitForAttachmentOptions {
  container?: HTMLElement | null;
  fileInput?: HTMLInputElement | null;
  baselineCount?: number;
  findSubmitButton?: () => HTMLButtonElement | null;
  noChipTimeoutMs?: number;
  busyTimeoutMs?: number;
  inputSettleMs?: number;
  pollMs?: number;
}

export const attachmentOutcomes = new WeakMap<File, AttachmentWaitResult>();

export function recordAttachmentOutcome(file: File, outcome: AttachmentWaitResult): void {
  attachmentOutcomes.set(file, outcome);
}

const isVisible = (el: Element) => {
  if (!el.getClientRects().length) return false;
  const cs = getComputedStyle(el);
  return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
};

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function splitFileName(fileName: string): { stem: string; ext: string; hasExt: boolean } {
  const dotIdx = fileName.lastIndexOf('.');
  const hasExt = dotIdx > 0 && dotIdx < fileName.length - 1;
  return {
    stem: hasExt ? fileName.slice(0, dotIdx) : fileName,
    ext: hasExt ? fileName.slice(dotIdx + 1).toLowerCase() : '',
    hasExt,
  };
}

export function matchesFilenameText(text: string, fileName: string): boolean {
  if (!text || !fileName) return false;
  const exactRe = new RegExp(`(?:^|[^\\w.-])${escapeRegex(fileName)}(?:$|[^\\w.-])`);
  if (exactRe.test(text)) return true;

  const { stem, ext } = splitFileName(fileName);
  if (stem.length < 8) return false;

  const tokenRe = /([^\s"'<>]+?)(?:…|\.{3})([^\s"'<>]*)/g;
  for (const match of text.matchAll(tokenRe)) {
    const prefix = match[1];
    const suffix = match[2];
    if (suffix) {
      if (
        prefix.length >= 6 &&
        fileName.startsWith(prefix) &&
        (fileName.endsWith(suffix) || (ext && suffix.toLowerCase() === `.${ext}`))
      ) {
        return true;
      }
    } else if (prefix.length >= 8 && (stem.startsWith(prefix) || fileName.startsWith(prefix))) {
      return true;
    }
  }
  return false;
}

export function hasVisibleUploadError(container?: HTMLElement | null): boolean {
  const scope = container ?? document;
  const nodes = Array.from(scope.querySelectorAll(uploadErrorSelector));
  if (container?.matches(uploadErrorSelector)) nodes.unshift(container);
  return nodes.some(el => isVisible(el) && !el.closest(ignoredAncestors));
}

export function hasVisibleUploadBusy(container?: HTMLElement | null): boolean {
  const scope = container ?? document;
  const selector = container?.matches('.esoFne')
    ? `${uploadBusySelector}, [role="progressbar"], progress`
    : uploadBusySelector;
  const nodes = Array.from(scope.querySelectorAll(selector));
  if (container?.matches(selector)) nodes.unshift(container);
  return nodes.some(el => isVisible(el) && !el.closest(ignoredAncestors));
}

function hasVisibleError(el: Element): boolean {
  return el.matches(uploadErrorSelector) || Array.from(el.querySelectorAll(uploadErrorSelector)).some(isVisible);
}

export function countVisiblePreviews(container?: HTMLElement | null): number {
  if (container?.matches('.esoFne')) {
    return Array.from(container.querySelectorAll<HTMLElement>('.iLxK4c')).filter(
      el => isVisible(el) && !hasVisibleError(el),
    ).length;
  }
  const scope = container ?? document;
  const nodes = Array.from(scope.querySelectorAll<HTMLElement>(previews)).filter(
    el => isVisible(el) && !el.closest(ignoredAncestors) && !hasVisibleError(el),
  );
  // Exclude wrapper containers that contain another visible preview node.
  return nodes.filter(el => !nodes.some(other => other !== el && el.contains(other))).length;
}

export function inputHasFile(input: HTMLInputElement | null | undefined, fileName: string): boolean {
  if (!input?.files?.length) return false;
  return Array.from(input.files).some(f => f.name === fileName);
}

function isSubmitEnabled(findSubmitButton?: () => HTMLButtonElement | null): boolean {
  const btn = findSubmitButton?.();
  if (!btn) return false;
  return (
    isVisible(btn) &&
    !btn.disabled &&
    !btn.matches(':disabled, [disabled], [aria-disabled="true"], .disabled, .ds-button--disabled')
  );
}

export function resultFile(text: string, callId?: string) {
  const id = (callId || 'result').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  return new File([text], `mcp-${id}-${crypto.randomUUID().slice(0, 8)}.txt`, { type: 'text/plain;charset=utf-8' });
}

export function attachmentsReady(names: string[], container?: HTMLElement | null) {
  if (!names.length) return false;
  if (container?.matches('.esoFne')) {
    const chips = Array.from(container.querySelectorAll<HTMLElement>('.iLxK4c')).filter(isVisible);
    if (Array.from(container.querySelectorAll(blocked + ', [role="progressbar"], progress')).some(isVisible))
      return false;
    return names.every(name =>
      chips.some(chip =>
        Array.from(chip.querySelectorAll('.zrI2ad, [aria-label]')).some(
          node =>
            isVisible(node) &&
            (matchesFilenameText(node.textContent?.trim() ?? '', name) ||
              matchesFilenameText(node.getAttribute('aria-label')?.trim() ?? '', name)),
        ),
      ),
    );
  }
  const roots = Array.from(document.querySelectorAll<HTMLElement>(previews));
  if (container && container !== document.body && !container.querySelector('[contenteditable="true"], textarea')) {
    roots.push(container);
  }
  const extractText = (el: HTMLElement) => {
    const labels = [el, ...el.querySelectorAll('[title],[aria-label],[data-file-name]')]
      .filter(isVisible)
      .map(node =>
        [node.getAttribute('title'), node.getAttribute('aria-label'), node.getAttribute('data-file-name')].join(' '),
      );
    return [el.innerText, ...labels].join(' ');
  };
  // Gemini Lumi displays the filename stem and extension in separate spans.
  const matchesFile = (el: HTMLElement, name: string) => {
    if (!el.matches('gem-attachment')) return matchesFilenameText(extractText(el), name);
    const stemEl = el.querySelector('.gem-attachment-text');
    const extEl = el.querySelector('.gem-attachment-extension-label');
    if (!stemEl || !extEl || !isVisible(stemEl) || !isVisible(extEl)) return false;
    const stemText = stemEl.textContent?.trim() ?? '';
    const extText = extEl.textContent?.trim().toLowerCase() ?? '';
    const { stem, ext, hasExt } = splitFileName(name);
    if (!hasExt || extText !== ext) return false;
    if (stemText === stem) return true;
    return (
      stem.length >= 8 && (stemText.includes('…') || stemText.includes('...')) && matchesFilenameText(stemText, stem)
    );
  };
  const seen = new Set<string>();
  for (const root of roots) {
    if (!isVisible(root) || root.closest(ignoredAncestors)) continue;
    const matches = names.filter(name => matchesFile(root, name));
    if (!matches.length) continue;
    // Only defer to a visible descendant preview when that descendant itself carries the filename.
    const descendants = Array.from(root.querySelectorAll<HTMLElement>(previews)).filter(isVisible);
    const ownMatches = matches.filter(name => !descendants.some(child => matchesFile(child, name)));
    if (!ownMatches.length) continue;
    if (root.matches(blocked) || Array.from(root.querySelectorAll(blocked)).some(isVisible)) return false;
    for (const name of ownMatches) seen.add(name);
  }
  return names.every(name => seen.has(name));
}

export function uploadToInput(input: HTMLInputElement, file: File) {
  const transfer = new DataTransfer();
  if (input.multiple && input.files?.length) {
    for (const existing of Array.from(input.files)) {
      if (existing.name !== file.name) transfer.items.add(existing);
    }
  }
  transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

export async function waitForAttachmentResult(
  name: string,
  current: () => boolean,
  options?: WaitForAttachmentOptions,
): Promise<AttachmentWaitResult> {
  const container = options?.container ?? null;
  const noChipTimeoutMs = options?.noChipTimeoutMs ?? 6_000;
  const busyTimeoutMs = options?.busyTimeoutMs ?? 30_000;
  const inputSettleMs = options?.inputSettleMs ?? 600;
  const pollMs = options?.pollMs ?? 200;
  const baselineCount = options?.baselineCount;
  const isAim = !!container?.matches('.esoFne');

  const start = Date.now();
  let sawBusy = false;
  let lastBusyAt = start;
  let inputReadySince: number | null = null;

  while (true) {
    if (hasVisibleUploadError(container)) {
      return { status: 'failed', reason: 'upload_error' };
    }
    if (!current()) {
      return { status: 'unknown', reason: 'aborted' };
    }
    const now = Date.now();
    if (!isAim && attachmentsReady([name], container)) {
      return { status: 'attached', confirmedBy: 'name', reason: 'name_match' };
    }
    if (hasVisibleUploadBusy(container)) {
      sawBusy = true;
      lastBusyAt = now;
      inputReadySince = null;
      if (now - start >= busyTimeoutMs) {
        return { status: 'unknown', reason: 'busy_timeout' };
      }
      await new Promise(resolve => setTimeout(resolve, pollMs));
      continue;
    }

    if (attachmentsReady([name], container)) {
      return { status: 'attached', confirmedBy: 'name', reason: 'name_match' };
    }
    if (baselineCount !== undefined && countVisiblePreviews(container) > baselineCount) {
      return { status: 'attached', confirmedBy: 'count', reason: 'chip_count_increased' };
    }
    if (inputHasFile(options?.fileInput, name) && isSubmitEnabled(options?.findSubmitButton)) {
      if (inputReadySince === null) inputReadySince = now;
      if (now - inputReadySince >= inputSettleMs) {
        return { status: 'attached', confirmedBy: 'input', reason: 'input_files_ready' };
      }
    } else {
      inputReadySince = null;
    }

    const baseDeadline = sawBusy
      ? Math.min(start + busyTimeoutMs, Math.max(start + noChipTimeoutMs, lastBusyAt + 2_000))
      : start + noChipTimeoutMs;
    const deadline =
      inputReadySince !== null
        ? Math.max(baseDeadline, Math.min(start + busyTimeoutMs, inputReadySince + inputSettleMs))
        : baseDeadline;
    if (now >= deadline) {
      return { status: 'failed', reason: 'no_chip_timeout' };
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

export async function waitForAttachment(name: string, current: () => boolean, container?: HTMLElement | null) {
  const res = await waitForAttachmentResult(name, current, { container });
  return res.status === 'attached';
}
