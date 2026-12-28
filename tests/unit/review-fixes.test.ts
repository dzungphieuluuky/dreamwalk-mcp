// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { getBrowserToolAnnotations } from '../../chrome-extension/src/background/browser-tools';
import {
  containsFunctionCalls,
  extractInvokeInfo,
  splitAntmlInvokeSegments,
} from '../../pages/content/src/render_prescript/src/parser/functionParser';
import { containsJSONFunctionCalls } from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';
import { extractFunctionParameters } from '../../pages/content/src/render_prescript/src/renderer/components';
import { ResultArtifactStore } from '../../pages/content/src/services/result-artifacts';
import { snapshotInteractive, doInteract } from '../../chrome-extension/src/background/browser-tools/extractor';
import { BaseAdapterPlugin } from '../../pages/content/src/plugins/adapter-controller';

describe('review follow-up regression tests', () => {
  it('callGate fails closed on missing storedEnablement and permits enabled browser_* reads', () => {
    expect(
      evaluateCallGate({
        toolName: 'read_file',
        storedEnablement: undefined,
      }).ok,
    ).toBe(false);

    // Missing trust stores on fresh install still block automated destructive MCP calls
    // and automated calls on untrusted local bridges (native/loopback)
    expect(
      evaluateCallGate({
        toolName: 'delete_file',
        automated: true,
        bridgeMode: 'sse',
        readOnly: false,
        destructive: true,
        storedEnablement: ['delete_file'],
        trustedBridges: undefined,
        allowedTools: undefined,
      }).ok,
    ).toBe(false);

    expect(
      evaluateCallGate({
        toolName: 'desktop-commander.list_directory',
        automated: true,
        bridgeMode: 'loopback',
        readOnly: true,
        destructive: false,
        storedEnablement: ['desktop-commander.list_directory'],
        trustedBridges: undefined,
        allowedTools: undefined,
      }).ok,
    ).toBe(false);

    // Standard SSE proxy with enabled non-destructive tool and no LocalBridge trust policy allows auto-execute
    expect(
      evaluateCallGate({
        toolName: 'desktop-commander.list_directory',
        automated: true,
        bridgeMode: 'sse',
        readOnly: false,
        destructive: false,
        storedEnablement: ['desktop-commander.list_directory'],
        trustedBridges: undefined,
        allowedTools: undefined,
      }).ok,
    ).toBe(true);

    // Manual call (automated: false) on an enabled write tool succeeds even with empty trust policy
    expect(
      evaluateCallGate({
        toolName: 'write_file',
        automated: false,
        bridgeMode: 'sse',
        readOnly: false,
        destructive: false,
        storedEnablement: ['write_file'],
        trustedBridges: [],
        allowedTools: [],
      }).ok,
    ).toBe(true);

    expect(getBrowserToolAnnotations('browser_list_tabs')).toEqual({
      readOnly: true,
      destructive: false,
    });
    expect(getBrowserToolAnnotations('browser_close_tab')).toEqual({
      readOnly: false,
      destructive: true,
    });

    expect(
      evaluateCallGate({
        toolName: 'browser_list_tabs',
        automated: true,
        bridgeMode: 'sse',
        readOnly: true,
        destructive: false,
        storedEnablement: ['browser_list_tabs'],
        trustedBridges: [],
        allowedTools: [],
      }).ok,
    ).toBe(true);
  });

  it('supports parallel antml invokes, attribute-order independence, and tag text inside parameter values', () => {
    const parallel =
      '<function_calls>' +
      '<invoke call_id="1" name="tool_a"><parameter name="code">example <invoke name="fake"> and <parameter name="x"> unclosed</parameter></invoke>' +
      '<invoke name="tool_b" call_id="2"><parameter name="n">42</parameter></invoke>' +
      '</function_calls>';

    const block = document.createElement('pre');
    block.textContent = parallel;
    const info = containsFunctionCalls(block);
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.detectedBlockType).toBe('antml');
    expect(info.isComplete).toBe(true);
    expect(info.invokeName).toBe('tool_a');

    const segments = splitAntmlInvokeSegments(parallel);
    expect(segments).toHaveLength(2);
    expect(segments[0]!.functionName).toBe('tool_a');
    expect(segments[0]!.callId).toBe('1');
    expect(segments[0]!.isComplete).toBe(true);
    expect(segments[1]!.functionName).toBe('tool_b');
    expect(segments[1]!.callId).toBe('2');
    expect(segments[1]!.isComplete).toBe(true);

    expect(extractInvokeInfo('<invoke call_id="9" name="reordered">')).toEqual({
      name: 'reordered',
      callId: '9',
    });

    // Single-quoted parameter name & uppercase type="JSON" parse cleanly
    const singleQuoteParams = extractFunctionParameters(
      `<function_calls><invoke name='t'><parameter name='cfg' type='JSON'>{"ok":true}</parameter></invoke></function_calls>`,
    );
    expect(singleQuoteParams.cfg).toEqual({ ok: true });

    const params0 = extractFunctionParameters(segments[0]!.segment);
    expect(params0.code).toContain('<invoke name="fake">');
    const params1 = extractFunctionParameters(segments[1]!.segment);
    expect(params1.n).toBe(42);

    // Literal </invoke> inside a parameter value does not break splitting
    const withFakeClose =
      '<function_calls>' +
      '<invoke name="a"><parameter name="snippet">foo </invoke> bar</parameter></invoke>' +
      '<invoke name="b"><parameter name="x">1</parameter></invoke>' +
      '</function_calls>';
    const fakeCloseSegs = splitAntmlInvokeSegments(withFakeClose);
    expect(fakeCloseSegs).toHaveLength(2);
    expect(fakeCloseSegs[0]!.isComplete).toBe(true);
    expect(fakeCloseSegs[1]!.isComplete).toBe(true);

    // Unclosed parameter in invoke 1 resyncs to invoke 2 instead of swallowing it
    const resyncBlock =
      '<function_calls>' +
      '<invoke name="broken"><parameter name="a">no close</invoke>' +
      '<invoke name="healthy"><parameter name="b">ok</parameter></invoke>' +
      '</function_calls>';
    const resyncSegs = splitAntmlInvokeSegments(resyncBlock);
    expect(resyncSegs).toHaveLength(2);
    expect(resyncSegs[0]!.isComplete).toBe(false);
    expect(resyncSegs[1]!.functionName).toBe('healthy');
    expect(resyncSegs[1]!.isComplete).toBe(true);
  });

  it('blocks duplicate antml keys, malformed antml type="json", and JSON rows missing value', () => {
    const dupBlock = document.createElement('pre');
    dupBlock.textContent =
      '<function_calls><invoke name="t"><parameter name="a">1</parameter><parameter name="a">2</parameter></invoke></function_calls>';
    expect(containsFunctionCalls(dupBlock).isComplete).toBe(false);

    const badJsonBlock = document.createElement('pre');
    badJsonBlock.textContent =
      '<function_calls><invoke name="t"><parameter name="arr" type="json">["a" "b"]</parameter></invoke></function_calls>';
    expect(containsFunctionCalls(badJsonBlock).isComplete).toBe(false);

    const missingValJson = document.createElement('pre');
    missingValJson.textContent = [
      '{"type":"function_call_start","name":"t","call_id":1}',
      '{"type":"parameter","key":"x"}',
      '{"type":"function_call_end","call_id":1}',
    ].join('\n');
    expect(containsJSONFunctionCalls(missingValJson).isComplete).toBe(false);
  });

  it('ResultArtifactStore resets totalBytes on clear() and returns stored text', () => {
    const store = new ResultArtifactStore();
    const big = 'a'.repeat(600_000);
    const stored1 = store.register('c1', 'c1.md', big);
    expect(stored1.length).toBe(600_000);
    store.clear();
    const stored2 = store.register('c2', 'c2.md', big);
    const stored3 = store.register('c3', 'c3.md', 'small');
    expect(stored2.length).toBe(600_000);
    expect(stored3).toBe('small');
    expect(store.size).toBe(2);

    // Oversize artifact (> 1M chars) explicitly marks truncation at store cap
    const huge = 'b'.repeat(1_200_000);
    const storedHuge = store.register('c4', 'c4.md', huge);
    expect(storedHuge.length).toBeLessThan(huge.length);
    const range = store.getRange('c4', 1, 10);
    expect(range?.truncatedAtStoreCap).toBe(true);
    expect(range?.sourceChars).toBe(1_200_000);
    expect(range?.text).toContain('Truncated at store cap');
  });

  it('extractor redacts password values and blocks hidden/opacity-0/press targets', () => {
    document.body.innerHTML = `
      <input id="pw" type="password" value="s3cr3t!" />
      <input id="hid" type="hidden" value="tok" />
      <input id="ghost" type="text" style="opacity: 0" value="invisible" />
    `;
    const rect = {
      width: 100,
      height: 20,
      top: 10,
      left: 10,
      right: 110,
      bottom: 30,
      x: 10,
      y: 10,
      toJSON: () => ({}),
    };
    for (const el of Array.from(document.querySelectorAll('input'))) {
      el.getBoundingClientRect = () => rect as DOMRect;
    }

    const snap = snapshotInteractive(50, '', '');
    const pwRow = snap.elements.find(e => e.type === 'password');
    expect(pwRow).toBeDefined();
    expect(pwRow!.label).not.toContain('s3cr3t!');
    // opacity:0 element should be excluded from snapshot
    expect(snap.elements.some(e => e.label === 'invisible')).toBe(false);

    // Reading password value via doInteract is redacted
    const getPw = doInteract('get', null, '#pw', null, null, 'value', null);
    expect(getPw.ok).toBe(true);
    expect(getPw.value).toBe('[redacted]');

    // Hidden and opacity:0 elements are refused even for press_enter
    const pressHidden = doInteract('press_enter', null, '#hid', null, null, null, null);
    expect(pressHidden.ok).toBe(false);
    const pressGhost = doInteract('press_enter', null, '#ghost', null, null, null, null);
    expect(pressGhost.ok).toBe(false);

    // press_enter falling back to a focused password field is refused
    (document.getElementById('pw') as HTMLInputElement).focus();
    const pressFocusedPw = doInteract('press_enter', null, null, null, null, null, null);
    expect(pressFocusedPw.ok).toBe(false);
  });

  it('BaseAdapterPlugin wildcard hostnames=["*"] reports isSupported() === true', () => {
    class WildcardAdapter extends BaseAdapterPlugin {
      readonly name = 'wildcard-test';
      readonly version = '1.0.0';
      readonly hostnames = ['*'];
      readonly capabilities = [] as const;
      protected async initializePlugin(): Promise<void> {}
      protected async activatePlugin(): Promise<void> {}
      protected async deactivatePlugin(): Promise<void> {}
      protected async cleanupPlugin(): Promise<void> {}
    }
    const adapter = new WildcardAdapter();
    expect(adapter.isSupported()).toBe(true);
  });
});
