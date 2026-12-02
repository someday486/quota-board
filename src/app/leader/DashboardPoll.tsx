'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import DashboardPollImage from '@/components/DashboardPollImage';
import { supabase } from '@/lib/supabase';
import styles from './DashboardPoll.module.css';

type Poll = { id: string; question: string; options: string[]; image_path?: string | null; option_image_paths?: (string | null)[] | null };

const POLL_TOPIC = 'dashboard-polls';

export default function DashboardPoll() {
  const [poll, setPoll] = useState<Poll | null>(null);
  const skippedIds = useRef(new Set<string>());
  const refresh = useRef<(() => void) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const skipped = skippedIds.current;
    let timer: number | undefined;
    let reading = false;
    let readAgain = false;

    async function readPending() {
      timer = undefined;
      if (controller.signal.aborted || document.visibilityState !== 'visible') return;
      reading = true;
      try {
        const args = { p_skipped_poll_ids: [...skipped] };
        let { data, error } = await supabase.rpc('get_pending_dashboard_poll_with_option_images', args).abortSignal(controller.signal);
        for (const name of ['get_pending_dashboard_poll_with_image', 'get_pending_dashboard_poll']) {
          if (controller.signal.aborted || error?.code !== 'PGRST202') break;
          ({ data, error } = await supabase.rpc(name, args).abortSignal(controller.signal));
        }
        if (controller.signal.aborted || error || !Array.isArray(data)) return;
        const pending = (data[0] as Poll | undefined) ?? null;
        // A read started before a dismissal must not bring that poll back.
        setPoll((current) => {
          if ((pending && skipped.has(pending.id)) || pending?.id === current?.id) return current;
          return pending;
        });
      } catch {
        // Leave any open poll intact on a transient connection error.
      } finally {
        reading = false;
        if (readAgain) {
          readAgain = false;
          scheduleRead();
        }
      }
    }

    function scheduleRead(delay = 120) {
      if (controller.signal.aborted || document.visibilityState !== 'visible') return;
      if (reading) {
        readAgain = true;
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void readPending(), delay);
    }

    const catchUp = () => scheduleRead();
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) catchUp(); };
    refresh.current = catchUp;
    // Read after joining to avoid missing a commit during connect; fall back if the socket is slow.
    scheduleRead(1500);
    const channel = supabase.channel(POLL_TOPIC, { config: { private: true } })
      .on('broadcast', { event: 'polls_changed' }, catchUp)
      .subscribe((status) => { if (status === 'SUBSCRIBED') catchUp(); });
    document.addEventListener('visibilitychange', catchUp);
    window.addEventListener('online', catchUp);
    window.addEventListener('pageshow', onPageShow);

    return () => {
      controller.abort();
      refresh.current = null;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', catchUp);
      window.removeEventListener('online', catchUp);
      window.removeEventListener('pageshow', onPageShow);
      void supabase.removeChannel(channel);
    };
  }, []);

  function dismiss(id: string, showNext = false) {
    skippedIds.current.add(id);
    setPoll((current) => current?.id === id ? null : current);
    if (showNext) refresh.current?.();
  }

  return poll && <PollDialog key={poll.id} poll={poll} onDismiss={(showNext) => dismiss(poll.id, showNext)} />;
}

function PollDialog({ poll, onDismiss }: { poll: Poll; onDismiss: (showNext?: boolean) => void }) {
  const [choice, setChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const hasOptionPhotos = poll.option_image_paths?.some(Boolean);

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    const previousFocus = document.activeElement;
    modal.showModal();
    return () => {
      if (modal.open) modal.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected && document.activeElement === document.body) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  async function submit() {
    if (busy || choice === null) return;
    setBusy(true);
    setError('');
    try {
      const result = await supabase.rpc('submit_dashboard_poll_vote', {
        p_poll_id: poll.id,
        p_option_index: choice + 1,
      });
      if (result.error) throw result.error;
      if (result.data === 'recorded' || result.data === 'already_voted' || result.data === 'closed') {
        onDismiss(true);
      } else {
        setError('선택지를 다시 확인해 주세요.');
      }
    } catch {
      setError('투표를 저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className={hasOptionPhotos ? `${styles.dialog} ${styles.comparisonDialog}` : styles.dialog}
      aria-labelledby="dashboard-poll-question"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onDismiss();
      }}
    >
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <p className={styles.label}>투표</p>
        <h2 id="dashboard-poll-question">{poll.question}</h2>
        {poll.image_path && <DashboardPollImage key={poll.image_path} path={poll.image_path} />}
        <fieldset className={hasOptionPhotos ? `${styles.choices} ${styles.comparison}` : styles.choices} aria-label="투표 선택지" disabled={busy}>
          {poll.options.map((label, index) => {
            const path = poll.option_image_paths?.[index];
            return (
              <div className={styles.optionCard} key={label}>
                <label className={styles.option}>
                  <input type="radio" name="dashboard-poll-option" checked={choice === index} onChange={() => setChoice(index)} />
                  <span>{label}</span>
                </label>
                {path && <DashboardPollImage key={path} path={path} alt={`${label} 사진`} />}
              </div>
            );
          })}
        </fieldset>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.actions}>
          <button type="button" onClick={() => onDismiss()} disabled={busy}>나중에</button>
          <button type="submit" disabled={choice === null || busy}>{busy ? '제출 중…' : '투표하기'}</button>
        </div>
      </form>
    </dialog>
  );
}
