// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://aistudio.google.com/prompts/disposable"}
import { beforeEach, expect, it } from 'vitest';
import { inventory, review, sameHistory } from '../../pages/content/src/plugins/adapters/aistudio-cleanup';

beforeEach(() => {
  document.body.innerHTML = `
    <div class="token-count-container"><span class="v3-token-count-value"></span></div>
    <main class="chat-session-content">${[1, 2, 3]
      .map(
        i => `
      <div class="chat-turn-exchange ${i === 1 ? 'first-exchange' : ''}" data-exchange-id="e${i}">
        <ms-chat-turn id="turn-u${i}" class="user-turn"><div class="chat-turn-container"><div data-turn-role="User"><ms-text-chunk></ms-text-chunk></div></div></ms-chat-turn>
        <ms-chat-turn id="turn-a${i}" class="agent-turn"><div class="chat-turn-container"><div data-turn-role="Model"><ms-text-chunk></ms-text-chunk></div></div></ms-chat-turn>
      </div>`,
      )
      .join('')}</main>`;
  document.querySelector<HTMLElement>('span')!.innerText = '250000 tokens';
  for (const node of document.querySelectorAll('span, main')) {
    node.checkVisibility = () => true;
    node.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;
  }
});

it('keeps repeated observations stable and rejects reordered surviving exchanges', () => {
  const snapshot = inventory();
  expect(sameHistory(snapshot)).toBe(true);
  document.querySelector('main')!.append(document.querySelector('[data-exchange-id=e2]')!);
  expect(sameHistory(snapshot)).toBe(false);
});

it('discards a preview cancelled while the counter settles', async () => {
  const controller = new AbortController();
  const pending = review(1, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});

it('rejects stale usage even if all IDs survived', async () => {
  const pending = review(1, new AbortController().signal);
  document.querySelector<HTMLElement>('span')!.innerText = '240000 tokens';
  await expect(pending).rejects.toThrow('Conversation changed');
});

it('keeps multi-file owners and quoted examples out of the plan', async () => {
  document.querySelector('#turn-u2 [data-turn-role]')!.innerHTML =
    '<ms-file-chunk></ms-file-chunk><ms-file-chunk></ms-file-chunk>';
  document.querySelector('#turn-u2')!.scrollIntoView = () => {};
  document.querySelector('#turn-u1 div')!.innerHTML =
    '<blockquote><main class="chat-session-content"></main></blockquote>';
  await expect(review(1, new AbortController().signal)).rejects.toThrow('Cannot verify all parts');
});
