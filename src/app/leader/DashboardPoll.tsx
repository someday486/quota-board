'use client';

import { useEffect, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';
import styles from './DashboardPoll.module.css';

type Poll = { id: string; question: string; options: string[] };

async function readPendingPoll(signal: AbortSignal): Promise<Poll | null> {
  const { data, error } = await supabase.rpc('get_pending_dashboard_poll').abortSignal(signal);
  if (error || !Array.isArray(data)) return null;
  return (data[0] as Poll | undefined) ?? null;
}

export default function DashboardPoll() {
  const [poll, setPoll] = useState<Poll | null>(null);
  const [choice, setChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void readPendingPoll(controller.signal).then((pending) => {
      if (!controller.signal.aborted) setPoll(pending);
    }).catch(() => {});
    return () => controller.abort();
  }, [version]);

  useEffect(() => {
    const modal = dialog.current;
    if (!poll || !modal) return;
    modal.showModal();
    return () => { if (modal.open) modal.close(); };
  }, [poll]);

  function dismiss() {
    setPoll(null);
    setChoice(null);
    setError('');
  }

  async function submit() {
    if (busy || !poll || choice === null) return;
    setBusy(true);
    setError('');
    try {
      const result = await supabase.rpc('submit_dashboard_poll_vote', {
        p_poll_id: poll.id,
        p_option_index: choice + 1,
      });
      if (result.error) throw result.error;
      if (result.data === 'recorded' || result.data === 'already_voted' || result.data === 'closed') {
        dismiss();
        setVersion((value) => value + 1);
      } else {
        setError('선택지를 다시 확인해 주세요.');
      }
    } catch {
      setError('투표를 저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  if (!poll) return null;

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby="dashboard-poll-question"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) dismiss();
      }}
    >
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <p className={styles.label}>투표</p>
        <h2 id="dashboard-poll-question">{poll.question}</h2>
        <fieldset className={styles.choices} aria-label="투표 선택지" disabled={busy}>
          {poll.options.map((label, index) => (
            <label className={styles.option} key={label}>
              <input type="radio" name="dashboard-poll-option" checked={choice === index} onChange={() => setChoice(index)} />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.actions}>
          <button type="button" onClick={dismiss} disabled={busy}>나중에</button>
          <button type="submit" disabled={choice === null || busy}>{busy ? '제출 중…' : '투표하기'}</button>
        </div>
      </form>
    </dialog>
  );
}
