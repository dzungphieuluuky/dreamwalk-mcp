import { stableHash } from '../../core-rust/src';
import { parseTurnCalls } from '../../core-parser/src/xml-stream-parser';
import type { HostAdapter } from '../../host-adapters/src/types';
import type { CallIdentity, ToolCallRecord, TurnState } from './contracts';
import { approvalPolicy, type ToolPolicy } from './approval-policy';
import { CircuitBreaker } from './circuit-breaker';
import { TraceBus } from './trace-bus';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key,val]) => JSON.stringify(key) + ':' + canonical(val)).join(',') + '}';
  }
  return JSON.stringify(value);
}
export const resultMarker = (id: CallIdentity) => '[mcp-result ' + encodeURIComponent(id) + ']';
type Handle = ReturnType<typeof setTimeout>;
interface Run {
  state: TurnState; parsedStates?: string; raw?: string; quiet?: Handle; submit?: Handle; deadline?: Handle;
  delays: Map<CallIdentity,Handle>; invalid: boolean; busy: boolean; gates: string;
}
export interface ControllerOptions {
  policy(call: ToolCallRecord): ToolPolicy;
  execute(call: ToolCallRecord): Promise<{result: unknown; isToolError: boolean}>;
  deliver?(call: ToolCallRecord, result: unknown): Promise<boolean>;
  autoExecute(): boolean;
  autoSubmit(): boolean;
  executeDelayMs?(): number;
  submitDelayMs?(): number;
  timeoutMs?: number;
}
export class TurnController {
  readonly trace = new TraceBus();
  readonly breaker = new CircuitBreaker();
  readonly historical: Set<string>;
  private run?: Run;
  private unlisten: () => void;
  constructor(readonly adapter: HostAdapter, private readonly options: ControllerOptions) {
    this.historical = new Set(adapter.getAllMountedTurnIds());
    this.unlisten = adapter.onUserComposerEdit(() => this.interrupt());
  }
  get state() { return this.run?.state; }
  begin(turnId: string, userPrompt = false) {
    this.abort();
    if (userPrompt) this.breaker.reset();
    this.run = { state: {turnId,isHistorical:this.historical.has(turnId),isStreaming:true,quiescenceConfirmed:false,
      userInterrupted:false,calls:new Map(),submitState:'idle'}, delays:new Map(), invalid:false,busy:false,gates:'' };
    this.refresh();
  }
  private active(r: Run) { return this.run === r && this.adapter.getActiveTurnId() === r.state.turnId; }
  private change(call: ToolCallRecord, status: ToolCallRecord['status']) {
    if (call.status === status) return;
    call.status = status;
    this.trace.emit(call.turnId,'call',{id:call.id,status});
  }
  refresh() {
    const r = this.run;
    if (!r || !this.active(r)) return;
    const s = r.state;
    const raw = this.adapter.getTurnRawText(s.turnId);
    const streaming = this.adapter.isTurnStreaming(s.turnId);
    if (raw !== r.raw || streaming !== s.isStreaming) {
      r.raw = raw; s.isStreaming = streaming; s.quiescenceConfirmed = false;
      clearTimeout(r.quiet); this.cancelDelay(r);
      this.trace.emit(s.turnId,'snapshot',raw);
      const calls = parseTurnCalls(raw);
      const parsedStates = JSON.stringify(calls.map(({tool,status})=>({tool,status})));
      if (parsedStates !== r.parsedStates) { r.parsedStates = parsedStates; this.trace.emit(s.turnId,'parser',JSON.parse(parsedStates)); }
      r.invalid = calls.some(call => call.status !== 'complete');
      const present = new Set<CallIdentity>();
      calls.forEach((parsed,index) => {
        if (parsed.status !== 'complete' || !parsed.args) return;
        const signature = canonical([parsed.tool,parsed.args]);
        const id: CallIdentity = `${s.turnId}:${index}:${stableHash(signature)}`;
        present.add(id);
        if (s.calls.has(id)) return;
        const call: ToolCallRecord = {id,turnId:s.turnId,callIndexInTurn:index,toolName:parsed.tool,
          args:parsed.args,status:'streaming',insertedInComposer:false};
        s.calls.set(id,call); this.change(call,'ready');
      });
      for (const call of s.calls.values()) if (!present.has(call.id)) this.cancel(call.id);
      if (!streaming) r.quiet = setTimeout(() => {
        if (!this.active(r)) return;
        if (this.adapter.isTurnStreaming(s.turnId) || this.adapter.getTurnRawText(s.turnId) !== raw) { this.refresh(); return; }
        s.quiescenceConfirmed = true; this.refresh();
      },200);
    }
    if (s.isHistorical || s.submitState === 'submitted') return;
    if (!s.userInterrupted && s.submitState !== 'aborted_to_manual') {
      for (const call of s.calls.values()) {
        if (call.status !== 'ready' && call.status !== 'awaiting_approval') continue;
        if (!this.options.autoExecute() || approvalPolicy(this.options.policy(call)) !== 'auto_approve') {
          this.change(call,'awaiting_approval'); continue;
        }
        this.change(call,'queued');
        const pause = this.options.executeDelayMs?.() ?? 0;
        if (pause > 0) r.delays.set(call.id,setTimeout(() => { r.delays.delete(call.id); this.refresh(); },pause));
      }
      const next = [...s.calls.values()].find(c => c.status === 'queued' && !r.delays.has(c.id));
      if (next && !r.busy) {
        if (this.options.autoExecute() && approvalPolicy(this.options.policy(next)) === 'auto_approve') void this.execute(r,next);
        else this.change(next,'awaiting_approval');
      }
    }
    this.checkSubmit(r);
    // Fail-open hard cap (original semantics): arm only once idle (not
    // streaming/busy/delayed — a live stream may still emit calls); at the
    // cap, submit a delivered result instead of abandoning the turn.
    if (s.isStreaming || r.busy || r.delays.size || s.submitState !== 'idle') {
      clearTimeout(r.deadline);
      r.deadline = undefined;
    } else if (s.calls.size && !r.deadline) {
      r.deadline = setTimeout(() => {
        if (this.active(r)) this.deadlineSubmit(r);
      }, this.options.timeoutMs ?? 60000);
    }
  }
  approve(id: CallIdentity) {
    const r = this.run, c = r?.state.calls.get(id);
    if (r && c && this.active(r) && !r.busy && ['ready','awaiting_approval','queued'].includes(c.status)) void this.execute(r,c);
  }
  private async execute(r: Run,c: ToolCallRecord) {
    r.busy = true; this.change(c,'running');
    const start = Date.now();
    try {
      const outcome = await this.options.execute(c);
      if (!this.active(r) || c.status === 'cancelled' || r.state.userInterrupted) return;
      try {
      c.insertedInComposer = this.options.deliver ? await this.options.deliver(c,outcome.result) :
          await this.adapter.insertResultText(resultMarker(c.id) + '\n' + JSON.stringify(outcome.result));
      } catch (error) { this.trace.emit(c.turnId,'insertion_error',String(error)); }
      if (!this.active(r) || (c.status as string) === 'cancelled') return;
      this.breaker.settled(canonical([c.toolName,c.args]),outcome.isToolError);
      this.change(c,outcome.isToolError ? 'settled_tool_error' : 'settled_ok');
    } catch (error) {
      if (c.status !== 'cancelled') this.change(c,'settled_protocol_error');
      this.trace.emit(c.turnId,'error',String(error));
    } finally {
      r.busy = false; this.trace.emit(c.turnId,'latency',Date.now()-start);
      if (this.active(r)) this.refresh();
    }
  }
  private cancelDelay(r: Run) {
    clearTimeout(r.submit); r.submit = undefined;
    if (r.state.submitState === 'delaying') r.state.submitState = 'idle';
  }
  private checkSubmit(r: Run, elapsed = false) {
    const s = r.state, calls = [...s.calls.values()];
    const blocked = [
      s.isStreaming && 'streaming', !s.quiescenceConfirmed && 'quiescence', r.invalid && 'incomplete_call',
      calls.some(c => c.status === 'awaiting_approval') && 'awaiting_approval',
      (!calls.length || calls.some(c => !['settled_ok','settled_tool_error'].includes(c.status))) && 'unsettled_calls',
      calls.some(c => !c.insertedInComposer || !this.adapter.composerContainsMarker(resultMarker(c.id))) && 'missing_marker',
      !this.adapter.isSendButtonEnabled() && 'send_disabled', s.userInterrupted && 'user_interrupted',
      this.breaker.blocked && 'circuit_breaker', !this.options.autoSubmit() && 'auto_submit_disabled',
    ].filter(Boolean);
    const signature = JSON.stringify(blocked);
    if (r.gates !== signature) { r.gates = signature; this.trace.emit(s.turnId,'gates',blocked); }
    if (blocked.length || s.submitState === 'aborted_to_manual') { this.cancelDelay(r); return; }
    const pause = this.options.submitDelayMs?.() ?? 0;
    if (!elapsed && pause > 0) {
      if (!r.submit) {
        s.submitState = 'delaying'; r.submit = setTimeout(() => {
          if (!this.active(r)) return;
          if (this.adapter.getTurnRawText(s.turnId) !== r.raw || this.adapter.isTurnStreaming(s.turnId)) { this.refresh(); return; }
          this.checkSubmit(r,true);
        },pause);
      }
    } else void this.send(r);
  }
  private deadlineSubmit(r: Run) {
    const s = r.state;
    if (s.submitState !== 'idle' || s.userInterrupted || !this.options.autoSubmit()) { this.abort(); return; }
    const calls = [...s.calls.values()];
    const delivered = calls.length > 0 && calls.every(c =>
      ['settled_ok', 'settled_tool_error'].includes(c.status) && c.insertedInComposer);
    if (!delivered) { this.abort(); return; }
    // State gates mirror checkSubmit (timing gates are subsumed: 60s idle
    // implies quiescence, and all-settled excludes streaming/awaiting).
    const blocked = [
      r.invalid && 'incomplete_call',
      calls.some(c => !this.adapter.composerContainsMarker(resultMarker(c.id))) && 'missing_marker',
      !this.adapter.isSendButtonEnabled() && 'send_disabled',
      this.breaker.blocked && 'circuit_breaker',
    ].filter(Boolean);
    if (blocked.length) { this.trace.emit(s.turnId, 'deadline_blocked', blocked); this.abort(); return; }
    this.trace.emit(s.turnId, 'deadline_submit', calls.map(c => c.id));
    void this.send(r);
  }
  private async send(r: Run) {
    if (!this.active(r) || r.state.submitState === 'submitted') return false;
    r.state.submitState = 'submitted'; clearTimeout(r.deadline); clearTimeout(r.submit);
    let sent = false;
    try { sent = await this.adapter.clickSendButton(); } catch { /* retain draft */ }
    if (sent) this.breaker.submitted(); else r.state.submitState = 'aborted_to_manual';
    this.trace.emit(r.state.turnId,'submit',sent);
    return sent;
  }
  submitNow() {
    const r = this.run;
    return r && this.active(r) && !r.state.isHistorical && !this.adapter.isTurnStreaming(r.state.turnId) &&
      this.adapter.isSendButtonEnabled() ? this.send(r) : Promise.resolve(false);
  }
  interrupt() { if (this.run) { this.run.state.userInterrupted = true; this.abort(); } }
  cancel(id: CallIdentity) {
    const c = this.run?.state.calls.get(id);
    if (c && c.status !== 'cancelled') { this.change(c,'cancelled'); this.abort(); }
  }
  abort() {
    const r = this.run;
    if (!r) return;
    this.cancelDelay(r); clearTimeout(r.quiet); clearTimeout(r.deadline);
    for (const timer of r.delays.values()) clearTimeout(timer);
    r.delays.clear();
    if (r.state.submitState !== 'submitted') r.state.submitState = 'aborted_to_manual';
  }
  destroy() { this.abort(); this.unlisten(); this.run = undefined; }
}
