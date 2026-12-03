'use client';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import DashboardPollImage, { DashboardPollImageFrame } from './DashboardPollImage';
import styles from './DashboardPollDialog.module.css';

export type DashboardPollBallot = {
  question: string;
  options: string[];
  image_path?: string | null;
  option_image_paths?: (string | null)[] | null;
  localOptionImages?: (string | null)[];
};

type Props = {
  ballot: DashboardPollBallot;
  onDismiss: (showNext?: boolean) => void;
  onVote?: (optionIndex: number) => Promise<string>;
  onUpdate?: () => void;
  onInactive?: () => void;
};

export default function DashboardPollDialog({ ballot, onDismiss, onVote, onUpdate, onInactive }: Props) {
  const [choice, setChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const preview = !onVote;
  const hasOptionPhotos = ballot.option_image_paths?.some(Boolean) || ballot.localOptionImages?.some(Boolean);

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
    if (!onVote) {
      setMessage(`${ballot.options[choice]} 선택 확인 · 저장되지 않음`);
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const result = await onVote(choice + 1);
      if (result === 'recorded' || result === 'already_voted' || result === 'closed') {
        onDismiss(true);
      } else if (result === 'inactive') {
        onInactive?.();
      } else if (result === 'updated') {
        setChoice(null);
        setMessage('투표 내용이 변경되었습니다. 새 선택지를 확인해 주세요.');
        onUpdate?.();
      } else {
        setMessage('선택지를 다시 확인해 주세요.');
      }
    } catch {
      setMessage('투표를 저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className={hasOptionPhotos ? `${styles.dialog} ${styles.wide}` : styles.dialog}
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); if (!busy) onDismiss(); }}
    >
      <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <header className={styles.header}>
          <div className={styles.headerLine}>
            <div className={styles.badges}>
              <span className={styles.badge}><span aria-hidden="true" className={styles.ballotMark} />팀 투표</span>
              {preview && <span className={styles.previewBadge}>미리보기 · 저장 안 됨</span>}
            </div>
            <button type="button" className={styles.close} disabled={busy} aria-label="투표 창 닫기" title="닫기" onClick={() => onDismiss()}>×</button>
          </div>
          <h2 id={titleId}>{ballot.question}</h2>
        </header>

        <div className={styles.content}>
          {ballot.image_path && <DashboardPollImage key={ballot.image_path} path={ballot.image_path} />}
          <fieldset className={hasOptionPhotos ? `${styles.choices} ${styles.comparison}` : styles.choices} aria-label="투표 선택지" disabled={busy}>
            {ballot.options.map((label, index) => {
              const path = ballot.option_image_paths?.[index];
              const local = ballot.localOptionImages?.[index];
              const alt = `${label} 사진`;
              return (
                <div className={styles.optionCard} key={`${index}:${label}`}>
                  <label className={styles.option}>
                    <input type="radio" name={titleId} checked={choice === index} onChange={() => { setChoice(index); setMessage(''); }} />
                    <span className={styles.ordinal} aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
                    <span className={styles.optionLabel}>{label}</span>
                    <span className={styles.radioMark} aria-hidden="true" />
                  </label>
                  {local ? <DashboardPollImageFrame src={local} alt={alt} className={styles.optionMedia} />
                    : path && <DashboardPollImage key={path} path={path} alt={alt} className={styles.optionMedia} />}
                </div>
              );
            })}
          </fieldset>
        </div>

        <footer className={styles.footer}>
          {message && <p className={preview ? styles.previewMessage : styles.error} role={preview ? 'status' : 'alert'}>{message}</p>}
          <div className={styles.actions}>
            <button type="button" className={styles.secondary} onClick={() => onDismiss()} disabled={busy}>{preview ? '닫기' : '나중에'}</button>
            <button type="submit" className={styles.primary} disabled={choice === null || busy}>
              {preview ? '선택 확인' : busy ? '제출 중…' : '투표하기'}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}
