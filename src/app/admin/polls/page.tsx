'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import DashboardPollImage from '@/components/DashboardPollImage';
import { POLL_IMAGE_BUCKET } from '@/lib/dashboardPollImage';
import { supabase } from '@/lib/supabase';
import AdminHeader from '../_components/AdminHeader';
import PollOptionEditor, { type DraftOption } from './PollOptionEditor';
import styles from './page.module.css';

type AdminPoll = {
  id: string;
  question: string;
  options: string[];
  counts: number[];
  created_at: string;
  closed_at: string | null;
  image_path?: string | null;
  option_image_paths?: (string | null)[] | null;
};

function pollError(code: string, fallback: string) {
  if (code === 'PGRST202') return '투표 기능의 Supabase 마이그레이션을 먼저 적용해 주세요.';
  if (code === '42501') return '관리자만 투표를 관리할 수 있습니다.';
  return fallback;
}

async function listPolls(signal?: AbortSignal) {
  for (const name of ['admin_list_dashboard_polls_with_option_images', 'admin_list_dashboard_polls_with_images']) {
    const query = supabase.rpc(name);
    const result = await (signal ? query.abortSignal(signal) : query);
    if (result.error?.code !== 'PGRST202' || signal?.aborted) return result;
  }
  const legacy = supabase.rpc('admin_list_dashboard_polls');
  return await (signal ? legacy.abortSignal(signal) : legacy);
}

const koreanDate = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short',
});

export default function AdminPollsPage() {
  const router = useRouter();
  const [polls, setPolls] = useState<AdminPoll[]>([]);
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState<DraftOption[]>([{ id: 1, label: '' }, { id: 2, label: '' }]);
  const nextOptionId = useRef(3);
  const [loading, setLoading] = useState(true);
  const [canManage, setCanManage] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmClose, setConfirmClose] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [previewPoll, setPreviewPoll] = useState<string | null>(null);
  const preparingPhoto = options.some(({ preparing }) => preparing);
  const newOption = () => ({ id: nextOptionId.current++, label: '' });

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
      const labels = options.map(({ label }) => label.trim());
      if (!question.trim() || labels.some((label) => !label) || new Set(labels.map((label) => label.toLowerCase())).size !== labels.length) {
        setError('질문과 모든 선택지를 입력하고, 같은 선택지는 하나만 남겨 주세요.');
        return;
      }
      const bucket = supabase.storage.from(POLL_IMAGE_BUCKET);
      const args = { p_question: question, p_options: labels };
      const uploadedPaths: string[] = [];
      const imagePaths: (string | null)[] = options.map(() => null);
      let created = false;
      try {
        if (options.some(({ photo }) => photo)) {
          const { data: { session } } = await supabase.auth.getSession();
          if (!session) {
            setError('로그인 상태를 확인한 뒤 다시 시도해 주세요.');
            return;
          }
          for (const [index, { photo }] of options.entries()) {
            if (!photo) continue;
            const path = `${session.user.id}/${crypto.randomUUID()}.webp`;
            uploadedPaths.push(path);
            const { error: uploadError } = await bucket.upload(path, photo, { contentType: 'image/webp' });
            if (uploadError) {
              setError(`선택지 ${index + 1} 사진을 업로드하지 못했습니다. 다시 시도해 주세요.`);
              return;
            }
            imagePaths[index] = path;
          }
        }
        const { error } = await supabase.rpc('admin_create_dashboard_poll', uploadedPaths.length ? { ...args, p_option_image_paths: imagePaths } : args);
        if (error) {
          setError(pollError(error.code, '투표를 등록하지 못했습니다.'));
          return;
        }
        created = true;
      } finally {
        if (!created && uploadedPaths.length) {
          // Storage refuses to remove a file already attached by a successful commit.
          void bucket.remove(uploadedPaths).catch(() => {});
        }
      }
      setQuestion('');
      setOptions([newOption(), newOption()]);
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
                  <PollOptionEditor
                    key={option.id}
                    option={option}
                    index={index}
                    update={(patch) => setOptions((items) => items.map((item) => item.id === option.id ? { ...item, ...patch } : item))}
                    remove={options.length > 2 ? () => setOptions((items) => items.filter((item) => item.id !== option.id)) : undefined}
                  />
                ))}
                <div className={styles.actions}>
                  <button type="button" disabled={options.length >= 8} onClick={() => {
                    const option = newOption();
                    setOptions((items) => items.length < 8 ? [...items, option] : items);
                  }}>선택지 추가</button>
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
                {(poll.image_path || poll.option_image_paths?.some(Boolean)) && (
                  <>
                    <button type="button" aria-expanded={previewPoll === poll.id} onClick={() => setPreviewPoll((current) => current === poll.id ? null : poll.id)}>
                      {previewPoll === poll.id ? '첨부 사진 닫기' : '첨부 사진 보기'}
                    </button>
                    {previewPoll === poll.id && poll.image_path && <DashboardPollImage key={poll.image_path} path={poll.image_path} />}
                  </>
                )}
                <ul className={styles.results}>
                  {poll.options.map((option, index) => {
                    const path = poll.option_image_paths?.[index];
                    return (
                      <li key={option}>
                        <div className={styles.resultLine}><span>{option}</span><strong>{poll.counts[index] ?? 0}표</strong></div>
                        {previewPoll === poll.id && path && <DashboardPollImage key={path} path={path} alt={`${option} 사진`} />}
                      </li>
                    );
                  })}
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
