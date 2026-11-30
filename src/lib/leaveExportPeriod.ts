export const MAX_LEAVE_EXPORT_DAYS = 366;
export const LEAVE_EXPORT_CSV_FILENAME = 'weekly.csv';
const DAY_MS = 86_400_000;

export function seoulLeaveDate(date: Date) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(date);
}

function dateMs(value: string) {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return NaN;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    ? date.getTime()
    : NaN;
}

export function isLeaveExportPeriod(start: string, end: string) {
  const delta = dateMs(end) - dateMs(start);
  return delta >= 0 && delta < MAX_LEAVE_EXPORT_DAYS * DAY_MS;
}

export function currentLeaveWeek(now = new Date()) {
  const monday = new Date(seoulLeaveDate(now) + 'T00:00:00Z');
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return {
    start: monday.toISOString().slice(0, 10),
    end: new Date(monday.getTime() + 6 * DAY_MS).toISOString().slice(0, 10),
  };
}
