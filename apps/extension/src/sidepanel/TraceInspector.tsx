import { useEffect, useRef, useState } from 'react';
import {
  key,
  line,
  report,
  restore,
  settings,
  turns,
  type StoredTrace,
  type Turn,
} from '../../../../packages/core-automation/src/diagnostics';
import '../../../../packages/shared/lib/tokens.css';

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
  turn.calls.forEach((call, index) => {
    const label = 'Call ' + (index + 1);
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
      'Review needed. Check the attachment in the composer before sending.' +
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
  return (
    <ol>
      {events.map((e, i) => (
        <li key={e.sequence} data-outcome={e.outcome}>
          {delivery(e) &&
            e.attemptId &&
            'Call ' + (1 + turn.calls.findIndex(c => c[0].attemptId === e.attemptId)) + ' · '}
          {line(e)}
          {settings(e) !== settings(events[i - 1] ?? turn.first) && <small>{settings(e)}</small>}
        </li>
      ))}
    </ol>
  );
}
function Details({ turn }: { turn: Turn }) {
  const ids = [...new Set(turn.rows.map(e => e.batchId))];
  return (
    <>
      <p>{settings(turn.first)}</p>
      <small>
        {turn.first.adapter} · Tab {turn.first.tabId} · Turn {turn.first.sequence} ·{' '}
        {new Date(turn.last.time).toLocaleTimeString()}
      </small>
      {turn.gap && <strong>⚠ Incomplete history</strong>}
      <aside role="status">{guidance(turn)}</aside>
      {turn.calls.map((call, i) => (
        <details key={call[0].attemptId} open={i === 0}>
          <summary>
            Call {i + 1} · {status(call)}
          </summary>
          <Timeline events={call.filter(e => !delivery(e))} turn={turn} />
        </details>
      ))}
      {ids.map((id, i) => {
        const rows = turn.rows.filter(e => e.batchId === id && (delivery(e) || !e.attemptId));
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
      })}
    </>
  );
}
export function TraceInspector() {
  const port = useRef<chrome.runtime.Port | undefined>(undefined);
  const [rows, setRows] = useState<StoredTrace[]>([]);
  const [selected, select] = useState('');
  const [notice, setNotice] = useState('');
  const [connected, setConnected] = useState(false);
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const theme = () => document.documentElement.classList.toggle('dark', media.matches);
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
  return (
    <main>
      <header>
        <h1>Automation trace</h1>
        <button onClick={() => void chrome.runtime.openOptionsPage()}>Settings</button>
      </header>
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
          <Details key={key(current.first)} turn={current} />
        </>
      ) : (
        <p>No recent activity. Tool calls will appear here.</p>
      )}
      <footer>
        <button disabled={!current} onClick={copy}>
          Copy diagnostics
        </button>
        <button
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
        </button>
      </footer>
      <div role="status">{feedback}</div>
      <small>
        Local to this browser session. Clearing removes diagnostics for all tabs and open inspectors. It does not cancel
        calls or erase chat history.
      </small>
    </main>
  );
}
