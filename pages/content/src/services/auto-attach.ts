import type { AdapterPlugin } from '../plugins/plugin-types';
import { attachmentsReady, uploadToInput } from '../../../../packages/host-adapters/src/result-attachments';

export async function attachResult(
  adapter: AdapterPlugin | undefined,
  file: File,
  current: () => boolean,
  editor?: HTMLElement,
  // Fail-open (original semantics): a dispatched upload counts as attached;
  // do not block on preview confirmation markup the host may have renamed.
  optimistic = false,
) {
  // The Grok adapter also loads on ordinary X pages, which have their own upload controls.
  if (adapter?.name === 'GrokAdapter' && !(await adapter.isSupported?.())) return false;
  const composer = () => adapter?.getChipAnchors?.()?.container ?? editor?.parentElement;
  const scope = editor?.closest('form') ?? composer()?.closest('form') ?? composer();
  // Prefer the composer's own file control. Some adapters use a drop simulation
  // when no control is mounted, so never repeat a dispatched upload.
  const input =
    scope &&
    scope !== document.body &&
    Array.from(scope.querySelectorAll<HTMLInputElement>('input[type=file]:enabled')).find(
      el =>
        !el.accept ||
        el.accept
          .split(',')
          .some(type =>
            ['*/*', 'text/*', 'text/plain', '.txt', file.type.split(';')[0]].includes(type.trim().toLowerCase()),
          ),
    );
  if (!current()) return false;
  const accepted = input ? uploadToInput(input, file) : await adapter?.attachFile?.(file);
  if (!accepted) return false;
  if (optimistic) return true;
  const deadline = Date.now() + 30000;
  while (current() && Date.now() < deadline) {
    if (attachmentsReady([file.name], composer())) return true;
    await new Promise(resolve => window.setTimeout(resolve, 200));
  }
  return false;
}
