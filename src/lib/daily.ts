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

/** A daily task done on an earlier day is back in To do today. */
export function effectiveStatus(item: DailyFields, today: string): ItemStatus {
  if (item.daily && item.status === 'done' && item.last_done_date !== today) {
    return 'todo';
  }
  return item.status;
}

export function isDoneToday(item: DailyFields, today: string): boolean {
  return item.daily && item.status === 'done' && item.last_done_date === today;
}

/** Fields to write when a daily task is completed today. */
export function completionPatch(item: DailyFields, today: string) {
  if (item.last_done_date === today) {
    // Already counted today — completing again changes nothing.
    return {
      status: 'done' as ItemStatus,
      streak: item.streak,
      times_done: item.times_done,
      last_done_date: today,
      alreadyCounted: true,
    };
  }
  const streak = item.last_done_date === addDays(today, -1) ? item.streak + 1 : 1;
  return {
    status: 'done' as ItemStatus,
    streak,
    times_done: item.times_done + 1,
    last_done_date: today,
    alreadyCounted: false,
  };
}

/** Fields to write when today's completion is undone (reopen same day). */
export function reopenPatch(item: DailyFields, today: string) {
  if (item.last_done_date !== today) {
    return { status: 'todo' as ItemStatus, streak: item.streak, times_done: item.times_done, last_done_date: item.last_done_date, undoCounted: false };
  }
  return {
    status: 'todo' as ItemStatus,
    streak: Math.max(0, item.streak - 1),
    times_done: Math.max(0, item.times_done - 1),
    last_done_date: null,
    undoCounted: true,
  };
}
