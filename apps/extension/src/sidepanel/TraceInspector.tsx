import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  callLabel,
  formatDelta,
  key,
  line,
  report,
  reportJson,
  restore,
  settings,
  turnSummary,
  turns,
  type StoredTrace,
  type Turn,
} from '../../../../packages/core-automation/src/diagnostics';
import { GlassButton } from '@/components/liquid-glass/glass-button';
import { GlassTabs } from '@/components/liquid-glass/glass-tabs';
import { MetricsPanel } from './MetricsPanel';
import '../../../../packages/shared/lib/tokens.css';

type InspectorView = 'trace' | 'metrics';
const VIEW_OPTIONS: ReadonlyArray<{ value: InspectorView; label: string }> = [
  { value: 'trace', label: 'Trace' },
  { value: 'metrics', label: 'Metrics' },
];

const primaryGlassClass = 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900';
const secondaryGlassClass =
  'border border-neutral-300 bg-white text-neutral-900 dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100';

type TraceFilter = 'all' | 'issues';

const ISSUE_REASONS = new Set<StoredTrace['reason']>([
  'duplicateUnknown',
  'stageTimeout',
  'unconfirmed',
  'unchecked',
  'offline',
  'invalid',
  'toolError',
  'insertError',
  'navigation',
  'hostRestricted',
  'selectorBroken',
  'selectorFallback',
  'timeout',
  'lost',
  'bridgeError',
]);

const isIssueEvent = (e: StoredTrace) =>
  e.outcome === 'Failed' || e.outcome === 'Blocked' || ISSUE_REASONS.has(e.reason);

function executionResult(call: StoredTrace[]) {
  return call.find(e => ['response', 'toolError', 'localOk', 'localError'].includes(e.reason));
}
function status(call: StoredTrace[]) {
  const execution = executionResult(call);
  if (execution) return 'Execution ' + execution.outcome.toLowerCase();
  const block = call.find(e => e.outcome === 'Blocked' && e.reason !== 'busy');
  if (block) return line(block);
  if (call.some(e => ['bridgeError', 'received', 'unknown', 'timeout', 'lost'].includes(e.reason)))
    return 'Execution unknown';
  if (call.some(e => ['dispatch', 'local', 'duplicate'].includes(e.reason))) return 'Execution in progress';
  if (call.some(e => e.reason === 'bridge')) return 'Pending';
  if (call.some(e => e.outcome === 'Skipped')) return 'Skipped';
  return 'Pending';
}
function guidance(turn: Turn) {
  const has = (reason: StoredTrace['reason']) => turn.rows.some(e => e.reason === reason);
  if (has('duplicateUnknown'))
    return 'Previous execution outcome is unknown. Check the tool or proxy for side effects before running again.';
  if (turn.gap || turn.calls.some(c => status(c) === 'Execution unknown'))
    return 'Check the tool or proxy before taking further action. A command may have run.';
  const updates: string[] = [];
  let approval = false;
  let running = false;
  let repeated = false;
  turn.calls.forEach(call => {
    const label = callLabel(turn, call[0]);
    const result = executionResult(call);
    if (result) updates.push(label + ' ' + result.outcome.toLowerCase() + '.');
    else if (call.some(e => e.reason === 'duplicateRepeat') && !call.some(e => e.reason === 'superseded')) {
      repeated = true;
      updates.push(label + ' was blocked as a repeated command.');
    } else if (call.some(e => e.reason === 'approval') && !call.some(e => e.reason === 'superseded')) {
      approval = true;
      updates.push(label + ' requires manual approval.');
    } else if (status(call) === 'Execution in progress') {
      running = true;
      updates.push(label + ' is in progress.');
    }
  });
  if (approval) return updates.join(' ') + ' Review the command on its original card before approving it.';
  if (repeated)
    return 'A repeated command was blocked automatically. Review the card and run manually only if intended.';
  if (running) return updates.join(' ') + ' Wait for the result.';
  if (has('draft')) return 'Your edit stopped automatic submission. Review the draft before sending.';
  if (has('stageTimeout')) return 'A stage timed out. Check the composer and tool card before retrying.';
  if (has('submitConfirmed')) return 'Submission confirmed by host.';
  if (has('unchecked')) return 'Submission unconfirmed. Check the conversation before sending again.';
  if (has('unconfirmed'))
    return (
      'Attachment was not confirmed; Dreamwalk attempted inline fallback or blocked duplicate resend.' +
      (has('response') ? ' The tool already ran.' : '')
    );
  if (has('disabled')) return 'Check tool permissions in the sidebar.';
  if (has('ambiguous') || (has('missing') && !has('response'))) return 'Check the full tool name in the sidebar.';
  if (has('offline')) return 'Check the connection in server settings.';
  if (has('invalid')) return 'Review the JSONL block for malformed or repeated calls.';
  if (has('toolError')) return 'Review the error on the tool card and check for partial effects.';
  if (has('insertError')) return 'Review the result on the card and check the composer for missing content.';
  if (has('navigation')) return 'The page changed. Check the original conversation and the proxy before taking action.';
  if (has('hostRestricted'))
    return 'The website restricted automation (sign-in, verification challenge, read-only view, or unsupported mode). Resolve it on the page, then click Re-check page controls.';
  if (has('selectorBroken'))
    return 'A required page control could not be found. Check the composer and tool card, then click Re-check page controls after reloading or updating the page.';
  if (has('busy')) return 'Wait for the host to finish and check the composer.';
  if (has('duplicateCompleted'))
    return 'This command already ran. Use Run again on the card if you want to execute it intentionally.';
  if (has('response')) return 'The tool already ran. Check the composer and conversation for delivery.';
  if (has('selectorFallback'))
    return 'Automation continued using fallback page selectors. Click Re-check page controls if the page layout changes.';
  return 'Check the original card for updates.';
}
const delivery = (e: StoredTrace) =>
  ['Delivery', 'Submission', 'File attachment', 'Preview verification', 'Insertion', 'Adapter health'].includes(
    e.stage,
  );
function Timeline({ events, turn }: { events: StoredTrace[]; turn: Turn }) {
  // Measure deltas against the unfiltered turn timeline so issue-only filtering doesn't skew step timings.
  const prevBySeq = new Map<number, StoredTrace>();
  for (let idx = 1; idx < turn.rows.length; idx++) {
    prevBySeq.set(turn.rows[idx].sequence, turn.rows[idx - 1]);
  }
  return (
    <ol>
      {events.map((e, i) => {
        const prev = prevBySeq.get(e.sequence);
        return (
          <li key={e.sequence} data-outcome={e.outcome} style={{ overflowWrap: 'anywhere' }}>
            {delivery(e) && e.attemptId && callLabel(turn, e) + ' · '}
            {line(e)}
            {prev && <small> · {formatDelta(e.time - prev.time)}</small>}
            {settings(e) !== settings(events[i - 1] ?? turn.first) && <small>{settings(e)}</small>}
          </li>
        );
      })}
    </ol>
  );
}
function Details({ turn, filter }: { turn: Turn; filter: TraceFilter }) {
  const ids = [...new Set(turn.rows.map(e => e.batchId))];
  const visibleCalls = filter === 'issues' ? turn.calls.filter(c => c.some(isIssueEvent)) : turn.calls;
  const sections = ids
    .map((id, i) => {
      const rawRows = turn.rows.filter(e => e.batchId === id && (delivery(e) || !e.attemptId));
      const rows = filter === 'issues' ? rawRows.filter(isIssueEvent) : rawRows;
      if (!rows.length) return null;
      const calls = turn.calls.filter(c => c[0].batchId === id);
      return (
        <section key={id ?? 'rpc'}>
          <h2>{id ? 'Batch delivery ' + (i + 1) : 'RPC activity'}</h2>
          {id && (
            <small>
              Known execution outcomes · {calls.filter(executionResult).length} of {calls.length}
            </small>
          )}
          <Timeline events={rows} turn={turn} />
        </section>
      );
    })
    .filter(Boolean);
  const summary = turnSummary(turn);
  const summaryBits = [
    (summary.durationMs / 1000).toFixed(2) + 's',
    summary.totalCalls
      ? [
          summary.succeeded ? `${summary.succeeded} ok` : '',
          summary.failed ? `${summary.failed} err` : '',
          summary.blocked ? `${summary.blocked} blocked` : '',
          summary.unknown ? `${summary.unknown} unknown` : '',
        ]
          .filter(Boolean)
          .join(', ')
      : '',
    summary.transport ? `transport=${summary.transport}` : '',
    summary.hidden ? 'hidden tab' : '',
  ].filter(Boolean);
  return (
    <>
      <p>{settings(turn.first)}</p>
      <small>
        {turn.first.adapter} · Tab {turn.first.tabId} · Turn {turn.first.sequence} ·{' '}
        {new Date(turn.last.time).toLocaleTimeString()}
      </small>
      {summaryBits.length > 0 && (
        <small style={{ display: 'block', marginTop: 4, overflowWrap: 'anywhere' }}>{summaryBits.join(' · ')}</small>
      )}
      {turn.gap && <strong>⚠ Incomplete history</strong>}
      <aside role="status">{guidance(turn)}</aside>
      {visibleCalls.map((call, i) => (
        <details key={call[0].attemptId} open={i === 0}>
          <summary>
            {callLabel(turn, call[0])} · {status(call)}
          </summary>
          <Timeline events={call.filter(e => !delivery(e) && (filter === 'all' || isIssueEvent(e)))} turn={turn} />
        </details>
      ))}
      {sections}
      {filter === 'issues' && !visibleCalls.length && !sections.length && !turn.gap && (
        <p style={{ marginTop: 12, color: 'var(--ma-muted-foreground)' }}>No issues recorded for this turn.</p>
      )}
    </>
  );
}
export function TraceInspector() {
  const port = useRef<chrome.runtime.Port | undefined>(undefined);
  const viewTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [view, setView] = useState<InspectorView>('trace');
  const [rows, setRows] = useState<StoredTrace[]>([]);
  const [selected, select] = useState('');
  const [filter, setFilter] = useState<TraceFilter>('all');
  const [notice, setNotice] = useState('');
  const [connected, setConnected] = useState(false);
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const theme = () => {
      document.documentElement.classList.toggle('dark', media.matches);
      document.body.dataset.theme = media.matches ? 'dark' : 'light';
    };
    theme();
    media.addEventListener('change', theme);
    let timer: number;
    let closed = false;
    function retry() {
      setConnected(false);
      if (!closed) timer = window.setTimeout(connect, 1000);
    }
    function connect() {
      try {
        const channel = chrome.runtime.connect({ name: 'mcp-trace-inspector' });
        port.current = channel;
        channel.onDisconnect.addListener(retry);
        channel.onMessage.addListener(message => {
          if (!Array.isArray(message?.snapshot)) return;
          const next = message.snapshot.map(restore).filter(Boolean) as StoredTrace[];
          setRows(next);
          setConnected(true);
          setNotice(message.notice);
          select(id => (next.some(e => key(e) === id) ? id : ''));
        });
      } catch {
        retry();
      }
    }
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      port.current?.disconnect();
      media.removeEventListener('change', theme);
    };
  }, []);
  const history = turns(rows);
  const current = history.find(t => key(t.first) === selected) ?? history[0];
  useEffect(() => setFeedback(''), [current?.first.turnId]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report(current, chrome.runtime.getManifest().version));
      setFeedback('Diagnostics copied.');
    } catch {
      setFeedback('Clipboard unavailable. Allow clipboard access and try again.');
    }
  };
  const copyJson = async () => {
    try {
      await navigator.clipboard.writeText(reportJson(current, chrome.runtime.getManifest().version));
      setFeedback('JSON diagnostics copied.');
    } catch {
      setFeedback('Clipboard unavailable. Allow clipboard access and try again.');
    }
  };
  const handleViewTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number, optionValue: InspectorView) => {
    const count = VIEW_OPTIONS.length;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      const next = (index + 1) % count;
      viewTabRefs.current[next]?.focus();
      setView(VIEW_OPTIONS[next].value);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = (index - 1 + count) % count;
      viewTabRefs.current[prev]?.focus();
      setView(VIEW_OPTIONS[prev].value);
    } else if (event.key === 'Home') {
      event.preventDefault();
      viewTabRefs.current[0]?.focus();
      setView(VIEW_OPTIONS[0].value);
    } else if (event.key === 'End') {
      event.preventDefault();
      viewTabRefs.current[count - 1]?.focus();
      setView(VIEW_OPTIONS[count - 1].value);
    } else if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      setView(optionValue);
    }
  };
  return (
    <main>
      <header>
        <h1>{view === 'trace' ? 'Automation trace' : 'Live metrics'}</h1>
        <GlassButton
          material="tinted"
          size="sm"
          className={secondaryGlassClass}
          onClick={() => void chrome.runtime.openOptionsPage()}>
          Settings
        </GlassButton>
      </header>
      <div className="inspector-tabs-wrap">
        <div
          role="tablist"
          aria-label="Inspector view"
          className="relative isolate inline-flex items-center gap-1 rounded-full bg-neutral-200/80 p-1 dark:bg-neutral-800">
          {VIEW_OPTIONS.map((option, index) => {
            const selected = view === option.value;
            return (
              <button
                key={option.value}
                ref={el => {
                  viewTabRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setView(option.value)}
                onKeyDown={event => handleViewTabKeyDown(event, index, option.value)}
                className={`relative inline-flex h-7 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent px-3 text-xs font-semibold whitespace-nowrap transition-colors duration-150 outline-none select-none focus-visible:ring-2 focus-visible:ring-[#3291FF] motion-reduce:transition-none ${
                  selected
                    ? 'text-neutral-900 dark:text-white'
                    : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white'
                }`}>
                {selected && (
                  <span aria-hidden className="absolute inset-0 rounded-full bg-white shadow-sm dark:bg-neutral-600" />
                )}
                <span className="relative z-10">{option.label}</span>
              </button>
            );
          })}
        </div>
      </div>
      {view === 'metrics' ? (
        <MetricsPanel />
      ) : (
        <>
          <div role="status">{!connected ? 'Disconnected. Reconnecting…' : notice}</div>
          {current ? (
            <>
              <label>
                Recent turns
                <select
                  value={key(current.first)}
                  onChange={e => {
                    select(e.target.value);
                    setFeedback('');
                  }}>
                  {history.map(({ first, last }) => (
                    <option key={key(first)} value={key(first)}>
                      {first.adapter} · Tab {first.tabId} · Turn {first.sequence} ·{' '}
                      {new Date(last.time).toLocaleTimeString()}
                    </option>
                  ))}
                </select>
              </label>
              <div style={{ margin: '12px 0' }}>
                <GlassTabs
                  aria-label="Filter trace events"
                  surface="liquid"
                  size="sm"
                  className="bg-neutral-200/80 dark:bg-neutral-800"
                  highlightClassName="bg-white shadow-sm dark:bg-neutral-600"
                  value={filter}
                  onValueChange={setFilter}
                  options={[
                    { value: 'all', label: 'All' },
                    { value: 'issues', label: 'Issues' },
                  ]}
                />
              </div>
              <Details key={key(current.first)} turn={current} filter={filter} />
            </>
          ) : (
            <p>No recent activity. Tool calls will appear here.</p>
          )}
          <footer style={{ flexWrap: 'wrap' }}>
            <GlassButton material="tinted" size="sm" className={primaryGlassClass} disabled={!current} onClick={copy}>
              Copy diagnostics
            </GlassButton>
            <GlassButton
              material="tinted"
              size="sm"
              className={secondaryGlassClass}
              disabled={!current}
              onClick={copyJson}>
              Copy JSON
            </GlassButton>
            <GlassButton
              material="tinted"
              size="sm"
              className={secondaryGlassClass}
              disabled={!connected || !current}
              onClick={() => {
                try {
                  port.current?.postMessage({ action: 'clear' });
                  setFeedback('');
                } catch {
                  setFeedback('Clear failed. Reconnect and try again.');
                }
              }}>
              Clear history
            </GlassButton>
          </footer>
          <div role="status">{feedback}</div>
          <small>
            Local to this browser session. Clearing removes diagnostics for all tabs and open inspectors. It does not
            cancel calls or erase chat history.
          </small>
        </>
      )}
    </main>
  );
}
