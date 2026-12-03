'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import DashboardPollImage from '@/components/DashboardPollImage';
import DashboardPollDialog, { type DashboardPollBallot } from '@/components/DashboardPollDialog';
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
  revision?: number;
  state?: PollState;
};

type DraftSource = { kind: 'copy'; id: string } | { kind: 'edit'; id: string; revision: number };
type PollState = 'draft' | 'running' | 'paused' | 'closed';

const stateLabels: Record<PollState, string> = { draft: '시작 전', running: '진행 중', paused: '일시중지', closed: '마감' };

function pollError(code: string, fallback: string) {
  if (code === 'PGRST202') return '투표 기능의 Supabase 마이그레이션을 먼저 적용해 주세요.';
  if (code === '42501') return '관리자만 투표를 관리할 수 있습니다.';
  return fallback;
}

async function listPolls(signal?: AbortSignal) {
  for (const name of ['admin_list_dashboard_polls_for_management', 'admin_list_dashboard_polls_for_editing', 'admin_list_dashboard_polls_with_option_images', 'admin_list_dashboard_polls_with_images']) {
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
  const [ballotPreview, setBallotPreview] = useState<DashboardPollBallot | null>(null);
  const [source, setSource] = useState<DraftSource | null>(null);
  const [commonImage, setCommonImage] = useState<string | null>(null);
  const formHeading = useRef<HTMLHeadingElement>(null);
  const editing = source?.kind === 'edit';
  const preparingPhoto = options.some(({ preparing }) => preparing);
  const newOption = () => ({ id: nextOptionId.current++, label: '' });

  useEffect(() => () => {
    for (const url of ballotPreview?.localOptionImages ?? []) if (url) URL.revokeObjectURL(url);
  }, [ballotPreview]);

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

  function resetDraft() {
    setQuestion('');
    setOptions([newOption(), newOption()]);
    setSource(null);
    setCommonImage(null);
  }

  function loadDraft(poll: AdminPoll, kind: DraftSource['kind']) {
    if (busy || preparingPhoto) return;
    const { revision } = poll;
    if (kind === 'edit' && revision === undefined) return;
    if ((question || options.some(({ label, photo, imagePath }) => label || photo || imagePath)) && !window.confirm('작성 중인 내용 대신 이 투표를 불러올까요?')) return;
    setSource(kind === 'edit' && revision !== undefined ? { kind, id: poll.id, revision } : { kind: 'copy', id: poll.id });
    setQuestion(poll.question);
    setOptions(poll.options.map((label, index) => ({ ...newOption(), label, imagePath: poll.option_image_paths?.[index] ?? undefined })));
    setCommonImage(poll.image_path ?? null);
    setError('');
    setNotice('');
    formHeading.current?.focus();
  }

  function previewDraft() {
    setBallotPreview({
      question: question.trim() || '질문 미입력',
      options: options.map(({ label }, index) => label.trim() || `선택지 ${index + 1}`),
      image_path: commonImage,
      option_image_paths: options.map(({ imagePath }) => imagePath ?? null),
      localOptionImages: options.map(({ photo }) => photo ? URL.createObjectURL(photo) : null),
    });
  }

  function save(event: FormEvent<HTMLFormElement>) {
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
      const imagePaths = options.map(({ imagePath }) => imagePath ?? null);
      let saved = false;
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
        const imageArgs = { ...args, p_option_image_paths: imagePaths, p_image_path: commonImage };
        const { data, error } = source?.kind === 'edit'
          ? await supabase.rpc('admin_update_dashboard_poll', { ...imageArgs, p_poll_id: source.id, p_expected_revision: source.revision })
          : await supabase.rpc('admin_save_dashboard_poll_draft', { ...imageArgs, p_source_poll_id: source?.id ?? null });
        if (error) {
          setError(pollError(error.code, editing ? '투표를 수정하지 못했습니다.' : '투표를 등록하지 못했습니다.'));
          return;
        }
        if (editing && data !== 'saved') {
          setError(data === 'has_votes' ? '응답이 들어와 수정할 수 없습니다. 새 투표로 불러와 다시 등록할 수 있습니다.'
            : data === 'closed' ? '마감된 투표는 수정할 수 없습니다.'
              : '다른 관리자가 투표를 변경했습니다. 목록을 새로고침한 뒤 다시 불러와 주세요.');
          await refresh();
          return;
        }
        saved = true;
      } finally {
        if (!saved && uploadedPaths.length) {
          // Storage refuses to remove a file already attached by a successful commit.
          void bucket.remove(uploadedPaths).catch(() => {});
        }
      }
      resetDraft();
      setNotice(editing ? '투표를 수정했습니다.' : '투표를 비공개로 저장했습니다.');
      await refresh();
    });
  }

  function setRunning(poll: AdminPoll, running: boolean) {
    void run(async () => {
      const { data, error } = await supabase.rpc('admin_set_dashboard_poll_running', { p_poll_id: poll.id, p_running: running });
      if (error) {
        setError(pollError(error.code, '투표 상태를 변경하지 못했습니다.'));
        return;
      }
      if (data === 'closed') setError('마감된 투표는 다시 시작할 수 없습니다.');
      else if (data === 'saved') setNotice(running ? (poll.state === 'paused' ? '투표를 재개했습니다.' : '투표를 시작했습니다.') : '투표를 일시중지했습니다.');
      setConfirmClose(null);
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
            <h2 id="new-poll" ref={formHeading} tabIndex={-1}>{editing ? '투표 수정' : '새 투표'}</h2>
            {!editing && polls.length > 0 && (
              <div className={styles.templatePicker}>
                <label className={styles.field}>
                  이전 투표 불러오기
                  <select value="" disabled={busy || preparingPhoto} onChange={(event) => {
                    const poll = polls.find(({ id }) => id === event.target.value);
                    if (poll) loadDraft(poll, 'copy');
                  }}>
                    <option value="">투표 선택</option>
                    {polls.map((poll) => <option key={poll.id} value={poll.id}>{poll.question} · {koreanDate.format(new Date(poll.created_at))}</option>)}
                  </select>
                </label>
              </div>
            )}
            <form className={styles.form} onSubmit={save}>
              <fieldset disabled={busy}>
                <label className={styles.field}>
                  질문
                  <input required maxLength={200} value={question} onChange={(event) => setQuestion(event.target.value)} />
                </label>
                {commonImage && (
                  <div>
                    <DashboardPollImage key={commonImage} path={commonImage} />
                    <button type="button" onClick={() => setCommonImage(null)}>공통 사진 제거</button>
                  </div>
                )}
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
                  <button type="button" disabled={preparingPhoto} onClick={previewDraft}>미리보기</button>
                  {source && <button type="button" onClick={() => { resetDraft(); setError(''); }}>{editing ? '수정 취소' : '새로 작성'}</button>}
                  <button type="submit" className={styles.primary} disabled={preparingPhoto}>{editing ? '수정 저장' : '비공개 저장'}</button>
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
            {polls.map((poll) => {
              const votes = poll.counts.reduce((sum, count) => sum + count, 0);
              const state = poll.state ?? (poll.closed_at ? 'closed' : 'running');
              return (
                <article className={styles.poll} key={poll.id}>
                  <div className={styles.pollHeading}>
                    <h3>{poll.question}</h3>
                    <span className={`${styles.status} ${styles[state]}`}>{stateLabels[state]}</span>
                  </div>
                  <p className={styles.meta}>{koreanDate.format(new Date(poll.created_at))} · 응답 {votes}명</p>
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
                  <div className={styles.actions}>
                    {poll.state && (state === 'draft' || state === 'paused') && (
                      <button type="button" className={styles.primary} disabled={busy} onClick={() => setRunning(poll, true)}>
                        {state === 'draft' ? '투표 시작' : '투표 재개'}
                      </button>
                    )}
                    {poll.state && state === 'running' && (
                      <button type="button" disabled={busy} onClick={() => setRunning(poll, false)}>일시중지</button>
                    )}
                    <button type="button" disabled={busy} onClick={() => setBallotPreview(poll)}>미리보기</button>
                    {poll.revision !== undefined && !poll.closed_at && votes === 0 && (
                      <button type="button" disabled={busy || preparingPhoto} onClick={() => loadDraft(poll, 'edit')}>투표 수정</button>
                    )}
                    {(state === 'running' || state === 'paused') && (confirmClose === poll.id ? (
                      <>
                        <span>이 투표를 마감할까요?</span>
                        <button type="button" disabled={busy} onClick={() => setConfirmClose(null)}>취소</button>
                        <button type="button" disabled={busy} className={styles.primary} onClick={() => close(poll.id)}>마감 확인</button>
                      </>
                    ) : <button type="button" disabled={busy} onClick={() => setConfirmClose(poll.id)}>투표 마감</button>)}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      </div>
      {ballotPreview && <DashboardPollDialog ballot={ballotPreview} onDismiss={() => setBallotPreview(null)} />}
    </main>
  );
}
