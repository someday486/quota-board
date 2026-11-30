import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { seoulLeaveDate } from '@/lib/leaveExportPeriod';
import { getLeaveExportEmails, leaveAttachmentHeaders, leaveExportError, loadLeaveExport } from '@/lib/server/leaveExports';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  try {
    const result = await loadLeaveExport(req, 'pdf');
    if (result instanceof Response) return result;
    const { admin, rows, filename } = result;
    if (!rows.length) return leaveExportError('선택 기간에 휴가 신청이 없습니다.', 404);

    const [emails, setting, template, fontBytes] = await Promise.all([
      getLeaveExportEmails(admin, rows),
      admin.from('app_settings').select('value_json').eq('key', 'hr_boss_signature_path').maybeSingle(),
      readFile(join(process.cwd(), 'public/hr/leave_form_template.pdf')),
      readFile(join(process.cwd(), 'public/fonts/NotoSansKR-Regular.ttf')),
    ]);
    if (setting.error) throw setting.error;
    const value: unknown = setting.data?.value_json;
    const signaturePath = typeof value === 'string'
      ? value
      : value && typeof value === 'object' && 'path' in value && typeof value.path === 'string' ? value.path : null;
    if (!signaturePath) return leaveExportError('본부장 서명 설정이 없습니다.', 503);
    const signature = await admin.storage.from('signatures').download(signaturePath);
    if (signature.error || !signature.data) return leaveExportError('본부장 서명을 불러오지 못했습니다.', 503);

    const pdf = await PDFDocument.create();
    pdf.registerFontkit(fontkit);
    // Fontkit's subset of this font renders missing glyphs in some PDF viewers.
    const koreanFont = await pdf.embedFont(fontBytes);
    const latinFont = await pdf.embedFont(StandardFonts.Helvetica);
    const signatureBytes = new Uint8Array(await signature.data.arrayBuffer());
    const stamp = signatureBytes[0] === 0xff && signatureBytes[1] === 0xd8
      ? await pdf.embedJpg(signatureBytes)
      : await pdf.embedPng(signatureBytes);
    const stampSize = stamp.scaleToFit(46, 37);
    const [form] = await pdf.embedPdf(template, [0]);

    for (const row of rows) {
      const page = pdf.addPage([form.width, form.height]);
      page.drawPage(form);
      function draw(text: string, left: number, right: number, y: number, align: 'center' | 'right' = 'center') {
        const clean = text.replace(/[\r\n\t]+/g, ' ').trim();
        if (!clean) return;
        const font = /^[\x20-\x7e]+$/.test(clean) ? latinFont : koreanFont;
        const size = Math.min(11, (11 * (right - left)) / font.widthOfTextAtSize(clean, 11));
        const width = font.widthOfTextAtSize(clean, size);
        page.drawText(clean, { x: align === 'right' ? right - width : (left + right - width) / 2, y, font, size });
      }

      const name = row.display_name ?? '';
      const submitted = row.created_at ? seoulLeaveDate(new Date(row.created_at)) : seoulLeaveDate(new Date());
      const [year, month, day] = submitted.split('-').map(Number);
      const leaveDates = row.leave_type === 'half_am' ? `${row.start_date} 오전 반차`
        : row.leave_type === 'half_pm' ? `${row.start_date} 오후 반차`
          : row.start_date === row.end_date ? row.start_date : `${row.start_date}~${row.end_date}`;

      draw((emails.get(row.user_id) ?? '').split('@')[0], 413, 517, 643);
      draw(name, 188, 292, 619);
      draw(leaveDates, 188, 517, 595);
      // Cover the legacy date and applicant placeholders on the static form.
      page.drawRectangle({ x: 260, y: 294, width: 73, height: 19, color: rgb(1, 1, 1) });
      page.drawRectangle({ x: 480, y: 245, width: 45, height: 19, color: rgb(1, 1, 1) });
      draw(`${year}년   ${month}월   ${day}일`, 183, 409, 299);
      draw(`신청자 : ${name}`, 320, 520, 251, 'right');
      page.drawImage(stamp, {
        x: 447 - stampSize.width / 2,
        y: 718 - stampSize.height / 2,
        ...stampSize,
      });
    }

    const bytes = await pdf.save();
    if (bytes.byteLength > 4_400_000) {
      return leaveExportError('PDF 용량이 너무 큽니다. 기간을 나누어 내려받아 주세요.', 413);
    }
    return new Response(Buffer.from(bytes), { headers: leaveAttachmentHeaders(`${filename}.pdf`, 'application/pdf') });
  } catch (error) {
    console.error('[leave-pdf]', error);
    return leaveExportError('휴가 신청서를 만들지 못했습니다.', 500);
  }
}
