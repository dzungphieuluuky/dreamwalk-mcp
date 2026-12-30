import { useEffect, useRef, useState } from 'react';
import { subscribeDomHub } from '../../core/dom-hub';
import { useUserPreferences } from '../../stores/appState';
import {
  review,
  shouldClean,
  positive,
  usage,
  sameHistory,
  visibleHost,
  type Preview,
} from '../../plugins/adapters/aistudio-cleanup';
import { startPass } from '../../plugins/adapters/aistudio-pass';

export type StudioWork = { cancel: AbortController; status: string };

export function StudioContext({
  back,
  setWork,
  enabled,
}: {
  back: () => void;
  setWork: (work?: StudioWork) => void;
  enabled: boolean;
}) {
  const { preferences, updatePreferences } = useUserPreferences();
  const saved = preferences.studioLimits ?? { trigger: 0, target: 0, recent: 5 };
  const [values, setValues] = useState({
    trigger: String(saved.trigger || ''),
    target: String(saved.target || ''),
    recent: String(saved.recent),
  });
  const limits = { trigger: Number(values.trigger), target: Number(values.target), recent: Number(values.recent) };
  const [count, setCount] = useState(usage);
  const [preview, setPreview] = useState<Preview>();
  const [status, setStatus] = useState('');
  const task = useRef<AbortController | undefined>(undefined);
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    backRef.current?.focus();
  }, []);
  const error =
    count === undefined
      ? 'Cannot verify the conversation token count.'
      : Object.values(values).some(v => !/^\d+$/.test(v) || !positive(Number(v)))
        ? 'Enter positive whole numbers for all three settings.'
        : limits.target >= limits.trigger
          ? 'Target must be below trigger.'
          : '';

  useEffect(() => {
    const cancel = () => task.current?.abort();
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    const reset = () => {
      cancel();
      setPreview(undefined);
      setStatus('Conversation changed. Preview again.');
    };
    let timer = 0;
    const refresh = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const next = usage();
        setCount(next);
        try {
          if (preview && (next !== preview.count || !sameHistory(preview.snapshot))) reset();
        } catch {
          reset();
        }
      }, 180);
    };
    const watchedHosts = ['.chat-session-content', '.token-count-container']
      .map(selector => visibleHost(selector))
      .filter((el): el is HTMLElement => Boolean(el));
    const unsubscribeDomHub = subscribeDomHub(
      ({ changedTargets }) => {
        if (watchedHosts.length === 0) {
          refresh();
          return;
        }
        for (const target of changedTargets) {
          if (watchedHosts.some(host => host === target || host.contains(target) || host.parentElement === target)) {
            refresh();
            return;
          }
        }
      },
      {
        throttleMs: 150,
        types: ['childList', 'characterData', 'attributes'],
        attributeFilter: ['class', 'id', 'data-exchange-id', 'aria-busy'],
      },
    );
    window.addEventListener('pagehide', reset);
    window.addEventListener('popstate', reset);
    navigation?.addEventListener('navigate', reset);
    return () => {
      cancel();
      unsubscribeDomHub();
      clearTimeout(timer);
      window.removeEventListener('pagehide', reset);
      window.removeEventListener('popstate', reset);
      navigation?.removeEventListener('navigate', reset);
    };
  }, [preview]);

  async function inspect() {
    task.current?.abort();
    const controller = new AbortController();
    task.current = controller;
    const { signal } = controller;
    const stop = (event: Event) => {
      controller.abort(['wheel', 'touchstart'].includes(event.type) ? 'moved' : undefined);
      setStatus('Preview cancelled.');
    };
    for (const event of ['wheel', 'touchstart', 'pointerdown', 'keydown'])
      window.addEventListener(event, stop, { signal, capture: true });
    setStatus('Checking exchange parts…');
    try {
      const result = await review(limits.recent, signal);
      if (signal.aborted) return;
      setCount(result.count);
      updatePreferences({ studioLimits: limits });
      setPreview(result);
      setStatus('');
    } catch (e) {
      if (!signal.aborted) setStatus((e as Error).message);
    } finally {
      controller.abort();
    }
  }

  return (
    <section className="dw-studio">
      <button ref={backRef} type="button" onClick={back}>
        ← Settings
      </button>
      <strong>Context management</strong>
      <div>Current usage · {count === undefined ? 'Unavailable' : count.toLocaleString() + ' tokens'}</div>
      {Object.entries({ trigger: 'Trigger tokens', target: 'Target tokens', recent: 'Keep recent exchanges' }).map(
        ([key, label]) => (
          <label key={key}>
            {label}
            <input
              inputMode="numeric"
              value={values[key as keyof typeof values]}
              onChange={event => {
                task.current?.abort();
                setValues({ ...values, [key]: event.target.value });
                setPreview(undefined);
                setStatus('');
                setCount(usage());
              }}
            />
          </label>
        ),
      )}
      <button type="button" disabled={!!error} onClick={inspect}>
        Preview cleanup
      </button>
      <div role="status">
        {error || status}
        {!error && preview && !status && (
          <>
            <div>
              {shouldClean(preview.count, limits, false) ? 'Trigger reached.' : 'Below trigger.'} Keep the first and
              last {limits.recent} exchanges.
            </div>
            {preview.candidates.map(g => (
              <div key={g.id}>
                Exchange {preview.snapshot.groups.findIndex(row => row.id === g.id) + 1} · {g.turnIds.length} parts
              </div>
            ))}
            <div>Up to three exchanges per pass. Stop early at the target. Savings are measured after deletion.</div>
            <div className="dw-warning">
              AI Studio deletes each part immediately from saved history. Dreamwalk cannot undo this. Stopping midway
              may leave part of an exchange.
            </div>
          </>
        )}
      </div>
      {import.meta.env.MODE === 'studio-fixture' && preview && !status && !error && enabled ? (
        [false, true].map(auto => (
          <button
            key={String(auto)}
            type="button"
            onClick={event => {
              if (event.isTrusted) startPass(preview, limits, auto, setWork);
            }}>
            {auto ? 'Enable for this conversation' : 'Delete oldest exchange'}
          </button>
        ))
      ) : (
        <div>
          {import.meta.env.MODE === 'studio-fixture'
            ? 'Review the preview before continuing.'
            : 'Preview only. Automatic and manual deletion are unavailable.'}
        </div>
      )}
    </section>
  );
}
