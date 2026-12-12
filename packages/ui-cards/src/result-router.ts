import type { HostAdapter } from '../../host-adapters/src/types';
import { resultFile } from '../../host-adapters/src/result-attachments';
import type { ToolCallRecord } from '../../core-automation/src/contracts';
import { resultMarker } from '../../core-automation/src/turn-controller';
import { isRecord } from '../../core-protocol/src/schema-sanitizer';

export async function routeResult(adapter: HostAdapter, call: ToolCallRecord, result: unknown, prefix = '') {
  const files: File[] = [];
  const text: string[] = [];
  const current = () => adapter.getActiveTurnId() === call.turnId;
  const blocks = isRecord(result) && Array.isArray(result.content) ? result.content : [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') text.push(block.text);
    else if (
      (block.type === 'image' || block.type === 'audio') &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string' &&
      block.mimeType.startsWith(block.type + '/')
    ) {
      const bytes = Uint8Array.from(atob(block.data), char => char.charCodeAt(0));
      const extension = block.mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
      files.push(new File([bytes], crypto.randomUUID() + '.' + extension, { type: block.mimeType }));
    } else text.push(JSON.stringify(block));
  }
  if (isRecord(result) && result.structuredContent !== undefined)
    text.push(JSON.stringify(result.structuredContent, null, 2));
  if (!files.length && !text.length) text.push(JSON.stringify(result) ?? '');
  const marker = resultMarker(call.id);
  const body = [prefix, marker, ...files.map(file => 'Attached ' + file.name), ...text].filter(Boolean).join('\n');
  files.push(resultFile(body, String(call.callIndexInTurn + 1)));
  for (const file of files) {
    if (!current() || !(await adapter.attachFile(file))) return false;
  }
  if (!current()) return false;
  adapter.trackResultFiles?.(
    marker,
    files.map(file => file.name),
  );
  // Confirmation/marker text in the editor (original semantics): ensures the
  // send button appears and the delivered result is visible as text too.
  await adapter.insertResultText(marker).catch(() => false);
  return true;
}
