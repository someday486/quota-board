import { NextResponse } from 'next/server';
import { leaveExportError, loadLeaveExport } from '@/lib/server/leaveExports';

export async function GET(req: Request) {
  try {
    const result = await loadLeaveExport(req, 'list');
    if (result instanceof Response) return result;
    const rows = result.rows.map(({ id, display_name, leave_type, start_date, end_date, days_count, reason }) => ({
      id, display_name, leave_type, start_date, end_date, days_count, reason,
    }));
    return NextResponse.json({ rows }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    console.error('[leave-list]', error);
    return leaveExportError('휴가 신청 목록을 불러오지 못했습니다.', 500);
  }
}
