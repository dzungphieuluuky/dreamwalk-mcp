// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.google.com/search?q=fixture"}
import { afterEach, expect, it, vi } from 'vitest';
import { attachmentsReady } from '../../packages/host-adapters/src/result-attachments';
import { clickWhenReady, hostBusy } from '../../pages/content/src/services/automation-batch';
import {
  containsJSONFunctionCalls,
  extractJSONParameters,
  jsonBlockText,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it('reads highlighted JSONL spans without including the language label or copy footer', () => {
  document.body.innerHTML = `<div class="aiModeUiCodeBlock__Container">
    <div class="GlO4G">jsonl</div><pre><code><span>{"type":"function_call_start","name":"sample.echo","call_id":1}</span>
<span>{"type":"parameter","key":"message","value":</span><span>"Hello 🦀"</span><span>}</span></code></pre>
    <button aria-label="Copy code text to clipboard.">Use code with caution.</button></div>`;
  const block = document.querySelector('pre')!;
  expect(containsJSONFunctionCalls(block).isComplete).toBe(false);
  block.querySelector('code')!.append('\n{"type":"function_call_end","call_id":1}');
  expect(containsJSONFunctionCalls(block)).toMatchObject({ isComplete: true, invokeName: 'sample.echo' });
  expect(extractJSONParameters(jsonBlockText(block))).toEqual({ message: 'Hello 🦀' });
});

it('distinguishes the microphone, hidden Stop and disabled or enabled Send controls', async () => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue(Object.assign([new DOMRect()], { item: () => null }));
  document.body.innerHTML = `<textarea class="ITIRGe">draft</textarea>
    <button aria-label="Microphone" data-xid="h4gG8"></button>
    <button aria-label="Stop" data-xid="ljhwxf" hidden></button>
    <button aria-label="Send" data-xid="input-plate-send-button" disabled></button>`;
  const input = document.querySelector('textarea')!;
  const stop = document.querySelector<HTMLButtonElement>('[aria-label="Stop"]')!;
  const send = document.querySelector<HTMLButtonElement>('[data-xid="input-plate-send-button"]')!;
  const clicked = vi.fn();
  send.onclick = clicked;
  expect(hostBusy()).toBe(false);
  expect(await clickWhenReady(() => send, input, 0)).toBe(false);
  send.disabled = false;
  stop.removeAttribute('aria-label');
  stop.hidden = false;
  expect(await clickWhenReady(() => send, input, 0)).toBe(false);
  stop.hidden = true;
  expect(await clickWhenReady(() => send, input, 0)).toBe(true);
  expect(clicked).toHaveBeenCalledTimes(1);
});

it('requires a matching TXT preview in the composer and waits for upload progress to disappear', () => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue(Object.assign([new DOMRect()], { item: () => null }));
  const name = 'dw-result-009-sample-echo.txt';
  document.body.innerHTML = `<main><div class="file-preview" aria-label="Remove ${name}"></div></main>
    <div class="esoFne"><div class="iLxK4c"><div role="progressbar" aria-label="Uploading file"></div>
    <div role="button" aria-label="Remove ${name}"></div></div></div>`;
  const composer = document.querySelector<HTMLElement>('.esoFne')!;
  expect(attachmentsReady([name], composer)).toBe(false);
  const progress = composer.querySelector('[role=progressbar]')!;
  progress.setAttribute('aria-valuenow', '100');
  expect(attachmentsReady([name], composer)).toBe(false);
  progress.remove();
  expect(attachmentsReady([name], composer)).toBe(true);
  composer.querySelector('[role=button]')!.setAttribute('aria-label', 'Remove ' + name + '.bak');
  expect(attachmentsReady([name], composer)).toBe(false);
  composer.replaceChildren();
  expect(attachmentsReady([name], composer)).toBe(false);
});
