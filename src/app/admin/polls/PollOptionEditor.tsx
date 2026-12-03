'use client';

import { useCallback, useRef, useState, type ClipboardEvent } from 'react';
import DashboardPollImage from '@/components/DashboardPollImage';
import { POLL_IMAGE_ACCEPT, prepareDashboardPollImage } from '@/lib/dashboardPollImage';
import styles from './page.module.css';

export type DraftOption = { id: number; label: string; photo?: Blob; imagePath?: string; preparing?: boolean };

export default function PollOptionEditor({ option, index, update, remove }: {
  option: DraftOption;
  index: number;
  update: (patch: Partial<Omit<DraftOption, 'id'>>) => void;
  remove?: () => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const attempt = useRef(0);
  const [error, setError] = useState('');
  const preview = useCallback((image: HTMLImageElement | null) => {
    if (!image || !option.photo) return;
    const src = URL.createObjectURL(option.photo);
    image.src = src;
    return () => URL.revokeObjectURL(src);
  }, [option.photo]);
  const label = `선택지 ${index + 1}`;
  const hasPhoto = Boolean(option.photo || option.imagePath);

  async function choosePhoto(file: File) {
    const current = ++attempt.current;
    update({ preparing: true });
    setError('');
    try {
      const photo = await prepareDashboardPollImage(file);
      if (current === attempt.current) update({ photo, imagePath: undefined, preparing: false });
    } catch (err) {
      if (current === attempt.current) {
        setError(err instanceof Error ? err.message : '사진을 처리하지 못했습니다.');
        update({ preparing: false });
      }
    }
  }

  function pastePhoto(event: ClipboardEvent<HTMLDivElement>) {
    if (event.currentTarget.closest('fieldset')?.disabled) return;
    const clipboard = event.clipboardData;
    const file = Array.from(clipboard.items).find((item) => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile()
      ?? Array.from(clipboard.files).find((item) => item.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    void choosePhoto(file);
  }

  return (
    <div className={styles.optionEditor} onPaste={pastePhoto}>
      <div className={styles.optionRow}>
        <label className={styles.field}>
          {label}
          <input required maxLength={80} value={option.label} onChange={(event) => update({ label: event.target.value })} />
        </label>
        {remove && (
          <button type="button" aria-label={`${label} 삭제`} title="선택지 삭제" onClick={() => { attempt.current++; remove(); }}>×</button>
        )}
      </div>
      <input type="file" ref={fileInput} accept={POLL_IMAGE_ACCEPT} hidden onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void choosePhoto(file);
      }} />
      {option.photo && (
        // eslint-disable-next-line @next/next/no-img-element
        <img ref={preview} className={styles.optionPreview} alt={`${label} 사진 미리보기`} />
      )}
      {!option.photo && option.imagePath && <DashboardPollImage key={option.imagePath} path={option.imagePath} alt={`${label} 사진 미리보기`} />}
      <div className={styles.actions}>
        <button type="button" aria-label={`${label} 사진 ${hasPhoto ? '변경' : '선택'}`} onClick={() => fileInput.current?.click()}>
          {hasPhoto ? '사진 변경' : '사진 선택'}
        </button>
        {hasPhoto && <button type="button" aria-label={`${label} 사진 제거`} onClick={() => {
          attempt.current++;
          setError('');
          update({ photo: undefined, imagePath: undefined, preparing: false });
        }}>사진 제거</button>}
      </div>
      {option.preparing && <p className={styles.meta} role="status">사진 처리 중…</p>}
      {error && <p className={styles.error} role="alert">{error}</p>}
    </div>
  );
}
