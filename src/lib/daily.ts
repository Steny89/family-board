// Daily-task date logic. All "today" decisions use the household timezone
// (America/Chicago) so a task completed at 11pm doesn't return at midnight UTC.

export function todayInZone(timeZone: string, now: Date = new Date()): string {
  // en-CA gives YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export type ItemStatus = 'todo' | 'doing' | 'question' | 'waiting' | 'done';

export interface DailyFields {
  daily: boolean;
  status: ItemStatus;
  last_done_date: string | null;
  streak: number;
  times_done: number;
}

// ---- recurrence (daily / weekly / monthly) -------------------------------
// repeat_type is the source of truth once migration-recurrence.sql runs;
// before that, daily=true means daily and everything else is none.
// Completing a recurring task sets due_date to the NEXT occurrence, so
// the due banner works and effectiveStatus can bring it back to To do
// when that date arrives.
export type RepeatType = 'none' | 'daily' | 'weekly' | 'monthly';

export interface RepeatFields extends DailyFields {
  repeat_type?: RepeatType | null;
  repeat_weekday?: number | null; // 0=Sunday .. 6=Saturday
  repeat_monthday?: number | null; // 1..31, clamped to month end
  due_date?: string | null;
}

export function repeatTypeOf(item: RepeatFields): RepeatType {
  return item.repeat_type ?? (item.daily ? 'daily' : 'none');
}
export const isRecurring = (item: RepeatFields) => repeatTypeOf(item) !== 'none';

const parse = (iso: string) => iso.split('-').map(Number);
export const weekdayOf = (iso: string) => { const [y,m,d]=parse(iso); return new Date(Date.UTC(y,m-1,d)).getUTCDay(); };
const lastDayOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const fmt = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;

/** First occurrence on/after `from` (inclusive). */
export function occurrenceOnOrAfter(from: string, type: RepeatType, weekday?: number|null, monthday?: number|null): string {
  if (type === 'daily' || type === 'none') return from;
  if (type === 'weekly') {
    const target = ((weekday ?? weekdayOf(from)) % 7 + 7) % 7;
    return addDays(from, (target - weekdayOf(from) + 7) % 7);
  }
  const target = Math.min(31, Math.max(1, monthday ?? parse(from)[2]));
  let [y, m] = parse(from);
  for (let i = 0; i < 3; i++) {
    const cand = fmt(y, m, Math.min(target, lastDayOfMonth(y, m)));
    if (cand >= from) return cand;
    m++; if (m > 12) { m = 1; y++; }
  }
  return from;
}
/** First occurrence strictly after `from`. */
export const nextOccurrenceAfter = (from: string, type: RepeatType, weekday?: number|null, monthday?: number|null) =>
  occurrenceOnOrAfter(addDays(from, 1), type, weekday, monthday);

const WEEKDAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
export function repeatLabel(item: RepeatFields): string {
  const t = repeatTypeOf(item);
  if (t === 'daily') return 'daily';
  if (t === 'weekly') return `weekly · ${WEEKDAYS[item.repeat_weekday ?? 0]}s`;
  if (t === 'monthly') return `monthly · day ${item.repeat_monthday ?? 1}`;
  return '';
}

/** A recurring task returns to To do when its next occurrence arrives. */
export function effectiveStatus(item: RepeatFields, today: string): ItemStatus {
  if (item.status !== 'done' || !isRecurring(item)) return item.status;
  // due_date holds the next occurrence after completion.
  if (item.due_date && item.last_done_date && item.due_date > item.last_done_date) {
    return today >= item.due_date ? 'todo' : 'done';
  }
  return item.last_done_date !== today && repeatTypeOf(item) === 'daily' ? 'todo' : item.status;
}

export function isDoneToday(item: RepeatFields, today: string): boolean {
  return isRecurring(item) && item.status === 'done' && item.last_done_date === today;
}

/** Fields to write when a recurring task is completed today. */
export function completionPatch(item: RepeatFields, today: string) {
  const type = repeatTypeOf(item);
  const nextDue = nextOccurrenceAfter(
    item.due_date && item.due_date > today ? item.due_date : today,
    type, item.repeat_weekday, item.repeat_monthday);
  if (item.last_done_date === today) {
    return { status: 'done' as ItemStatus, streak: item.streak, times_done: item.times_done,
      last_done_date: today, due_date: nextDue, alreadyCounted: true };
  }
  const maxGap = type === 'daily' ? 1 : type === 'weekly' ? 10 : 40;
  const gap = item.last_done_date
    ? Math.round((Date.parse(today) - Date.parse(item.last_done_date)) / 86400000) : Infinity;
  return { status: 'done' as ItemStatus,
    streak: gap <= maxGap ? item.streak + 1 : 1,
    times_done: item.times_done + 1, last_done_date: today,
    due_date: nextDue, alreadyCounted: false };
}

/** Fields to write when today's completion is undone (reopen same day). */
export function reopenPatch(item: RepeatFields, today: string) {
  if (item.last_done_date !== today) {
    return { status: 'todo' as ItemStatus, streak: item.streak, times_done: item.times_done, last_done_date: item.last_done_date, due_date: item.due_date ?? null, undoCounted: false };
  }
  return {
    status: 'todo' as ItemStatus,
    streak: Math.max(0, item.streak - 1),
    times_done: Math.max(0, item.times_done - 1),
    last_done_date: null,
    due_date: today,
    undoCounted: true,
  };
}
