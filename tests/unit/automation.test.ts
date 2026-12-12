import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TurnController } from '../../packages/core-automation/src/turn-controller';
import { CircuitBreaker } from '../../packages/core-automation/src/circuit-breaker';
import { approvalPolicy } from '../../packages/core-automation/src/approval-policy';
const xml = '<mcp_call id="c" tool="read"><args>{"x":1}</args></mcp_call>';
function setup(historical=false, delay=0) {
  let edit = () => {};
  const dom = {raw:xml, streaming:true, draft:'', enabled:true, clicks:0};
  const execute = vi.fn(async () => ({result:'ok',isToolError:false}));
  const controller = new TurnController({
    hostId:'gemini',getActiveTurnId:()=>'turn',getAllMountedTurnIds:()=>historical?['turn']:[],
    isTurnStreaming:()=>dom.streaming,getTurnRawText:()=>dom.raw,mountCardAnchor:()=>null,
    insertResultText:async text=>{dom.draft+=text;return true;},attachFile:async()=>false,
    composerContainsMarker:m=>dom.draft.includes(m),isSendButtonEnabled:()=>dom.enabled,
    clickSendButton:async()=>{if(!dom.enabled)return false;dom.clicks++;return true;},onUserComposerEdit(cb){edit=cb;return ()=>{};},
  },{execute,policy:()=>({trusted:true,readOnlyHint:true}),autoExecute:()=>true,autoSubmit:()=>true,submitDelayMs:()=>delay});
  controller.begin('turn',true);
  return {dom, controller, execute, edit:()=>edit()};
}
beforeEach(()=>vi.useFakeTimers());
afterEach(()=>vi.useRealTimers());
it('executes staggered identical calls once each and waits for both markers',async()=>{
  const {dom,controller,execute}=setup(); await vi.advanceTimersByTimeAsync(300);
  expect(execute).toHaveBeenCalledTimes(1); expect(dom.clicks).toBe(0);
  dom.raw+=xml; dom.streaming=false; controller.refresh(); await vi.advanceTimersByTimeAsync(199);
  expect(execute).toHaveBeenCalledTimes(2); expect(dom.clicks).toBe(0);
  await vi.advanceTimersByTimeAsync(1); controller.refresh();
  expect(dom.clicks).toBe(1); expect(controller.state?.calls.size).toBe(2);
});
it('never automates historical calls',async()=>{
  const {dom,controller,execute}=setup(true);dom.raw+=xml;dom.streaming=false;controller.refresh();
  await vi.advanceTimersByTimeAsync(300);expect(execute).not.toHaveBeenCalled(); expect(dom.clicks).toBe(0);
});
it('preserves edits during the submit pause',async()=>{
  const {dom,controller,edit}=setup(false,2000); dom.streaming=false;controller.refresh();
  await vi.advanceTimersByTimeAsync(300); dom.draft+='mine';edit();
  await vi.advanceTimersByTimeAsync(2000); expect(dom.clicks).toBe(0);expect(dom.draft).toContain('mine');
});
it('expires to manual if send stays disabled',async()=>{
  const {dom,controller}=setup();dom.enabled=false;dom.streaming=false;controller.refresh();
  await vi.advanceTimersByTimeAsync(60001);expect(controller.state?.submitState).toBe('aborted_to_manual');expect(dom.clicks).toBe(0);
});
it('submits a delivered result at the hard cap instead of expiring',async()=>{
  const {dom,controller}=setup();dom.enabled=false;dom.streaming=false;controller.refresh();
  await vi.advanceTimersByTimeAsync(59999);expect(dom.clicks).toBe(0);
  dom.enabled=true;
  await vi.advanceTimersByTimeAsync(2);expect(dom.clicks).toBe(1);expect(controller.state?.submitState).toBe('submitted');
});
it('requires trust or explicit allowlisting and limits unattended replies',()=>{
  expect(approvalPolicy({trusted:false,readOnlyHint:true})).toBe('manual');
  expect(approvalPolicy({trusted:true,readOnlyHint:true,destructiveHint:true})).toBe('manual');
  const breaker=new CircuitBreaker();breaker.settled('a',true);breaker.settled('a',true);expect(breaker.blocked).toBe(true);
  breaker.reset();for(let i=0;i<5;i++){expect(breaker.blocked).toBe(false);breaker.submitted();}expect(breaker.blocked).toBe(true);
});
it('keeps a long streaming response active until the last tool settles',async()=>{
  const {dom,controller,execute}=setup();
  await vi.advanceTimersByTimeAsync(65000);
  expect(dom.clicks).toBe(0);
  dom.raw+=xml;
  dom.streaming=false;
  controller.refresh();
  await vi.advanceTimersByTimeAsync(250);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(dom.clicks).toBe(1);
});
