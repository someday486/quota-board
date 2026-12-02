'use client';

import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import DashboardPollImage, { DashboardPollImagePreview } from '@/components/DashboardPollImage';
import { POLL_IMAGE_ACCEPT, POLL_IMAGE_BUCKET, prepareDashboardPollImage } from '@/lib/dashboardPollImage';
import { supabase } from '@/lib/supabase';
import AdminHeader from '../_components/AdminHeader';
import styles from './page.module.css';

type AdminPoll = {
  id: string;
  question: string;
  options: string[];
  counts: number[];
  created_at: string;
  closed_at: string | null;
  image_path?: string | null;
};

type DraftPhoto = { blob: Blob; src: string };

function pollError(code: string, fallback: string) {
  if (code === 'PGRST202') return '투표 기능의 Supabase 마이그레이션을 먼저 적용해 주세요.';
  if (code === '42501') return '관리자만 투표를 관리할 수 있습니다.';
  return fallback;
}

async function listPolls(signal?: AbortSignal) {
  const query = supabase.rpc('admin_list_dashboard_polls_with_images');
  const result = await (signal ? query.abortSignal(signal) : query);
  if (result.error?.code !== 'PGRST202' || signal?.aborted) return result;
  const fallback = supabase.rpc('admin_list_dashboard_polls');
  return await (signal ? fallback.abortSignal(signal) : fallback);
}

const koreanDate = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short',
});

export default function AdminPollsPage() {
  const router = useRouter();
  const [polls, setPolls] = useState<AdminPoll[]>([]);
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [loading, setLoading] = useState(true);
  const [canManage, setCanManage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmClose, setConfirmClose] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [photo, setPhoto] = useState<DraftPhoto | null>(null);
  const [preparingPhoto, setPreparingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState('');
  const [previewPoll, setPreviewPoll] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const photoAttempt = useRef(0);

  async function choosePhoto(file: File) {
    const attempt = ++photoAttempt.current;
    setPreparingPhoto(true);
    setPhotoError('');
    try {
      const blob = await prepareDashboardPollImage(file);
      if (photoAttempt.current === attempt) setPhoto({ blob, src: URL.createObjectURL(blob) });
    } catch (err) {
      if (photoAttempt.current === attempt) {
        setPhotoError(err instanceof Error ? err.message : '사진을 처리하지 못했습니다.');
      }
    } finally {
      if (photoAttempt.current === attempt) setPreparingPhoto(false);
    }
  }

  const pastePhoto = useEffectEvent((event: ClipboardEvent) => {
    if (!canManage || busy) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const file = Array.from(clipboard.items).find((item) => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile()
      ?? Array.from(clipboard.files).find((item) => item.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    void choosePhoto(file);
  });

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => pastePhoto(event);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('paste', onPaste);
      photoAttempt.current += 1;
    };
  }, []);

  useEffect(() => () => { if (photo) URL.revokeObjectURL(photo.src); }, [photo]);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const { data: session } = await supabase.auth.getSession();
        if (controller.signal.aborted) return;
        if (!session.session) {
          router.replace('/login');
          return;
        }
        const { data, error } = await listPolls(controller.signal);
        if (controller.signal.aborted) return;
        if (error) {
          setError(pollError(error.code, '투표 목록을 불러오지 못했습니다.'));
          return;
        }
        setPolls(data as AdminPoll[]);
        setCanManage(true);
      } catch {
        if (!controller.signal.aborted) setError('투표 목록을 불러오지 못했습니다.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [router]);

  async function refresh() {
    const { data, error } = await listPolls();
    if (error) {
      setError(pollError(error.code, '투표 목록을 불러오지 못했습니다.'));
    } else {
      setPolls(data as AdminPoll[]);
      setCanManage(true);
    }
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch {
      setError('투표 서버에 연결하지 못했습니다. 목록을 새로고침해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || preparingPhoto) return;
    void run(async () => {
      const labels = options.map((label) => label.trim());
      if (!question.trim() || labels.some((label) => !label) || new Set(labels.map((label) => label.toLowerCase())).size !== labels.length) {
        setError('질문과 모든 선택지를 입력하고, 같은 선택지는 하나만 남겨 주세요.');
        return;
      }
      const bucket = supabase.storage.from(POLL_IMAGE_BUCKET);
      const args = { p_question: question, p_options: labels };
      let uploadedPath: string | null = null;
      let created = false;
      try {
        if (photo) {
          const { data: { session } } = await supabase.auth.getSession();
          if (!session) {
            setError('로그인 상태를 확인한 뒤 다시 시도해 주세요.');
            return;
          }
          const path = `${session.user.id}/${crypto.randomUUID()}.webp`;
          const { error: uploadError } = await bucket.upload(path, photo.blob, { contentType: 'image/webp' });
          if (uploadError) {
            setError('사진을 업로드하지 못했습니다. 잠시 후 다시 시도해 주세요.');
            return;
          }
          uploadedPath = path;
        }
        const { error } = await supabase.rpc('admin_create_dashboard_poll', uploadedPath ? { ...args, p_image_path: uploadedPath } : args);
        if (error) {
          setError(pollError(error.code, '투표를 등록하지 못했습니다.'));
          return;
        }
        created = true;
      } finally {
        if (!created && uploadedPath) {
          // Storage refuses to remove a file already attached by a successful commit.
          void bucket.remove([uploadedPath]).catch(() => {});
        }
      }
      setQuestion('');
      setOptions(['', '']);
      setPhoto(null);
      setPhotoError('');
      setNotice('투표를 등록했습니다.');
      await refresh();
    });
  }

  function close(pollId: string) {
    void run(async () => {
      const { error } = await supabase.rpc('admin_close_dashboard_poll', { p_poll_id: pollId });
      if (error) {
        setError(pollError(error.code, '투표를 마감하지 못했습니다.'));
        return;
      }
      setConfirmClose(null);
      setNotice('투표를 마감했습니다.');
      await refresh();
    });
  }

  return (
    <main className={styles.page} lang="ko-KR">
      <div className={styles.layout}>
        <AdminHeader
          adminName="관리자"
          todayLabel=""
          activePage="polls"
          onGoDashboard={() => router.push('/admin')}
          onGoPeople={() => router.push('/admin/people')}
          onGoWiki={() => router.push('/wiki')}
          onGoRecordings={() => router.push('/admin/recordings')}
          onGoHr={() => router.push('/hr/calendar')}
          onLogout={async () => { await supabase.auth.signOut(); router.replace('/login'); }}
        />
        <h1>투표 관리</h1>
        {error && <p className={styles.error} role="alert">{error}</p>}
        {notice && <p className={styles.notice} role="status">{notice}</p>}
        {canManage && (
          <section className={styles.section} aria-labelledby="new-poll">
            <h2 id="new-poll">새 투표</h2>
            <form className={styles.form} onSubmit={create}>
              <fieldset disabled={busy}>
                <label className={styles.field}>
                  질문
                  <input required maxLength={200} value={question} onChange={(event) => setQuestion(event.target.value)} />
                </label>
                {options.map((option, index) => (
                  <div key={index} className={styles.optionRow}>
                    <label className={styles.field}>
                      선택지 {index + 1}
                      <input required maxLength={80} value={option} onChange={(event) => setOptions((items) => items.map((item, i) => i === index ? event.target.value : item))} />
                    </label>
                    {options.length > 2 && (
                      <button type="button" aria-label={`선택지 ${index + 1} 삭제`} title="선택지 삭제" onClick={() => setOptions((items) => items.filter((_, i) => i !== index))}>×</button>
                    )}
                  </div>
                ))}
                <div className={styles.photoField}>
                  <div className={styles.photoHeader}>
                    <span className={styles.field}>첨부 사진 (선택)</span>
                    <span className={styles.meta}>JPG, PNG, WebP · 1장</span>
                  </div>
                  <input
                    type="file"
                    ref={fileInput}
                    accept={POLL_IMAGE_ACCEPT}
                    hidden
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = '';
                      if (file) void choosePhoto(file);
                    }}
                  />
                  {photo && <DashboardPollImagePreview src={photo.src} alt="첨부 사진 미리보기" />}
                  <div className={styles.actions}>
                    <button type="button" onClick={() => fileInput.current?.click()}>{photo ? '사진 변경' : '사진 선택'}</button>
                    {photo && <button type="button" onClick={() => {
                      photoAttempt.current += 1;
                      setPhoto(null);
                      setPhotoError('');
                      setPreparingPhoto(false);
                    }}>사진 제거</button>}
                  </div>
                  {preparingPhoto && <p className={styles.meta} role="status">사진 처리 중…</p>}
                  {photoError && <p className={styles.error} role="alert">{photoError}</p>}
                </div>
                <div className={styles.actions}>
                  <button type="button" disabled={options.length >= 8} onClick={() => setOptions((items) => [...items, ''])}>선택지 추가</button>
                  <button type="submit" className={styles.primary} disabled={preparingPhoto}>투표 등록</button>
                </div>
              </fieldset>
            </form>
          </section>
        )}
        <section className={styles.section} aria-labelledby="poll-list">
          <div className={styles.listHeader}>
            <h2 id="poll-list">투표 목록</h2>
            <button type="button" disabled={loading || busy} onClick={() => void run(refresh)}>새로고침</button>
          </div>
          {loading ? <p role="status">투표 목록을 불러오는 중…</p> : canManage && !polls.length ? <p>등록된 투표가 없습니다.</p> : null}
          <div className={styles.list}>
            {polls.map((poll) => (
              <article className={styles.poll} key={poll.id}>
                <div className={styles.pollHeading}>
                  <h3>{poll.question}</h3>
                  <span className={poll.closed_at ? styles.closed : styles.open}>{poll.closed_at ? '마감' : '진행 중'}</span>
                </div>
                <p className={styles.meta}>{koreanDate.format(new Date(poll.created_at))} · 응답 {poll.counts.reduce((sum, count) => sum + count, 0)}명</p>
                {poll.image_path && (
                  <>
                    <button type="button" aria-expanded={previewPoll === poll.id} onClick={() => setPreviewPoll((current) => current === poll.id ? null : poll.id)}>
                      {previewPoll === poll.id ? '첨부 사진 닫기' : '첨부 사진 보기'}
                    </button>
                    {previewPoll === poll.id && <DashboardPollImage key={poll.image_path} path={poll.image_path} />}
                  </>
                )}
                <ul className={styles.results}>
                  {poll.options.map((option, index) => <li key={option}><span>{option}</span><strong>{poll.counts[index] ?? 0}표</strong></li>)}
                </ul>
                {!poll.closed_at && (confirmClose === poll.id ? (
                  <div className={styles.actions}>
                    <span>이 투표를 마감할까요?</span>
                    <button type="button" disabled={busy} onClick={() => setConfirmClose(null)}>취소</button>
                    <button type="button" disabled={busy} className={styles.primary} onClick={() => close(poll.id)}>마감 확인</button>
                  </div>
                ) : <button type="button" disabled={busy} onClick={() => setConfirmClose(poll.id)}>투표 마감</button>)}
              </article>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}
