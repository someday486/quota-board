import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { isLeaveExportPeriod, MAX_LEAVE_EXPORT_DAYS } from '@/lib/leaveExportPeriod';

export type LeaveExportRow = {
  id: string;
  user_id: string;
  display_name: string | null;
  leave_type: 'annual' | 'half_am' | 'half_pm';
  start_date: string;
  end_date: string;
  days_count: number;
  reason?: string | null;
  created_at?: string;
};

export function leaveExportError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

async function authorize(req: Request) {
  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!token) return leaveExportError('로그인이 필요합니다.', 401);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !anon || !service) return leaveExportError('서버 설정을 확인해 주세요.', 500);

  const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
  const { data, error } = await createClient(url, anon, options).auth.getUser(token);
  if (error || !data.user) return leaveExportError('로그인이 만료되었습니다.', 401);

  const admin = createClient(url, service, options);
  const profile = await admin.from('profiles').select('role,is_admin').eq('user_id', data.user.id).maybeSingle();
  if (profile.error) throw profile.error;
  if (profile.data?.role !== 'admin' && !profile.data?.is_admin) {
    return leaveExportError('관리자만 휴가 신청 내역을 조회할 수 있습니다.', 403);
  }
  return admin;
}

export async function loadLeaveExport(req: Request, format: 'list' | 'csv' | 'pdf') {
  const admin = await authorize(req);
  if (admin instanceof Response) return admin;

  const params = new URL(req.url).searchParams;
  const start = params.get('start') ?? '';
  const end = params.get('end') ?? '';
  const week = !params.has('start') && !params.has('end') ? params.get('week') : null;
  const legacyWeek = week?.match(/^([1-9]\d{3})-W(0[1-9]|[1-4][0-9]|5[0-3])$/);
  if (!legacyWeek && !isLeaveExportPeriod(start, end)) {
    return leaveExportError(`시작일과 종료일을 올바르게 지정해 주세요. 최대 ${MAX_LEAVE_EXPORT_DAYS}일까지 조회할 수 있습니다.`, 400);
  }

  const fields = 'id,user_id,display_name,leave_type,start_date,end_date,days_count';
  const select = format === 'list' ? `${fields},reason` : `${fields},created_at`;
  const rows: LeaveExportRow[] = [];
  const pageSize = 250;
  for (let offset = 0; ; offset += pageSize) {
    const query = legacyWeek
      ? admin.from('v_leave_weekly_admin').select(select).eq('iso_year', Number(legacyWeek[1])).eq('iso_week', Number(legacyWeek[2]))
      : admin.from('v_leave_calendar').select(select).lte('start_date', end).gte('end_date', start).in('status', ['pending', 'approved']);
    const { data, error } = await query
      .order('start_date')
      .order('display_name')
      .order('id')
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data as unknown as LeaveExportRow[]));
    if (format === 'pdf' && rows.length > pageSize) {
      return leaveExportError('신청서가 250건을 넘습니다. 기간을 나누어 내려받아 주세요.', 413);
    }
    if (data.length < pageSize) break;
  }

  return { admin, rows, filename: legacyWeek ? `weekly_leave_${week}` : `leave_${start}_${end}` };
}

export async function getLeaveExportEmails(
  admin: Exclude<Awaited<ReturnType<typeof authorize>>, Response>,
  rows: LeaveExportRow[],
) {
  const ids = [...new Set(rows.map((row) => row.user_id))];
  const emails = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await admin.from('profiles').select('user_id,email').in('user_id', ids.slice(i, i + 100));
    if (error) throw error;
    for (const profile of data) emails.set(profile.user_id, profile.email ?? '');
  }
  return emails;
}

export function leaveAttachmentHeaders(filename: string, contentType: string) {
  return {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'private, no-store',
  };
}
