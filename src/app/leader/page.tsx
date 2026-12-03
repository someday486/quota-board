'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import { useIsMobile } from '@/hooks/useIsMobile';
import DashboardPoll from './DashboardPoll';
import {
  applyApplicationStatusPayload,
  applyRegionTotalPayload,
  mergeByIdDesc,
  removeById,
  toLeaderApplyRow,
  todayCountDelta,
  type ApplicationRealtimeRow,
  type RealtimeConnectionState,
  type RealtimePayload,
  type RegionTotalRealtimeRow,
} from '@/lib/realtimeEgress';

type RegionStatusRow = {
  region_id: string;
  region_name: string;
  sort_order: number;
  capacity_total: number;
  applied_count: number;
  capacity_remaining: number;
  is_closed: boolean;
};

type MyApplyRow = {
  id: string;
  created_at: string;
  region_id: string;
  leader_name: string;
  company_name: string;
  meeting_time_slot: MeetingTimeSlot | null;
  is_reserve: boolean;
  is_excluded: boolean;
};

type MeetingTimeSlot = 'am' | 'pm';

type RegionRow = {
  id: string;
  region_name: string;
  sort_order: number;
};

type ProfileRow = {
  user_id: string;
  display_name: string | null;
  role?: string | null;
  is_admin?: boolean | null;
  leader_group?: number | null;
  invalid_call_count?: number | null;
  participation_restricted_until?: string | null;
  participation_restriction_note?: string | null;
};

type AppSettingRow = {
  key: string;
  value_int?: number | null;
  value_json: unknown;
};

type InsertedApplyRow = {
  id: string;
  created_at?: string | null;
};

type ApplyLiveRegionResult = {
  status?: string;
  application_id?: string | null;
  created_at?: string | null;
};

type LeaderDashboardBootstrap = {
  status?: string;
  profile?: ProfileRow | null;
  regions?: RegionRow[] | null;
  region_status?: RegionStatusRow[] | null;
  settings?: AppSettingRow[] | null;
  my_applications?: MyApplyRow[] | null;
  my_today_count?: number | null;
};

type RealtimeSettingRow = {
  key?: string | null;
  value_int?: number | null;
  value_json?: unknown;
};

const REGION_COLOR: Record<string, string> = {
  부산: '#cfe6c3',
  대구: '#f2c7f3',
  대전: '#d8e6f7',
  전북: '#ffef00',
  광주: '#f5cfb3',
  원주: '#1fe3ef',
  제주: '#d9d9d9',
};

const REGION_COVERAGE: Readonly<Partial<Record<string, string>>> = {
  부산: '부산 + 울산 + 경남',
  대구: '대구 + 경북',
  대전: '대전 + 세종 + 충남 + 충북(원주권 5개 시군 제외)',
  전북: '전북',
  광주: '광주 + 전남',
  원주: '강원 + 충북 진천·음성·충주·제천·단양',
  제주: '제주',
};

const LIMIT_SETTING_KEY = 'apply_limit_per_user_per_day';
const EXEMPT_SETTING_KEY = 'apply_limit_exempt_user_ids';
const GROUP_SETTING_KEY = 'active_leader_group'; // 0=전체, 1=1조, 2=2조
const REALTIME_RETRY_MAX_MS = 30_000;
const REALTIME_CATCH_UP_DELAY_MS = 3_000;
const REALTIME_STABLE_RESET_MS = 30_000;
const REALTIME_VISIBILITY_SYNC_STALE_MS = 5 * 60 * 1000;
const REALTIME_HEALTH_CHECK_MS = 60 * 1000;

function parseRpcObject<T>(value: unknown): T | null {
  if (value && typeof value === 'object') return value as T;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function isMissingRpcError(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  return error.code === 'PGRST202' || /could not find the function/i.test(error.message ?? '');
}

function timeSlotLabel(slot?: MeetingTimeSlot | null) {
  if (slot === 'am') return '오전';
  if (slot === 'pm') return '오후';
  return '-';
}

function getLocalDayRangeISO() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { startISO: start.toISOString(), endISO: end.toISOString() };
}

type ToastType = 'success' | 'info';
type ToastState = { type: ToastType; text: string } | null;
type RowNotice = { type: 'success' | 'warning' | 'error'; text: string };
type SupportLogPayload = {
  event_type: 'APPLY' | 'RESERVE_APPLY' | 'DELETE' | 'EXCEPTION_ON' | 'EXCEPTION_OFF';
  applied_at?: string | null;
  application_id?: string | null;
  leader_name?: string | null;
  region_id?: string | null;
  region_name?: string | null;
  company_name?: string | null;
  is_reserve?: boolean | null;
  is_excluded?: boolean | null;
  note?: string | null;
};

export default function LeaderPage() {
  const router = useRouter();
  const isMobile = useIsMobile();

  const [checking, setChecking] = useState(true);
  const [realtimeState, setRealtimeState] = useState<RealtimeConnectionState>('connecting');
  const [leaderName, setLeaderName] = useState('팀장');
  const [myUserId, setMyUserId] = useState<string>('');

  // 메시지 분리: 에러는 빨강 박스, 성공/안내는 토스트
  const [errorMsg, setErrorMsg] = useState('');
  const [toast, setToast] = useState<ToastState>(null);
  const toastTimerRef = useRef<number | null>(null);
  const rowNoticeTimersRef = useRef<Record<string, number>>({});

  const [regionsMap, setRegionsMap] = useState<Map<string, RegionRow>>(new Map());
  const [statusRows, setStatusRows] = useState<RegionStatusRow[]>([]);
  const [companyByRegionId, setCompanyByRegionId] = useState<Record<string, string>>({});
  const [timeSlotByRegionId, setTimeSlotByRegionId] = useState<Record<string, MeetingTimeSlot | ''>>({});
  const [rowNoticeByRegionId, setRowNoticeByRegionId] = useState<Record<string, RowNotice | undefined>>({});
  const [busyRegionId, setBusyRegionId] = useState<string | null>(null);

  const [myApplies, setMyApplies] = useState<MyApplyRow[]>([]);

  // 예비 등록(대기열)
  const [reserveOpen, setReserveOpen] = useState(false);
  const [reserveRegionId, setReserveRegionId] = useState<string>('');
  const [reserveCompany, setReserveCompany] = useState<string>('');
  const [reserveTimeSlot, setReserveTimeSlot] = useState<MeetingTimeSlot | ''>('');
  const [busyReserve, setBusyReserve] = useState<boolean>(false);

  // 공통 1인당 하루 한도(0이면 무제한)
  const [perPersonLimit, setPerPersonLimit] = useState<number>(0);
  // 오늘 내 지원 건수(정확한 count)
  const [myTodayCount, setMyTodayCount] = useState<number>(0);
  // 개별 예외(한도 무시)
  const [exemptUserIds, setExemptUserIds] = useState<string[]>([]);

  // 오늘 지원 가능 조(0=전체,1=1조,2=2조) + 내 소속 조
  const [activeGroup, setActiveGroup] = useState<number>(0);
  const [myGroup, setMyGroup] = useState<number | null>(null);
  const [invalidCallCount, setInvalidCallCount] = useState<number>(0);
  const [restrictedUntil, setRestrictedUntil] = useState<string | null>(null);
  const todayLabel = useMemo(() => {
    try {
      return new Date().toLocaleDateString('ko-KR', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
      });
    } catch {
      return '';
    }
  }, []);

  // 가이드(사용 방법) 접기/펼치기: 기본=펼침, 사용자 선택 저장
  const GUIDE_KEY = "qb_leader_guide_open";
  const [guideOpen, setGuideOpen] = useState<boolean>(true);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(GUIDE_KEY);
      if (saved === "0") setGuideOpen(false);
      if (saved === "1") setGuideOpen(true);
    } catch {}
  }, []);

  const toggleGuide = () => {
    setGuideOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(GUIDE_KEY, next ? "1" : "0");
      } catch {}
      return next;
    });
  };

  const showToast = (type: ToastType, text: string) => {
    setToast({ type, text });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  };

  const clearError = () => setErrorMsg('');

  const showRowNotice = (regionId: string, notice: RowNotice) => {
    setRowNoticeByRegionId((prev) => ({ ...prev, [regionId]: notice }));
    const prevTimer = rowNoticeTimersRef.current[regionId];
    if (prevTimer) window.clearTimeout(prevTimer);
    rowNoticeTimersRef.current[regionId] = window.setTimeout(() => {
      setRowNoticeByRegionId((prev) => {
        const next = { ...prev };
        delete next[regionId];
        return next;
      });
      delete rowNoticeTimersRef.current[regionId];
    }, 7000);
  };

  const getAccessToken = async () => {
    const { data } = await supabase.auth.getSession();
    let token = data.session?.access_token;
    if (!token) {
      const refreshed = await supabase.auth.refreshSession();
      token = refreshed.data.session?.access_token ?? undefined;
    }
    return token ?? null;
  };

  const appendSupportLog = async (payload: SupportLogPayload) => {
    try {
      const token = await getAccessToken();
      if (!token) return;

      await fetch('/api/support-log', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      console.warn('[support-log] append failed:', e);
    }
  };

  const saveApplicationTimeSlot = async (applicationId: string, timeSlot: MeetingTimeSlot) => {
    const token = await getAccessToken();
    if (!token) throw new Error('인증 토큰을 확인할 수 없습니다. 다시 로그인해 주세요.');

    const res = await fetch('/api/applications/time-slot', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ applicationId, timeSlot }),
    });
    const json = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok) {
      throw new Error(json?.error || '시간대 저장에 실패했습니다.');
    }
  };

  const loadRegions = async () => {
    const { data, error } = await supabase
      .from('regions')
      .select('id, region_name, sort_order')
      .eq('is_active', true)
      .order('sort_order', { ascending: true });

    if (error) {
      setErrorMsg(error.message);
      return;
    }
    const map = new Map<string, RegionRow>();
    for (const r of (data as RegionRow[]) ?? []) map.set(r.id, r);
    setRegionsMap(map);
  };

  const loadStatus = async () => {
    const { data, error } = await supabase
      .from('region_status_view')
      .select('region_id, region_name, sort_order, capacity_total, applied_count, capacity_remaining, is_closed')
      .order('sort_order', { ascending: true });

    if (error) {
      setErrorMsg(error.message);
      return;
    }

    const list = (data as RegionStatusRow[]) ?? [];
    setStatusRows(list);

    // 입력칸 초기화
    setCompanyByRegionId((prev) => {
      const next = { ...prev };
      for (const r of list) if (next[r.region_id] === undefined) next[r.region_id] = '';
      return next;
    });
    setTimeSlotByRegionId((prev) => {
      const next = { ...prev };
      for (const r of list) if (next[r.region_id] === undefined) next[r.region_id] = '';
      return next;
    });
  };

  const loadMyApplies = async (uid: string) => {
    const { data, error } = await supabase
      .from('applications_live')
      .select('id, created_at, region_id, leader_name, company_name, meeting_time_slot, is_reserve, is_excluded')
      .eq('user_id', uid)
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) {
      setErrorMsg(error.message);
      return;
    }
    setMyApplies((data as MyApplyRow[]) ?? []);
  };

  const applySettingsRows = (rows: AppSettingRow[]) => {
    const limitRow = rows.find((row) => row.key === LIMIT_SETTING_KEY);
    const exemptRow = rows.find((row) => row.key === EXEMPT_SETTING_KEY);
    const groupRow = rows.find((row) => row.key === GROUP_SETTING_KEY);

    setPerPersonLimit(Number(limitRow?.value_int ?? 0));
    const raw = exemptRow?.value_json;
    const arr = Array.isArray(raw) ? raw : [];
    setExemptUserIds(arr.map(String));
    const v = Number(groupRow?.value_int ?? 0);
    const safe = Number.isFinite(v) ? Math.max(0, Math.min(2, Math.trunc(v))) : 0;
    setActiveGroup(safe);
  };

  const loadSettings = async () => {
    const { data, error } = await supabase
      .from('app_settings')
      .select('key, value_int, value_json')
      .in('key', [LIMIT_SETTING_KEY, EXEMPT_SETTING_KEY, GROUP_SETTING_KEY]);

    if (error) {
      console.warn('[loadSettings] error:', error.message);
      return;
    }

    applySettingsRows((data as AppSettingRow[] | null) ?? []);
  };


  const loadMyTodayCount = async (uid: string) => {
    const { startISO, endISO } = getLocalDayRangeISO();

    const { count, error } = await supabase
      .from('applications_live')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', uid)
      .gte('created_at', startISO)
      .lt('created_at', endISO);

    if (error) {
      setErrorMsg(error.message);
      return;
    }

    setMyTodayCount(Number(count ?? 0));
  };

  const loadMyProfile = async (uid: string) => {
    const { data, error } = await supabase
      .from('profiles')
      .select('display_name, leader_group, invalid_call_count, participation_restricted_until')
      .eq('user_id', uid)
      .maybeSingle();

    if (error) {
      setErrorMsg(error.message);
      return;
    }
    if (!data) return;

    const row = data as Pick<
      ProfileRow,
      'display_name' | 'leader_group' | 'invalid_call_count' | 'participation_restricted_until'
    >;
    setLeaderName(row.display_name ?? '팀장');
    setMyGroup(row.leader_group ?? null);
    setInvalidCallCount(Number(row.invalid_call_count ?? 0));
    setRestrictedUntil(row.participation_restricted_until ?? null);
  };

  const loadDashboardBootstrap = async (): Promise<LeaderDashboardBootstrap | null> => {
    const { data, error } = await supabase.rpc('get_leader_dashboard_bootstrap');
    if (error) {
      if (!isMissingRpcError(error)) console.warn('[leader bootstrap] error:', error.message);
      return null;
    }

    const result = parseRpcObject<LeaderDashboardBootstrap>(data);
    if (!result || result.status !== 'SUCCESS' || !result.profile) return null;

    const regions = result.regions ?? [];
    const regionMap = new Map<string, RegionRow>();
    for (const region of regions) regionMap.set(region.id, region);
    setRegionsMap(regionMap);

    const statuses = result.region_status ?? [];
    setStatusRows(statuses);
    setCompanyByRegionId((prev) => {
      const next = { ...prev };
      for (const row of statuses) if (next[row.region_id] === undefined) next[row.region_id] = '';
      return next;
    });
    setTimeSlotByRegionId((prev) => {
      const next = { ...prev };
      for (const row of statuses) if (next[row.region_id] === undefined) next[row.region_id] = '';
      return next;
    });

    applySettingsRows(result.settings ?? []);
    setMyApplies(result.my_applications ?? []);
    setMyTodayCount(Number(result.my_today_count ?? 0));

    const profile = result.profile;
    setLeaderName(profile.display_name ?? '팀장');
    setMyGroup(profile.leader_group ?? null);
    setInvalidCallCount(Number(profile.invalid_call_count ?? 0));
    setRestrictedUntil(profile.participation_restricted_until ?? null);

    return result;
  };

  const patchMyApplicationPayload = (payload: RealtimePayload<ApplicationRealtimeRow>, uid: string) => {
    const eventType = String(payload.eventType ?? '').toUpperCase();
    const newRow = payload.new ?? null;
    const oldRow = payload.old ?? null;
    const oldBelongs = oldRow?.user_id === uid;
    const newBelongs = newRow?.user_id === uid;

    setMyTodayCount((prev) => Math.max(0, prev + todayCountDelta(payload, uid)));

    if (eventType === 'DELETE') {
      if (oldBelongs) setMyApplies((prev) => removeById(prev, String(oldRow?.id ?? '')));
      return;
    }

    if (newBelongs) {
      const justExcluded =
        eventType === 'UPDATE' &&
        !Boolean(oldRow?.is_excluded) &&
        Boolean(newRow?.is_excluded);
      const mapped = toLeaderApplyRow<MyApplyRow>(newRow);
      if (mapped) setMyApplies((prev) => mergeByIdDesc(prev, mapped, 100));
      if (justExcluded) {
        const companyName = String(newRow?.company_name ?? '').trim();
        showToast('info', `${companyName || '내 지원 건'}이 관리자 검수에서 제외 처리되었습니다.`);
      }
      return;
    }

    if (oldBelongs) {
      setMyApplies((prev) => removeById(prev, String(oldRow?.id ?? '')));
    }
  };

  const normalMyApplies = useMemo(() => myApplies.filter((a) => !a.is_reserve && !a.is_excluded), [myApplies]);
  const excludedMyApplies = useMemo(() => myApplies.filter((a) => !a.is_reserve && a.is_excluded), [myApplies]);
  const reserveMyApplies = useMemo(() => myApplies.filter((a) => a.is_reserve), [myApplies]);
  const totalMyApplies = useMemo(() => myApplies.length, [myApplies]);
  const totalAppliedCount = useMemo(
    () => statusRows.reduce((sum, row) => sum + Number(row.applied_count ?? 0), 0),
    [statusRows],
  );

  const isExempt = useMemo(() => {
    if (!myUserId) return false;
    return exemptUserIds.includes(myUserId);
  }, [myUserId, exemptUserIds]);

  const remainingTodayLabel = useMemo(() => {
    if (isExempt) return '무제한(예외)';
    if (perPersonLimit <= 0) return '무제한';
    const rem = Math.max(perPersonLimit - myTodayCount, 0);
    return `${rem}명`;
  }, [perPersonLimit, myTodayCount, isExempt]);

  const limitBlocked = useMemo(() => {
    if (isExempt) return false;
    return perPersonLimit > 0 && myTodayCount >= perPersonLimit;
  }, [perPersonLimit, myTodayCount, isExempt]);

  const activeGroupLabel = useMemo(() => {
    if (activeGroup === 1) return '1조';
    if (activeGroup === 2) return '2조';
    return '전체';
  }, [activeGroup]);

  const myGroupLabel = useMemo(() => {
    if (myGroup === 1) return '1조';
    if (myGroup === 2) return '2조';
    return '미지정';
  }, [myGroup]);

  const groupBlocked = useMemo(() => {
    if (activeGroup === 0) return false;
    if (!myGroup) return true;
    return myGroup !== activeGroup;
  }, [activeGroup, myGroup]);

  // 상태 요약 카드 톤(정상/제한) — 외곽은 아주 연한 경고, 내부 카드는 흰 배경 + 경고 테두리로 조화
  const restrictionBlocked = useMemo(() => {
    if (!restrictedUntil) return false;
    const end = new Date(restrictedUntil).getTime();
    if (Number.isNaN(end)) return false;
    return end > Date.now();
  }, [restrictedUntil]);

  const restrictionMessage = useMemo(() => {
    if (!restrictionBlocked || !restrictedUntil) return '';
    const label = new Date(restrictedUntil).toLocaleString('ko-KR');
    return `참여 제한 중입니다. 제한 종료: ${label}`;
  }, [restrictionBlocked, restrictedUntil]);

  const isAlert = groupBlocked || limitBlocked || restrictionBlocked;
  const wrapBg = isAlert ? '#fff7f7' : '#ffffff';
  const wrapBorder = isAlert ? '#fecaca' : '#e5e7eb';
  const innerBg = isAlert ? '#ffffff' : '#f8fafc';
  const innerBorder = isAlert ? '#fecaca' : '#eef2f7';

  const renderMyApplySection = (
    title: string,
    rows: MyApplyRow[],
    tone: 'normal' | 'excluded' | 'reserve',
    emptyText: string,
  ) => {
    const theme =
      tone === 'excluded'
        ? { border: '#fecaca', background: '#fff1f2', color: '#b91c1c', badgeBg: '#fef2f2' }
        : tone === 'reserve'
          ? { border: '#fdba74', background: '#fff7ed', color: '#9a3412', badgeBg: '#fffbeb' }
          : { border: '#bbf7d0', background: '#f0fdf4', color: '#166534', badgeBg: '#ecfdf5' };

    return (
      <section style={{ border: `1px solid ${theme.border}`, borderRadius: 12, overflow: 'hidden', background: '#ffffff' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            padding: isMobile ? '12px' : '14px 16px',
            background: theme.background,
            borderBottom: `1px solid ${theme.border}`,
          }}
        >
          <div style={{ fontSize: isMobile ? 20 : 22, fontWeight: 950, color: theme.color }}>{title}</div>
          <div
            style={{
              minWidth: 58,
              height: 30,
              padding: '0 12px',
              borderRadius: 999,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              border: `1px solid ${theme.border}`,
              background: theme.badgeBg,
              color: theme.color,
              fontSize: 14,
              fontWeight: 950,
              whiteSpace: 'nowrap',
            }}
          >
            {rows.length}건
          </div>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', minWidth: 600, borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ background: '#f8fafc' }}>
                <th style={thSmall}>시간</th>
                <th style={thSmall}>지역</th>
                <th style={thSmall}>시간대</th>
                <th style={thSmall}>기업명</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => {
                const rn = regionsMap.get(a.region_id)?.region_name ?? a.region_id;
                return (
                  <tr key={a.id} style={{ borderTop: '1px solid #eef2f7', background: a.is_excluded ? '#fff1f2' : '#ffffff' }}>
                    <td style={tdSmall}>{new Date(a.created_at).toLocaleString()}</td>
                    <td style={tdSmall}>{rn}</td>
                    <td style={tdSmall}>{timeSlotLabel(a.meeting_time_slot)}</td>
                    <td style={tdSmall}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {a.is_reserve ? (
                          <span
                            style={{
                              display: 'inline-block',
                              padding: '2px 8px',
                              borderRadius: 999,
                              fontSize: 12,
                              fontWeight: 900,
                              background: '#fff7ed',
                              border: '1px solid #fdba74',
                              color: '#9a3412',
                            }}
                          >
                            예비
                          </span>
                        ) : null}
                        {a.is_excluded ? (
                          <span
                            title="관리자 검수에서 제외 처리된 건입니다."
                            style={{
                              display: 'inline-block',
                              padding: '2px 8px',
                              borderRadius: 999,
                              fontSize: 12,
                              fontWeight: 900,
                              background: '#fef2f2',
                              border: '1px solid #fecaca',
                              color: '#b91c1c',
                            }}
                          >
                            제외됨
                          </span>
                        ) : null}
                        <span style={{ fontWeight: 900, color: a.is_excluded ? '#991b1b' : '#0f172a' }}>{a.company_name}</span>
                      </span>
                    </td>
                  </tr>
                );
              })}

              {rows.length === 0 && (
                <tr>
                  <td colSpan={4} style={{ padding: 12, color: '#64748b', fontWeight: 800 }}>
                    {emptyText}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    );
  };

  const apply = async (regionId: string) => {
    clearError();
    if (busyRegionId) return;

    const c = (companyByRegionId[regionId] ?? '').trim();
    const timeSlot = timeSlotByRegionId[regionId] ?? '';
    const failWithCompany = (message: string) => {
      const label = c ? `${c} 지원 실패` : '지원 실패';
      showRowNotice(regionId, { type: 'error', text: `${label}: ${message}` });
      setErrorMsg(message);
    };

    if (restrictionBlocked) {
      failWithCompany(restrictionMessage || '참여 제한 중입니다.');
      return;
    }

    const blocked = !isExempt && perPersonLimit > 0 && myTodayCount >= perPersonLimit;
    if (blocked) {
      failWithCompany('오늘 지원 가능 횟수가 0명입니다. (공통 1인당 하루 한도 도달)');
      return;
    }

    if (groupBlocked) {
      failWithCompany(`오늘은 ${activeGroupLabel}만 지원 가능합니다. (내 소속: ${myGroupLabel})`);
      return;
    }

    if (!c) {
      failWithCompany('기업명을 입력하세요.');
      return;
    }

    if (timeSlot !== 'am' && timeSlot !== 'pm') {
      failWithCompany('방문 시간대를 오전/오후 중에서 선택해 주세요.');
      return;
    }

    if (realtimeState !== 'connected') {
      failWithCompany('실시간 연결을 확인하고 있습니다. 연결 복구 후 다시 지원해주세요.');
      return;
    }

    setBusyRegionId(regionId);

    let usedLegacyRpc = false;
    let { data, error } = await supabase.rpc('apply_live_region_v2', {
      p_region_id: regionId,
      p_company_name: c,
      p_meeting_time_slot: timeSlot,
    });

    // Keep deployments safe while the database migration and web release roll out.
    if (error && isMissingRpcError(error)) {
      usedLegacyRpc = true;
      const legacyResponse = await supabase.rpc('apply_live_region', {
        p_region_id: regionId,
        p_company_name: c,
      });
      data = legacyResponse.data;
      error = legacyResponse.error;
    }

    if (error) {
      failWithCompany(error.message);
      setBusyRegionId(null);
      return;
    }

    const rpcResult = parseRpcObject<ApplyLiveRegionResult>(data);
    const result = rpcResult?.status ?? String(data);

    if (result === 'SUCCESS') {
      showToast('success', `${c} 지원 성공`);
      showRowNotice(regionId, { type: 'success', text: `${c} 지원 성공` });
      setCompanyByRegionId((prev) => ({ ...prev, [regionId]: '' }));

      let newApplicationId = rpcResult?.application_id ?? null;
      let newAppliedAt = rpcResult?.created_at ?? null;
      if (usedLegacyRpc && myUserId) {
        const { data: latest } = await supabase
          .from('applications_live')
          .select('id, created_at')
          .eq('user_id', myUserId)
          .eq('region_id', regionId)
          .eq('company_name', c)
          .eq('is_reserve', false)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        newApplicationId = (latest as InsertedApplyRow | null)?.id ?? null;
        newAppliedAt = (latest as InsertedApplyRow | null)?.created_at ?? null;
      }

      if (usedLegacyRpc && newApplicationId) {
        try {
          await saveApplicationTimeSlot(newApplicationId, timeSlot);
        } catch (e: unknown) {
          const message = e instanceof Error ? e.message : '시간대 저장에 실패했습니다.';
          showRowNotice(regionId, { type: 'warning', text: `${c} 지원은 완료됐지만 시간대 저장 실패: ${message}` });
          setErrorMsg(`지원은 완료됐지만 시간대 저장 실패: ${message}`);
        }
      }

      await appendSupportLog({
        event_type: 'APPLY',
        applied_at: newAppliedAt,
        application_id: newApplicationId,
        leader_name: leaderName,
        region_id: regionId,
        region_name: regionsMap.get(regionId)?.region_name ?? regionId,
        company_name: c,
        is_reserve: false,
        is_excluded: false,
        note: `team_apply:${timeSlot}`,
      });

      setTimeSlotByRegionId((prev) => ({ ...prev, [regionId]: '' }));
    } else if (result === 'CLOSED') {
      const closedMessage = `${c} 지원 실패: 방금 마감되었습니다. 현재 현황을 다시 불러왔습니다.`;
      showRowNotice(regionId, { type: 'warning', text: closedMessage });
      setErrorMsg(closedMessage);
      await loadStatus();
    } else if (result === 'NO_NAME') {
      failWithCompany('프로필 이름이 없습니다. (profiles.display_name 확인)');
    } else if (result === 'NOT_LOGGED_IN') {
      router.replace('/login');
      return;
    } else {
      failWithCompany(`처리 결과: ${result}`);
    }

    setBusyRegionId(null);
  };

  const closedRegions = useMemo(() => {
    return (statusRows ?? []).filter((r) => (r.capacity_total ?? 0) > 0 && Boolean(r.is_closed));
  }, [statusRows]);

  const openReserveModal = () => {
    clearError();
    const first = closedRegions[0]?.region_id ?? '';
    setReserveRegionId(first);
    setReserveCompany('');
    setReserveTimeSlot('');
    setReserveOpen(true);
  };

  const submitReserve = async () => {
    clearError();
    if (busyReserve) return;

    if (restrictionBlocked) {
      setErrorMsg(restrictionMessage || '참여 제한 중입니다.');
      return;
    }

    if (limitBlocked) {
      setErrorMsg('오늘 지원 가능 횟수가 0명입니다. (공통 1인당 하루 한도 도달)');
      return;
    }
    if (groupBlocked) {
      setErrorMsg(`오늘은 ${activeGroupLabel}만 지원 가능합니다. (내 소속: ${myGroupLabel})`);
      return;
    }

    const rid = reserveRegionId;
    if (!rid) {
      setErrorMsg('마감된 지역을 선택하세요.');
      return;
    }
    const r = closedRegions.find((x) => x.region_id === rid);
    if (!r) {
      setErrorMsg('마감된 지역만 예비 등록이 가능합니다.');
      return;
    }

    const c = (reserveCompany ?? '').trim();
    if (!c) {
      setErrorMsg('기업명을 입력하세요.');
      return;
    }

    if (reserveTimeSlot !== 'am' && reserveTimeSlot !== 'pm') {
      setErrorMsg('방문 시간대를 오전/오후 중에서 선택해 주세요.');
      return;
    }

    if (!myUserId) {
      router.replace('/login');
      return;
    }

    if (realtimeState !== 'connected') {
      setErrorMsg('실시간 연결을 확인하고 있습니다. 연결 복구 후 다시 지원해주세요.');
      return;
    }

    setBusyReserve(true);
    try {
      const { data: inserted, error } = await supabase
        .from('applications_live')
        .insert({
          user_id: myUserId,
          leader_name: leaderName,
          region_id: rid,
          company_name: c,
          meeting_time_slot: reserveTimeSlot,
          is_reserve: true,
          is_excluded: false,
        })
        .select('id, created_at')
        .maybeSingle();

      if (error) {
        setErrorMsg(error.message);
        return;
      }

      await appendSupportLog({
        event_type: 'RESERVE_APPLY',
        applied_at: (inserted as InsertedApplyRow | null)?.created_at ?? null,
        application_id: (inserted as InsertedApplyRow | null)?.id ?? null,
        leader_name: leaderName,
        region_id: rid,
        region_name: regionsMap.get(rid)?.region_name ?? rid,
        company_name: c,
        is_reserve: true,
        is_excluded: false,
        note: `team_reserve_apply:${reserveTimeSlot}`,
      });

      showToast('success', '예비 등록 완료');
      setReserveOpen(false);
      setReserveCompany('');
      setReserveTimeSlot('');
      await Promise.all([loadMyApplies(myUserId), loadMyTodayCount(myUserId)]);
    } finally {
      setBusyReserve(false);
    }
  };

  // 로그인 + role 체크 + 초기 로드 + realtime
  useEffect(() => {
    let alive = true;
    let ch: ReturnType<typeof supabase.channel> | null = null;

    // Realtime 끊김(절전/네트워크 전환 등) 대비: 재구독 타이머 + 현재 uid 보관
    let retryTimer: number | null = null;
    let catchUpTimer: number | null = null;
    let stableTimer: number | null = null;
    let healthTimer: number | null = null;
    let uidRef: string | null = null;
    let onVis: (() => void) | null = null;
    let channelGeneration = 0;
    let reconnectAttempt = 0;
    let realtimeConnected = false;
    let hasConnectedOnce = false;
    let lastSyncAt = 0;
    let syncInFlight: Promise<void> | null = null;

    const boot = async () => {
      const { data: userRes, error: userErr } = await supabase.auth.getUser();
      if (!alive) return;

      if (userErr || !userRes?.user) {
        router.replace('/login');
        return;
      }

      const uid = userRes.user.id;
      setMyUserId(uid);
      uidRef = uid;

      const bundledDashboard = await loadDashboardBootstrap();
      let p = bundledDashboard?.profile ?? null;

      if (!p) {
        const { data: prof, error: profErr } = await supabase
          .from('profiles')
          .select('user_id, display_name, role, is_admin, leader_group, invalid_call_count, participation_restricted_until')
          .eq('user_id', uid)
          .maybeSingle();

        if (!alive) return;

        if (profErr || !prof) {
          router.replace('/login');
          return;
        }

        p = prof as ProfileRow;
      }

      if (!alive) return;

      const admin = p.role === 'admin' || Boolean(p.is_admin);
      if (admin) {
        router.replace('/admin');
        return;
      }

      if (p.role && p.role !== 'leader') {
        router.replace('/login');
        return;
      }

      setLeaderName(p.display_name ?? '팀장');
      setMyGroup(p.leader_group ?? null);
      setInvalidCallCount(Number(p.invalid_call_count ?? 0));
      setRestrictedUntil(p.participation_restricted_until ?? null);

      if (!bundledDashboard) {
        await loadRegions();
        await Promise.all([loadSettings(), loadStatus(), loadMyApplies(uid), loadMyTodayCount(uid)]);
      }
      lastSyncAt = Date.now();

      if (!alive) return;

      const catchUpAfterReconnect = () => {
        if (!alive || !uidRef) return Promise.resolve();
        if (syncInFlight) return syncInFlight;

        const currentUid = uidRef;
        syncInFlight = (async () => {
          const bundled = await loadDashboardBootstrap();
          if (!bundled) {
            await Promise.allSettled([
              loadRegions(),
              loadSettings(),
              loadStatus(),
              loadMyApplies(currentUid),
              loadMyTodayCount(currentUid),
              loadMyProfile(currentUid),
            ]);
          }
          lastSyncAt = Date.now();
        })().finally(() => {
          syncInFlight = null;
        });

        return syncInFlight;
      };

      const scheduleReconnect = (status: 'CLOSED' | 'TIMED_OUT' | 'CHANNEL_ERROR') => {
        if (!alive || retryTimer !== null) return;

        realtimeConnected = false;
        if (catchUpTimer !== null) {
          window.clearTimeout(catchUpTimer);
          catchUpTimer = null;
        }
        if (stableTimer !== null) {
          window.clearTimeout(stableTimer);
          stableTimer = null;
        }
        setRealtimeState(status === 'CLOSED' ? 'disconnected' : 'reconnecting');
        const baseDelayMs = Math.min(
          REALTIME_RETRY_MAX_MS,
          1000 * 2 ** Math.min(reconnectAttempt, 5),
        );
        const delayMs = baseDelayMs + Math.floor(Math.random() * 500);
        reconnectAttempt += 1;
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          resubscribe();
        }, delayMs);
      };

      function resubscribe() {
        if (!alive || !uidRef) return;

        if (retryTimer !== null) {
          window.clearTimeout(retryTimer);
          retryTimer = null;
        }

        const previousChannel = ch;
        const generation = ++channelGeneration;
        ch = null;
        if (previousChannel) void supabase.removeChannel(previousChannel);
        setRealtimeState(hasConnectedOnce ? 'reconnecting' : 'connecting');

        const channel = supabase
          // 재구독 시 채널명 충돌 방지
          .channel(`leader-live-${Date.now()}`)

          .on('postgres_changes', { event: '*', schema: 'public', table: 'region_totals' }, (payload) => {
            setStatusRows((prev) =>
              applyRegionTotalPayload(prev, payload as RealtimePayload<RegionTotalRealtimeRow>),
            );
          })

          // Everyone needs closed/open status to update when any live application changes.
          .on('postgres_changes', { event: '*', schema: 'public', table: 'applications_live' }, (payload) => {
            const typedPayload = payload as RealtimePayload<ApplicationRealtimeRow>;
            setStatusRows((prev) => applyApplicationStatusPayload(prev, typedPayload));
            if (uidRef) patchMyApplicationPayload(typedPayload, uidRef);
          })

          .on('postgres_changes', { event: '*', schema: 'public', table: 'regions' }, () => {
            loadRegions();
            loadStatus();
          })

          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'profiles', filter: `user_id=eq.${uidRef}` },
            () => {
              loadMyProfile(uidRef!);
            },
          )

          .on('postgres_changes', { event: '*', schema: 'public', table: 'app_settings' }, (payload) => {
            const row = (payload?.new ?? payload?.old ?? null) as RealtimeSettingRow | null;
            const isDelete = String(payload?.eventType ?? '').toUpperCase() === 'DELETE';

            if (row?.key === LIMIT_SETTING_KEY) {
              setPerPersonLimit(isDelete ? 0 : Number(row.value_int ?? 0));
            }
            if (row?.key === EXEMPT_SETTING_KEY) {
              const raw = isDelete ? [] : row.value_json;
              setExemptUserIds(Array.isArray(raw) ? raw.map(String) : []);
            }
            if (row?.key === GROUP_SETTING_KEY) {
              const value = isDelete ? 0 : Number(row.value_int ?? 0);
              const safe = Number.isFinite(value) ? Math.max(0, Math.min(2, Math.trunc(value))) : 0;
              setActiveGroup(safe);
            }
          })

          .subscribe((status) => {
            if (!alive || generation !== channelGeneration || ch !== channel) return;

            if (status === 'SUBSCRIBED') {
              const shouldCatchUp = hasConnectedOnce || reconnectAttempt > 0;
              realtimeConnected = true;
              setRealtimeState('connected');
              hasConnectedOnce = true;
              if (shouldCatchUp) {
                catchUpTimer = window.setTimeout(() => {
                  catchUpTimer = null;
                  if (alive && realtimeConnected && generation === channelGeneration && ch === channel) {
                    void catchUpAfterReconnect();
                  }
                }, REALTIME_CATCH_UP_DELAY_MS);
              }
              stableTimer = window.setTimeout(() => {
                stableTimer = null;
                if (alive && realtimeConnected && generation === channelGeneration && ch === channel) {
                  reconnectAttempt = 0;
                }
              }, REALTIME_STABLE_RESET_MS);
              return;
            }

            if (status === 'CLOSED' || status === 'TIMED_OUT' || status === 'CHANNEL_ERROR') {
              scheduleReconnect(status);
            }
          });

        ch = channel;
      }

      // 최초 1회 구독
      resubscribe();

      // 오래 숨겨졌던 탭만 한 번 보정하고, 연결이 끊겼다면 즉시 재구독을 시도한다.
      onVis = () => {
        if (!alive) return;
        if (document.visibilityState === 'visible') {
          if (!realtimeConnected) {
            resubscribe();
          } else if (Date.now() - lastSyncAt >= REALTIME_VISIBILITY_SYNC_STALE_MS) {
            void catchUpAfterReconnect();
          }
        }
      };
      if (onVis) document.addEventListener('visibilitychange', onVis);

      // 데이터 폴링 없이 연결 상태만 복구한다. 데이터 보정은 재연결 성공 후 한 번 실행한다.
      healthTimer = window.setInterval(() => {
        if (!alive) return;
        if (document.visibilityState !== 'visible') return;
        if (!realtimeConnected && retryTimer === null) resubscribe();
      }, REALTIME_HEALTH_CHECK_MS);

      setChecking(false);

    };

    boot();

    return () => {
      alive = false;
      channelGeneration += 1;
      if (ch) void supabase.removeChannel(ch);
      ch = null;
      if (retryTimer) window.clearTimeout(retryTimer);
      if (catchUpTimer) window.clearTimeout(catchUpTimer);
      if (stableTimer) window.clearTimeout(stableTimer);
      if (healthTimer) window.clearInterval(healthTimer);
      if (onVis) document.removeEventListener('visibilitychange', onVis);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      Object.values(rowNoticeTimersRef.current).forEach((timer) => window.clearTimeout(timer));
      rowNoticeTimersRef.current = {};
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (checking) {
    return (
      <main lang="ko-KR" style={{ minHeight: '100vh', background: '#f3f4f6', padding: isMobile ? 12 : 24 }}>
        <div style={{ maxWidth: 1100, margin: '0 auto' }}>
          <div style={{ ...headerCard, ...(isMobile ? { padding: '16px 14px' } : {}) }}>
            <div>
              <div style={{ fontSize: 18, fontWeight: 900 }}>팀장 대시보드</div>
              <div style={{ marginTop: 4, fontSize: 12, color: '#64748b', fontWeight: 700 }}>
                로그인/데이터 확인 중...
              </div>
            </div>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main lang="ko-KR" style={{ minHeight: '100vh', background: '#f3f4f6', padding: isMobile ? 12 : 24 }}>
      {myUserId && <DashboardPoll key={myUserId} />}
      <div style={{ maxWidth: 1100, margin: '0 auto' }}>
        {/* 헤더 */}
        <div style={{ ...headerCard, ...(isMobile ? { padding: '16px 14px', alignItems: 'stretch' } : {}) }}>
          <div>
            <div
              style={{
                display: 'flex',
                flexDirection: isMobile ? 'column' : 'row',
                alignItems: isMobile ? 'flex-start' : 'center',
                gap: 8,
              }}
            >
              <div style={{ fontSize: 18, fontWeight: 900 }}>팀장 대시보드</div>
              {todayLabel ? <div style={todayBadge}>오늘 {todayLabel}</div> : null}
            </div>
            <div style={{ marginTop: 4, fontSize: 12, color: '#64748b', fontWeight: 700 }}>
              현재 사용자: <b style={{ color: '#0f172a' }}>{leaderName}</b>
            </div>
          </div>

          {/* 하단 로그아웃(보조) */}
          <div
            style={{
              marginTop: 18,
              display: 'flex',
              justifyContent: isMobile ? 'stretch' : 'flex-end',
              gap: 10, // ← 여기만 추가
              flexDirection: isMobile ? 'column' : 'row',
              width: isMobile ? '100%' : 'auto',
            }}
          >
            <button onClick={() => router.push('/wiki')} style={{ ...btnOutline, ...(isMobile ? { width: '100%' } : {}) }}>
              업무 위키
            </button>
            <button onClick={() => router.push('/hr/calendar')} style={{ ...btnOutline, ...(isMobile ? { width: '100%' } : {}) }}>
              휴가신청
            </button>
            <button
              onClick={async () => {
                await supabase.auth.signOut();
                router.replace('/login');
              }}
              style={{ ...btnOutline, ...(isMobile ? { width: '100%' } : {}) }}
            >
              로그아웃
            </button>
          </div>
        </div>

        {/* 토스트 */}
        {toast && (
          <div
            style={{
              ...toastBox,
              borderColor: toast.type === 'success' ? '#bbf7d0' : '#bae6fd',
              background: toast.type === 'success' ? '#f0fdf4' : '#f0f9ff',
              color: toast.type === 'success' ? '#166534' : '#0c4a6e',
            }}
          >
            <div style={{ fontWeight: 900 }}>{toast.type === 'success' ? '완료' : '안내'}</div>
            <div style={{ fontWeight: 800 }}>{toast.text}</div>
            <button onClick={() => setToast(null)} style={toastCloseBtn} aria-label="닫기">
              ×
            </button>
          </div>
        )}

        {/* 에러 박스 */}
        {errorMsg && (
          <div style={errorBox}>
            <div style={{ fontWeight: 900 }}>오류</div>
            <div style={{ fontWeight: 700 }}>{errorMsg}</div>
            <button onClick={() => setErrorMsg('')} style={toastCloseBtn} aria-label="닫기">
              ×
            </button>
          </div>
        )}

        {/* 사용 방법(가이드) 카드: 기본=펼침, 접기 가능 */}
        <div style={{ ...card, marginTop: 16, ...(isMobile ? { padding: 12 } : {}) }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: 13, color: '#64748b', fontWeight: 950 }}>사용 방법</div>
                <div style={{ marginTop: 6, fontSize: isMobile ? 16 : 18, fontWeight: 950, letterSpacing: -0.2 }}>
                  지역 선택 → 기업명 입력 → Enter(또는 지원 버튼)
                </div>
                <div style={{ marginTop: 4, fontSize: isMobile ? 13 : 14, color: '#475569', fontWeight: 850, lineHeight: 1.6 }}>
                  오늘 지원 가능한 조 / 하루 지원 가능 횟수에 따라 지원이 제한될 수 있습니다.
                </div>
            </div>

            <button
              type="button"
              onClick={toggleGuide}
              aria-expanded={guideOpen}
              style={{ ...guideToggleBtn, ...(isMobile ? { width: '100%' } : {}) }}
            >
              {guideOpen ? '접기 ▲' : '펼치기 ▼'}
            </button>
          </div>

          {guideOpen && (
            <div style={{ marginTop: 12, fontSize: isMobile ? 14 : 15, color: '#0f172a', fontWeight: 850, lineHeight: 1.7 }}>
              <div style={{ marginBottom: 8 }}>
                <b>1)</b> 아래 표에서 <b>지역</b>을 확인하고, <b>기업명</b>을 입력합니다.
              </div>
              <div style={{ marginBottom: 8 }}>
                <b>2)</b> 키보드 <b>Enter</b>를 누르거나 오른쪽 <b>지원</b> 버튼을 누릅니다.
              </div>
              <div style={{ marginBottom: 10 }}>
                <b>3)</b> 지원이 완료되면 아래 <b>내 지원 목록</b>에 바로 표시됩니다.
              </div>

            </div>
          )}
        </div>

        {/* 오늘 상태 요약 카드 (조 + 하루 한도 통합) */}
        <div
          style={{
            ...card,
            marginTop: 16,
            borderColor: wrapBorder,
            background: wrapBg,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: 13, color: '#64748b', fontWeight: 950 }}>오늘 상태 요약</div>
              <div style={{ marginTop: 6, fontSize: 20, fontWeight: 950, letterSpacing: -0.2 }}>
                {groupBlocked || limitBlocked || restrictionBlocked ? '현재 지원이 제한되어 있습니다.' : '현재 지원 가능합니다.'}
              </div>
            </div>

            {groupBlocked || limitBlocked || restrictionBlocked ? <div style={badgeDanger}>지원 제한</div> : <div style={badgeInfo}>정상</div>}
          </div>

            <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fit, minmax(280px, 1fr))', gap: 12 }}>
            {/* 오늘 지원 가능 조 (1줄 압축) */}
            <div style={{ ...subCard, background: innerBg, borderColor: innerBorder }}>
              <div style={{ fontSize: 13, color: '#64748b', fontWeight: 950 }}>오늘 지원 가능 조</div>
              <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <div style={{ fontSize: isMobile ? 16 : 18, fontWeight: 950, letterSpacing: -0.2 }}>
                  오늘 지원 가능 조: <b>{activeGroupLabel}</b>
                    <span style={{ marginLeft: 6, fontSize: isMobile ? 14 : 15, color: '#475569', fontWeight: 850 }}>
                    (내 소속: <b style={{ color: '#0f172a' }}>{myGroupLabel}</b>)
                  </span>
                </div>
                {groupBlocked ? <span style={pillDangerInline}>지원 불가</span> : <span style={pillInfoInline}>지원 가능</span>}
              </div>
            </div>

            {/* 하루 지원 가능 횟수 (1줄 압축) */}
            <div style={{ ...subCard, background: innerBg, borderColor: innerBorder }}>
              <div style={{ fontSize: 13, color: '#64748b', fontWeight: 950 }}>하루 지원 가능 횟수</div>
              <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <div style={{ fontSize: isMobile ? 16 : 18, fontWeight: 950, letterSpacing: -0.2 }}>
                  오늘 지원 가능: <b>{remainingTodayLabel}</b>
                    <span style={{ marginLeft: 6, fontSize: isMobile ? 14 : 15, color: '#475569', fontWeight: 850 }}>
                    (
                    {isExempt ? (
                      <>
                        예외 · 오늘 사용 <b>{myTodayCount}</b>
                      </>
                    ) : perPersonLimit > 0 ? (
                      <>
                        오늘 사용 <b>{myTodayCount}</b> / 한도 <b>{perPersonLimit}</b>
                      </>
                    ) : (
                      <>무제한</>
                    )}
                    )
                  </span>
                </div>
                {limitBlocked ? (
                  <span style={pillDangerInline}>한도 도달</span>
                ) : isExempt ? (
                  <span style={pillWarnInline}>예외</span>
                ) : (
                  <span style={pillInfoInline}>{perPersonLimit > 0 ? '정상' : '무제한'}</span>
                )}
              </div>
            </div>

            <div style={{ ...subCard, background: innerBg, borderColor: innerBorder }}>
              <div style={{ fontSize: 13, color: '#64748b', fontWeight: 950 }}>패널티 상태</div>
              <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ fontSize: isMobile ? 16 : 18, fontWeight: 950, letterSpacing: -0.2 }}>
                  무효콜 누적 <b>{invalidCallCount}</b>회
                </div>
                {restrictionBlocked ? (
                  <span style={pillDangerInline}>참여 제한 중</span>
                ) : (
                  <span style={pillInfoInline}>정상</span>
                )}
              </div>
              <div style={{ marginTop: 6, fontSize: 13, color: restrictionBlocked ? '#b91c1c' : '#475569', fontWeight: 800 }}>
                {restrictionBlocked
                  ? restrictionMessage
                  : invalidCallCount >= 5
                    ? '규정상 1개월 제한 대상'
                    : invalidCallCount >= 3
                      ? '규정상 1주 제한 대상'
                      : '규정상 제한 없음'}
              </div>
            </div>
          </div>
        </div>

        {/* 지역별 TO 카드 */}
        <div style={{ ...card, marginTop: 16, padding: 0, overflow: 'hidden' }}>
          <div style={{ ...cardHeader, ...(isMobile ? { padding: '12px', alignItems: 'stretch' } : {}) }}>
            <div>
              <div style={cardTitle}>지역별 배정 가능 수량(TO)</div>
              <div style={cardSubTitle}>실시간 현황 · 총 지원 {totalAppliedCount}건 · 기업명 입력 후 지원</div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexDirection: isMobile ? 'column' : 'row', width: isMobile ? '100%' : 'auto' }}>
              <button
                type="button"
                onClick={openReserveModal}
                style={{
                  height: 34,
                  padding: '0 12px',
                  borderRadius: 12,
                  border: '1px solid #0f172a',
                  background: '#0f172a',
                  color: '#fff',
                  fontWeight: 900,
                  cursor: 'pointer',
                  width: isMobile ? '100%' : 'auto',
                }}
                disabled={closedRegions.length === 0 || limitBlocked || groupBlocked || restrictionBlocked}
                title={closedRegions.length === 0 ? '마감된 지역이 없어서 예비 등록이 필요 없습니다.' : '마감된 지역에 예비 등록합니다.'}
              >
                예비등록
              </button>
              <div style={{ fontSize: 12, color: '#64748b', fontWeight: 800, width: isMobile ? '100%' : 'auto', textAlign: isMobile ? 'left' : 'right' }}>Enter로 빠른 지원</div>
            </div>
          </div>

          <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', minWidth: 820, borderCollapse: 'collapse', fontSize: isMobile ? 13 : 14 }}>
            <thead>
              <tr style={{ background: '#f8fafc' }}>
                <th style={{ ...thBig, textAlign: 'center' }}>지역</th>
                <th style={{ ...th, textAlign: 'right' }}>총 배정(TO)</th>
                <th style={{ ...th, textAlign: 'right' }}>남은 수량</th>
                <th style={{ ...th, textAlign: 'center' }}>상태</th>
                <th style={{ ...th, textAlign: 'center' }}>시간대</th>
                <th style={tdBig}>기업명</th>
                <th style={{ ...th, textAlign: 'center' }}>지원</th>
              </tr>
            </thead>
            <tbody>
              {statusRows.map((r) => {
                const bg = REGION_COLOR[r.region_name] ?? '#fff';
                const coverage = REGION_COVERAGE[r.region_name];
                const closed = r.is_closed || r.capacity_remaining <= 0 || r.capacity_total <= 0;
                const isBusy = busyRegionId === r.region_id;
                const disabled = closed || isBusy || limitBlocked || groupBlocked || restrictionBlocked;
                const rowNotice = rowNoticeByRegionId[r.region_id];
                const selectedTimeSlot = timeSlotByRegionId[r.region_id] ?? '';
                if (r.capacity_total === 0) return null;

                return (
                  <React.Fragment key={r.region_id}>
                    <tr style={{ borderTop: '1px solid #eef2f7' }}>
                      <th scope="row" style={{ ...tdBig, background: bg, fontWeight: 950, textAlign: 'center' }}>
                        <div>{r.region_name}</div>
                        {coverage && <div style={regionCoverageText}>{coverage}</div>}
                      </th>

                      <td style={{ ...tdBig, textAlign: 'right', fontWeight: 900 }}>{r.capacity_total}</td>

                      <td
                        style={{
                          ...td,
                          textAlign: 'right',
                          fontWeight: 950,
                          fontSize: 22,
                          color: closed ? '#b91c1c' : '#0f172a',
                        }}
                      >
                        {r.capacity_remaining}
                      </td>

                      <td style={{ ...td, textAlign: 'center' }}>
                        <span style={closed ? pillClosed : pillOpen}>{closed ? '마감' : '진행중'}</span>
                      </td>

                      <td style={{ ...td, textAlign: 'center' }}>
                        <div style={{ display: 'inline-flex', gap: 4, whiteSpace: 'nowrap' }}>
                          {(['am', 'pm'] as const).map((slot) => {
                            const selected = selectedTimeSlot === slot;
                            return (
                              <button
                                key={slot}
                                type="button"
                                onClick={() => setTimeSlotByRegionId((prev) => ({ ...prev, [r.region_id]: slot }))}
                                disabled={disabled}
                                style={{
                                  height: 32,
                                  minWidth: 42,
                                  padding: '0 8px',
                                  borderRadius: 10,
                                  border: selected ? '1px solid #111827' : '1px solid #cbd5e1',
                                  background: selected ? '#111827' : '#ffffff',
                                  color: selected ? '#ffffff' : '#334155',
                                  fontWeight: 900,
                                  cursor: disabled ? 'not-allowed' : 'pointer',
                                  opacity: disabled ? 0.55 : 1,
                                }}
                              >
                                {timeSlotLabel(slot)}
                              </button>
                            );
                          })}
                        </div>
                      </td>

                      <td style={td}>
                        <input
                          lang="ko"
                          inputMode="text"
                          autoComplete="off"
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          value={companyByRegionId[r.region_id] ?? ''}
                          onChange={(e) =>
                            setCompanyByRegionId((prev) => ({ ...prev, [r.region_id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              if (!disabled) apply(r.region_id);
                            }
                          }}
                          placeholder={
                            closed
                              ? '마감'
                              : groupBlocked
                                ? `오늘은 ${activeGroupLabel}만 지원 가능`
                                : limitBlocked
                                  ? '오늘 한도 도달'
                                  : '기업명 입력 (Enter 지원)'
                          }
                          disabled={disabled}
                          style={{
                            width: '100%',
                            maxWidth: 360,
                            height: 38,
                            padding: '0 10px',
                            fontSize: 13,
                            borderRadius: 10,
                            border: '1px solid #d1d5db',
                            background: disabled ? '#f8fafc' : '#fff',
                            opacity: disabled ? 0.7 : 1,
                          }}
                        />
                      </td>

                      <td style={{ ...td, textAlign: 'center' }}>
                        <button
                          onClick={() => apply(r.region_id)}
                          disabled={disabled}
                          style={{
                            ...btnPrimary,
                            height: 38,
                            minWidth: 88,
                            background: disabled ? '#f8fafc' : '#111827',
                            borderColor: disabled ? '#e5e7eb' : '#111827',
                            color: disabled ? '#94a3b8' : '#fff',
                            cursor: disabled ? 'not-allowed' : 'pointer',
                          }}
                        >
                          {isBusy ? '처리중…' : restrictionBlocked ? '제한' : groupBlocked ? '불가' : limitBlocked ? '한도' : closed ? '마감' : '지원'}
                        </button>
                      </td>
                    </tr>
                    {rowNotice && (
                      <tr>
                        <td colSpan={7} style={tdNoticeWrap}>
                          <div style={{ ...rowNoticeBox, ...rowNoticeTone[rowNotice.type] }}>
                            {rowNotice.text}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}

              {statusRows.length === 0 && (
                <tr>
                  <td colSpan={7} style={{ padding: 14, color: '#64748b', fontWeight: 800 }}>
                    데이터가 없습니다. (region_status_view 확인)
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
        </div>

        {/* 내 지원 목록 */}
        <div style={{ ...card, marginTop: 16, padding: 0, overflow: 'hidden' }}>
          <div style={{ ...cardHeader, ...(isMobile ? { padding: '12px' } : {}) }}>
            <div>
              <div style={cardTitle}>내 지원 현황</div>
              <div style={cardSubTitle}>
                현재 <b style={{ color: '#0f172a' }}>{totalMyApplies}</b>건
                <span style={{ marginLeft: 8, color: '#166534', fontWeight: 900 }}>정상 {normalMyApplies.length}건</span>
                <span style={{ marginLeft: 8, color: '#b91c1c', fontWeight: 900 }}>제외 {excludedMyApplies.length}건</span>
                <span style={{ marginLeft: 8, color: '#9a3412', fontWeight: 900 }}>예비 {reserveMyApplies.length}건</span>
              </div>
            </div>
          </div>

          <div style={{ display: 'grid', gap: 14, padding: isMobile ? 12 : 16 }}>
            {renderMyApplySection('정상 등록', normalMyApplies, 'normal', '정상 등록 내역이 없습니다.')}
            {renderMyApplySection('등록 제외', excludedMyApplies, 'excluded', '제외 처리된 내역이 없습니다.')}
            {renderMyApplySection('예비 리스트', reserveMyApplies, 'reserve', '예비 등록 내역이 없습니다.')}
          </div>
        </div>

        {/* 예비 등록 모달 */}
        {reserveOpen && (
          <div
            role="dialog"
            aria-modal="true"
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(15, 23, 42, 0.55)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 16,
              zIndex: 50,
            }}
            onMouseDown={(e) => {
              // 바깥 클릭으로 닫기
              if (e.target === e.currentTarget) setReserveOpen(false);
            }}
          >
            <div
              style={{
                width: 'min(520px, 100%)',
                background: '#fff',
                borderRadius: 16,
                border: '1px solid #e5e7eb',
                boxShadow: '0 20px 60px rgba(0,0,0,0.25)',
                overflow: 'hidden',
              }}
            >
              <div style={{ padding: isMobile ? '12px' : '14px 16px', borderBottom: '1px solid #eef2f7', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexDirection: isMobile ? 'column' : 'row' }}>
                <div>
                  <div style={{ fontSize: 16, fontWeight: 950, color: '#0f172a' }}>예비 등록</div>
                  <div style={{ marginTop: 4, fontSize: 12, color: '#64748b', fontWeight: 800 }}>
                    마감된 지역만 선택할 수 있습니다. (TO에는 미반영, 개인 한도에는 포함)
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setReserveOpen(false)}
                  style={{
                    height: 34,
                    padding: '0 10px',
                    borderRadius: 10,
                    border: '1px solid #e5e7eb',
                    background: '#fff',
                    fontWeight: 900,
                    cursor: 'pointer',
                    width: isMobile ? '100%' : 'auto',
                  }}
                >
                  닫기
                </button>
              </div>

              <div style={{ padding: 16, display: 'grid', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 12, color: '#64748b', fontWeight: 900, marginBottom: 6 }}>마감된 지역 선택</div>
                  <select
                    value={reserveRegionId}
                    onChange={(e) => setReserveRegionId(e.target.value)}
                    style={{
                      width: '100%',
                      height: 40,
                      borderRadius: 12,
                      border: '1px solid #d1d5db',
                      padding: '0 10px',
                      fontWeight: 900,
                    }}
                  >
                    {closedRegions.length === 0 ? (
                      <option value="">마감된 지역이 없습니다</option>
                    ) : (
                      closedRegions.map((r) => (
                        <option key={r.region_id} value={r.region_id}>
                          {r.region_name}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div>
                  <div style={{ fontSize: 12, color: '#64748b', fontWeight: 900, marginBottom: 6 }}>기업명</div>
                  <input
                    lang="ko"
                    inputMode="text"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={reserveCompany}
                    onChange={(e) => setReserveCompany(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (!busyReserve) submitReserve();
                      }
                    }}
                    placeholder="기업명을 입력하세요"
                    style={{
                      width: '100%',
                      height: 40,
                      borderRadius: 12,
                      border: '1px solid #d1d5db',
                      padding: '0 10px',
                      fontWeight: 900,
                    }}
                  />
                </div>

                <div>
                  <div style={{ fontSize: 12, color: '#64748b', fontWeight: 900, marginBottom: 6 }}>시간대</div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    {(['am', 'pm'] as const).map((slot) => {
                      const selected = reserveTimeSlot === slot;
                      return (
                        <button
                          key={slot}
                          type="button"
                          onClick={() => setReserveTimeSlot(slot)}
                          style={{
                            height: 40,
                            borderRadius: 12,
                            border: selected ? '1px solid #111827' : '1px solid #cbd5e1',
                            background: selected ? '#111827' : '#ffffff',
                            color: selected ? '#ffffff' : '#334155',
                            fontWeight: 900,
                            cursor: 'pointer',
                          }}
                        >
                          {timeSlotLabel(slot)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div style={{ padding: 16, borderTop: '1px solid #eef2f7', display: 'flex', justifyContent: 'flex-end', gap: 10, flexDirection: isMobile ? 'column' : 'row' }}>
                <button type="button" onClick={() => setReserveOpen(false)} style={{ ...btnOutline, ...(isMobile ? { width: '100%' } : {}) }} disabled={busyReserve}>
                  취소
                </button>
                <button
                  type="button"
                  onClick={submitReserve}
                  style={{ ...btnPrimary, height: 38, minWidth: 120, ...(isMobile ? { width: '100%' } : {}) }}
                  disabled={busyReserve || closedRegions.length === 0 || !reserveTimeSlot || limitBlocked || groupBlocked || restrictionBlocked}
                >
                  {busyReserve ? '등록중…' : '예비 등록'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 하단 로그아웃(보조) */}
        <div
          style={{
              marginTop: 18,
              display: 'flex',
              justifyContent: isMobile ? 'stretch' : 'flex-end',
              gap: 10, // ← 여기만 추가
              flexDirection: isMobile ? 'column' : 'row',
            }}
          >
          <button onClick={() => router.push('/wiki')} style={{ ...btnOutline, ...(isMobile ? { width: '100%' } : {}) }}>
            업무 위키
          </button>
          <button onClick={() => router.push('/hr/calendar')} style={{ ...btnOutline, ...(isMobile ? { width: '100%' } : {}) }}>
            휴가신청
          </button>
          <button
            onClick={async () => {
              await supabase.auth.signOut();
              router.replace('/login');
            }}
            style={{ ...btnOutline, ...(isMobile ? { width: '100%' } : {}) }}
          >
            로그아웃
          </button>
        </div>
      </div>
    </main>
  );
}

/* ---- styles (관리자 톤과 동일 규칙) ---- */

const headerCard: React.CSSProperties = {
  border: '1px solid #e5e7eb',
  borderRadius: 16,
  background: '#ffffff',
  padding: '14px 16px',
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  boxShadow: '0 10px 30px rgba(17, 24, 39, 0.06)',
};

const card: React.CSSProperties = {
  border: '1px solid #e5e7eb',
  borderRadius: 16,
  background: '#ffffff',
  padding: 14,
  boxShadow: '0 10px 30px rgba(17, 24, 39, 0.06)',
};

const cardHeader: React.CSSProperties = {
  padding: '12px 14px',
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'baseline',
  gap: 12,
  borderBottom: '1px solid #eef2f7',
};

const cardTitle: React.CSSProperties = {
  fontSize: 14,
  fontWeight: 950,
  color: '#0f172a',
};

const cardSubTitle: React.CSSProperties = {
  marginTop: 2,
  fontSize: 12,
  fontWeight: 800,
  color: '#64748b',
};

const btnOutline: React.CSSProperties = {
  height: 36,
  padding: '0 14px',
  borderRadius: 12,
  border: '1px solid #111827',
  background: '#fff',
  color: '#111827',
  fontWeight: 900,
  cursor: 'pointer',
};

const btnPrimary: React.CSSProperties = {
  borderRadius: 12,
  border: '1px solid #111827',
  fontWeight: 950,
};

const toastBox: React.CSSProperties = {
  marginTop: 12,
  padding: '10px 12px',
  borderRadius: 14,
  border: '1px solid',
  position: 'relative',
  display: 'flex',
  gap: 10,
  alignItems: 'baseline',
};

const errorBox: React.CSSProperties = {
  marginTop: 12,
  padding: '10px 12px',
  borderRadius: 14,
  border: '1px solid #fecaca',
  background: '#fff1f2',
  color: '#991b1b',
  position: 'relative',
  display: 'flex',
  gap: 10,
  alignItems: 'baseline',
};

const toastCloseBtn: React.CSSProperties = {
  position: 'absolute',
  top: 6,
  right: 10,
  width: 28,
  height: 28,
  borderRadius: 999,
  border: '1px solid #e5e7eb',
  background: '#fff',
  cursor: 'pointer',
  fontSize: 18,
  lineHeight: '24px',
  fontWeight: 900,
  color: '#0f172a',
};

const badgeInfo: React.CSSProperties = {
  alignSelf: 'flex-start',
  padding: '6px 10px',
  borderRadius: 999,
  border: '1px solid #bae6fd',
  background: '#f0f9ff',
  color: '#0c4a6e',
  fontWeight: 950,
  fontSize: 12,
};

const todayBadge: React.CSSProperties = {
  alignSelf: 'flex-start',
  padding: '7px 12px',
  borderRadius: 999,
  border: '1px solid #bfdbfe',
  background: 'linear-gradient(135deg, #eff6ff 0%, #dbeafe 100%)',
  color: '#1d4ed8',
  fontWeight: 950,
  fontSize: 13,
  letterSpacing: '-0.1px',
  whiteSpace: 'nowrap',
  boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.75)',
};

const badgeDanger: React.CSSProperties = {
  alignSelf: 'flex-start',
  padding: '6px 10px',
  borderRadius: 999,
  border: '1px solid #fecaca',
  background: '#fff1f2',
  color: '#991b1b',
  fontWeight: 950,
  fontSize: 12,
};

const guideToggleBtn: React.CSSProperties = {
  border: '1px solid #e5e7eb',
  background: '#ffffff',
  borderRadius: 999,
  padding: '10px 14px',
  fontWeight: 950,
  cursor: 'pointer',
  fontSize: 14,
  color: '#0f172a',
  whiteSpace: 'nowrap',
};

const subCard: React.CSSProperties = {
  border: '1px solid #eef2f7',
  borderRadius: 16,
  padding: 12,
  background: '#f8fafc',
};

const pillInfoInline: React.CSSProperties = {
  display: 'inline-block',
  padding: '6px 10px',
  borderRadius: 999,
  border: '1px solid #bae6fd',
  background: '#f0f9ff',
  color: '#0c4a6e',
  fontWeight: 950,
  fontSize: 12,
};

const pillWarnInline: React.CSSProperties = {
  display: 'inline-block',
  padding: '6px 10px',
  borderRadius: 999,
  border: '1px solid #fde68a',
  background: '#fffbeb',
  color: '#92400e',
  fontWeight: 950,
  fontSize: 12,
};

const pillDangerInline: React.CSSProperties = {
  display: 'inline-block',
  padding: '6px 10px',
  borderRadius: 999,
  border: '1px solid #fecaca',
  background: '#fff1f2',
  color: '#991b1b',
  fontWeight: 950,
  fontSize: 12,
};

const th: React.CSSProperties = {
  padding: '12px 12px',
  textAlign: 'left',
  fontWeight: 900,
  borderBottom: '1px solid #eef2f7',
  color: '#0f172a',
};

const td: React.CSSProperties = {
  padding: '12px 12px',
  verticalAlign: 'middle',
  color: '#0f172a',
};

const thSmall: React.CSSProperties = {
  padding: '10px 10px',
  textAlign: 'left',
  fontWeight: 900,
  borderBottom: '1px solid #eef2f7',
  fontSize: 12,
  color: '#0f172a',
};

const tdSmall: React.CSSProperties = {
  padding: '10px 10px',
  fontSize: 12,
  color: '#0f172a',
};

const pillOpen: React.CSSProperties = {
  display: 'inline-block',
  padding: '4px 10px',
  borderRadius: 999,
  border: '1px solid #bbf7d0',
  background: '#f0fdf4',
  fontWeight: 950,
  fontSize: 12,
  color: '#166534',
};

const pillClosed: React.CSSProperties = {
  display: 'inline-block',
  padding: '4px 10px',
  borderRadius: 999,
  border: '1px solid #fecaca',
  background: '#fff1f2',
  color: '#991b1b',
  fontWeight: 950,
  fontSize: 12,
};

const thBig: React.CSSProperties = {
  ...th,
  padding: '14px 12px',
  fontSize: 18,
};

const tdBig: React.CSSProperties = {
  ...td,
  padding: '14px 12px',
  fontSize: 20,
};

const regionCoverageText: React.CSSProperties = {
  width: '100%',
  maxWidth: 168,
  margin: '4px auto 0',
  color: '#334155',
  fontSize: 12,
  fontWeight: 650,
  lineHeight: 1.45,
  wordBreak: 'keep-all',
  overflowWrap: 'anywhere',
};

const tdNoticeWrap: React.CSSProperties = {
  padding: '0 10px 14px',
  background: '#fff',
};

const rowNoticeBox: React.CSSProperties = {
  padding: '14px 16px',
  borderRadius: 8,
  border: '2px solid',
  fontSize: 16,
  fontWeight: 950,
  lineHeight: 1.35,
  boxShadow: '0 8px 20px rgba(15, 23, 42, 0.08)',
};

const rowNoticeTone: Record<RowNotice['type'], React.CSSProperties> = {
  success: {
    background: '#f0fdf4',
    borderColor: '#86efac',
    color: '#166534',
  },
  warning: {
    background: '#fff7ed',
    borderColor: '#fdba74',
    color: '#9a3412',
  },
  error: {
    background: '#fff1f2',
    borderColor: '#fda4af',
    color: '#991b1b',
  },
};
