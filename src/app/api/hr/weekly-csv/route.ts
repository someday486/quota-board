import { LEAVE_EXPORT_CSV_FILENAME, seoulLeaveDate } from '@/lib/leaveExportPeriod';
import { getLeaveExportEmails, leaveAttachmentHeaders, leaveExportError, loadLeaveExport } from '@/lib/server/leaveExports';

function csvEscape(value: string) {
  const safe = /^[\t\r\n]|^\s*[=+@-]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export async function GET(req: Request) {
  try {
    const result = await loadLeaveExport(req, 'csv');
    if (result instanceof Response) return result;
    const { admin, rows } = result;
    const emails = await getLeaveExportEmails(admin, rows);
    const lines = rows.map((row) => [
      row.display_name ?? '',
      emails.get(row.user_id) ?? '',
      row.leave_type,
      row.start_date,
      row.end_date,
      row.created_at ? seoulLeaveDate(new Date(row.created_at)) : '',
    ].map(csvEscape).join(','));

    return new Response(['\ufeffname,email,leave_type,start_date,end_date,submitted_at', ...lines, ''].join('\n'), {
      headers: leaveAttachmentHeaders(LEAVE_EXPORT_CSV_FILENAME, 'text/csv; charset=utf-8'),
    });
  } catch (error) {
    console.error('[leave-csv]', error);
    return leaveExportError('휴가 신청 목록을 내려받지 못했습니다.', 500);
  }
}
