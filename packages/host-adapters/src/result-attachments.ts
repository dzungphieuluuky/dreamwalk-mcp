// An adapter may report success as soon as it dispatches a drop. Require the host
// to render the unique filename before treating the result as ready to send.
const previews = [
  'gem-attachment',
  'uploader-file-preview',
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
const blocked = [
  'progress:not([value="100"]):not([value="1"][max="1"])',
  '[role="progressbar"]:not([aria-valuenow="100"])',
  '[aria-busy="true"]',
  '[data-uploading="true"]',
  '[data-state="uploading"]',
  '[data-state="error"]',
  '[data-state="failed"]',
  '[data-upload-status="failed"]',
  '[data-testid*="upload-error"]',
  '.upload-error',
  '.upload-failed',
].join(',');

export function resultFile(text: string, callId?: string) {
  const id = (callId || 'result').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  return new File([text], `mcp-${id}-${crypto.randomUUID().slice(0, 8)}.txt`, { type: 'text/plain;charset=utf-8' });
}

export function attachmentsReady(names: string[], container?: HTMLElement | null) {
  if (!names.length) return false;
  const visible = (el: Element) => {
    if (!el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
  };
  if (container?.matches('.esoFne')) {
    const chips = Array.from(container.querySelectorAll<HTMLElement>('.iLxK4c')).filter(visible);
    if (Array.from(container.querySelectorAll(blocked + ', [role="progressbar"], progress')).some(visible))
      return false;
    return names.every(name =>
      chips.some(chip =>
        Array.from(chip.querySelectorAll('.zrI2ad, [aria-label]')).some(
          node =>
            visible(node) &&
            (node.textContent?.trim() === name || node.getAttribute('aria-label') === 'Remove ' + name),
        ),
      ),
    );
  }
  const roots = Array.from(document.querySelectorAll<HTMLElement>(previews));
  if (container && container !== document.body) roots.push(container);
  const extractText = (el: HTMLElement) => {
    const labels = [el, ...el.querySelectorAll('[title],[aria-label],[data-file-name]')]
      .filter(visible)
      .map(node =>
        [node.getAttribute('title'), node.getAttribute('aria-label'), node.getAttribute('data-file-name')].join(' '),
      );
    return [el.innerText, ...labels].join(' ');
  };
  // Gemini Lumi displays the filename stem and extension in separate spans.
  const matchesFile = (el: HTMLElement, name: string) => {
    if (!el.matches('gem-attachment')) return extractText(el).includes(name);
    const stem = el.querySelector('.gem-attachment-text');
    const ext = el.querySelector('.gem-attachment-extension-label');
    return (
      !!stem &&
      !!ext &&
      visible(stem) &&
      visible(ext) &&
      stem.textContent?.trim() + '.' + ext.textContent?.trim().toLowerCase() === name
    );
  };
  const seen = new Set<string>();
  for (const root of roots) {
    if (!visible(root) || root.closest('.function-block, user-query, model-response')) continue;
    const matches = names.filter(name => matchesFile(root, name));
    if (!matches.length) continue;
    // Only defer to a visible descendant preview when that descendant itself carries the filename.
    const descendants = Array.from(root.querySelectorAll<HTMLElement>(previews)).filter(visible);
    const ownMatches = matches.filter(name => !descendants.some(child => matchesFile(child, name)));
    if (!ownMatches.length) continue;
    if (root.matches(blocked) || Array.from(root.querySelectorAll(blocked)).some(visible)) return false;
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

export async function waitForAttachment(name: string, current: () => boolean, container?: HTMLElement | null) {
  const deadline = Date.now() + 30000;
  while (current() && Date.now() < deadline) {
    if (attachmentsReady([name], container)) return true;
    await new Promise(resolve => window.setTimeout(resolve, 200));
  }
  return false;
}
