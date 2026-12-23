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

import { generateInstructionsCompact } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { generateInstructionsJson } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorJson';
import { literalRows } from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import { GoogleRequest } from '../../pages/content/src/google-request';
import { incident, literal } from '../google-literal';

it.each([generateInstructionsCompact, generateInstructionsJson])('reinforces the Google stop rule once', generate => {
  const prompt = generate([{ name: 'sample.start_process', description: 'Fixture', schema: '{}' }]);
  expect(prompt.match(/Do not append commentary or repeat the call/g)).toHaveLength(1);
  expect(prompt).toMatch(/^~~~text\n@@DW_CALL [A-HJ-NP-Z2-9]{6} [\s\S]*?\n@@DW_END [A-HJ-NP-Z2-9]{6} 1\n~~~$/m);
  expect(prompt).not.toContain('````jsonl');
});

it('recognizes only a byte-for-byte repeat after the complete literal body', () => {
  expect(literalRows(incident()).trailing).toEqual({ tool: 'sample.start_process', id: '5', repeated: true });
  for (const other of [
    literal.replace('script.sh', 'other.sh'),
    literal.replace('5000', '5001'),
    literal + '\nextra',
  ]) {
    expect(literalRows(incident(other)).trailing?.repeated).toBe(false);
  }
  expect(literalRows(incident().replace('end","call_id":5', 'end","call_id":4')).trailing).toBeUndefined();
});

it('reserves one reminder before sending and stops after a second rejection', async () => {
  const request = new GoogleRequest();
  const { allow, trailing } = request.inspect([incident()], true);
  expect(allow).toBe(false);
  expect(trailing?.repeated).toBe(true);
  const send = vi.fn(async () => true);
  const correct = () => request.correct(trailing!.id, trailing!.tool, send);
  const pending = correct();
  expect(request.correction?.waiting).toBe(false);
  await Promise.all([pending, correct()]);
  expect(request.inspect([literal], true).allow).toBe(true);
  expect(request.inspect([incident()], true).allow).toBe(false);
  await correct();
  expect(request.inspect([literal], true).allow).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
});

it('leaves ambiguous or historical turns for manual review', () => {
  const request = new GoogleRequest();
  expect(request.inspect([literal, incident()], true)).toEqual({ allow: false });
  expect(request.inspect([incident()], false).trailing).toBeUndefined();
  request.queued = true;
  expect(request.inspect([incident()], true).trailing).toBeUndefined();
  request.queued = false;
  for (const state of ['pending', 'approval', 'finished'] as const) {
    request.calls.set('5', state);
    expect(request.inspect([incident()], true).trailing).toBeUndefined();
    expect(request.canDispatch('5', true)).toBe(false);
    expect(request.canDispatch('5', false)).toBe(state === 'approval');
  }
});

it('requires a confirmed send and a single clean replacement with matching identity', async () => {
  for (const texts of [
    [literal, literal],
    [literal.replaceAll(':5}', ':6}')],
    [literal.replace('sample.', 'other.')],
  ]) {
    const request = new GoogleRequest();
    await request.correct('5', 'sample.start_process', async () => true);
    expect(request.inspect(texts, true).allow).toBe(false);
    expect(request.inspect([literal], true).allow).toBe(false);
  }
  const failed = new GoogleRequest();
  await failed.correct('5', 'sample.start_process', async () => false);
  expect(failed.inspect([literal], true).allow).toBe(false);
});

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
