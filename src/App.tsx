import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext, DragOverlay, MouseSensor, TouchSensor, useSensor, useSensors,
  useDraggable, useDroppable, type DragEndEvent, type DragOverEvent, type DragStartEvent,
} from '@dnd-kit/core';
import type { Session } from '@supabase/supabase-js';
import { supabase, type Member, type Item, type BoardComment, type AssigneeGroup, type CalendarEvent, type CalendarSync } from './lib/supabase';
import { isConfigured } from './config';
import {
  todayInZone,
  addDays,
  effectiveStatus,
  isDoneToday,
  completionPatch,
  reopenPatch,
  repeatTypeOf,
  repeatLabel,
  isRecurring,
  occurrenceOnOrAfter,
  repeatWeekdaysOf,
  weekdayOf,
  type RepeatType,
  type ItemStatus,
} from './lib/daily';

const COLUMNS: { id: ItemStatus; label: string; short: string; accent: string }[] = [
  { id: 'todo', label: 'To do', short: 'To do', accent: '#2dd4bf' },
  { id: 'doing', label: 'In Progress', short: 'Doing', accent: '#60a5fa' },
  { id: 'question', label: 'Questions', short: 'Ask', accent: '#c084fc' },
  { id: 'waiting', label: 'Waiting', short: 'Wait', accent: '#fbbf24' },
  { id: 'done', label: 'Done', short: 'Done', accent: '#4ade80' },
];
const TIMEZONE = 'America/Chicago';
// Apps Script web app: public trigger only — calling it syncs the Google
// Family calendar to the board and returns counts, no event data/key.
const APPS_SCRIPT_SYNC_URL = 'https://script.google.com/macros/s/AKfycbyYziVtVKW5FxKw2DgzXijNDZDf8aUmVkKDvNjajC4SALaYQYlqtF9KLfKehC38eGf8hg/exec';
const PRIORITIES: { id: NonNullable<Item['priority']>; label: string }[] = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'urgent', label: 'Urgent' },
];
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

// Combo assignees. Mom = Kristen, Dad = Jesse; singles keep their names.
// Encoded in items.assignee_group; legacy null member + null group also
// means Mom or Dad (how those tasks were stored before combos existed).
const ASSIGNEE_GROUPS: { id: AssigneeGroup; label: string; kind: 'either' | 'together'; people: string[] }[] = [
  { id: 'mom_or_dad', label: 'Mom or Dad', kind: 'either', people: ['Kristen', 'Jesse'] },
  { id: 'mom_or_sereane', label: 'Mom or Sereane', kind: 'either', people: ['Kristen', 'Sereane'] },
  { id: 'dad_or_sereane', label: 'Dad or Sereane', kind: 'either', people: ['Jesse', 'Sereane'] },
  { id: 'mom_and_dad', label: 'Mom and Dad', kind: 'together', people: ['Kristen', 'Jesse'] },
  { id: 'mom_and_sereane', label: 'Mom and Sereane', kind: 'together', people: ['Kristen', 'Sereane'] },
  { id: 'dad_and_sereane', label: 'Dad and Sereane', kind: 'together', people: ['Jesse', 'Sereane'] },
  { id: 'everyone', label: 'Everyone', kind: 'together', people: ['Jesse', 'Kristen', 'Sereane'] },
];
const FALLBACK_COLORS: Record<string, string> = { Jesse: '#2dd4bf', Kristen: '#f472b6', Sereane: '#a78bfa' };
const groupOf = (item: Item) =>
  ASSIGNEE_GROUPS.find((g) => g.id === (item.assignee_group ?? (item.assignee_member_id ? null : 'mom_or_dad'))) ?? null;
// Select value encoding: 'member:<id>' for one person, 'group:<id>' for a combo.
const assigneeValueOf = (item: Item | null) =>
  !item ? 'group:mom_or_dad'
    : item.assignee_group ? `group:${item.assignee_group}`
    : item.assignee_member_id ? `member:${item.assignee_member_id}`
    : 'group:mom_or_dad';

// Questions are comments with a "[Question for X] " body prefix — no
// schema migration needed. The board renders the prefix as a chip.
// (Limitation: renaming a person won't rewrite old question chips.)
const QUESTION_PREFIX = /^\[Question for ([^\]]+)\]\s*/;
const parseQuestion = (body: string) => {
  const m = body.match(QUESTION_PREFIX);
  return m ? { forLabel: m[1], text: body.slice(m[0].length) } : null;
};

// Wall-tablet controls (Stay awake / Refresh / Full screen) are only
// needed on the tablet, so they only show in the installed home-screen
// app (standalone/fullscreen display mode) or on a tablet-sized touch
// screen still in the browser. Desktop and phones stay clean — even an
// installed phone PWA: phones don't need keep-awake, and swipe-down
// pull-to-refresh is native there (Jesse, v2.0 screenshot).
// iOS/iPadOS Safari has no usable element fullscreen for a web page, so
// there the route is Add to Home Screen -> standalone PWA (no bars).
const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches ||
  window.matchMedia('(display-mode: fullscreen)').matches ||
  (navigator as { standalone?: boolean }).standalone === true;
const isTabletLike = () =>
  window.matchMedia('(pointer: coarse)').matches &&
  Math.min(window.innerWidth, window.innerHeight) >= 600;
// Phone breakpoints, matching styles.css: portrait <=760px, or the
// short landscape-phone shape. iPad (min dimension >=600, taller in
// landscape) never matches either.
const isPhoneLike = () =>
  window.matchMedia('(max-width: 760px)').matches ||
  window.matchMedia(
    '(orientation: landscape) and (max-width: 950px) and (max-height: 500px)',
  ).matches;
const showWallControls = () =>
  !isPhoneLike() && (isStandalone() || isTabletLike());
const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const fullscreenSupported = () =>
  typeof document !== 'undefined' &&
  (!!document.documentElement.requestFullscreen ||
    !!(document.documentElement as { webkitRequestFullscreen?: unknown }).webkitRequestFullscreen);

// ---- self-update ---------------------------------------------------------
// No service worker; the stale-shell problem is iOS caching index.html in
// the home-screen PWA (close/reopen served the old build). The bundled
// build id is compared against version.json fetched with a cache-busting
// query; a mismatch means a newer build is live.
declare const __BUILD_ID__: string;
declare const __BUILD_VERSION__: string;
const BUNDLED_BUILD_ID = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';
// Same value version.json carries — footer shows it so anyone can tell
// at a glance whether this device is on the latest build.
const BUNDLED_BUILD_VERSION =
  typeof __BUILD_VERSION__ === 'string' ? __BUILD_VERSION__ : 'dev';
// Reload through a fresh ?v= URL so even a cached index.html is bypassed
// (GitHub Pages ignores the query and serves the current shell).
const hardRefresh = () => {
  const url = new URL(window.location.href);
  url.searchParams.set('v', Date.now().toString(36));
  window.location.replace(url.toString());
};

// ---- calendar date helpers (America/Chicago wall dates) -------------------
// YYYY-MM-DD of an instant in the household zone.
const zoneDate = (iso: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(iso));
const zoneTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-US', {
    hour: 'numeric', minute: '2-digit', timeZone: TIMEZONE,
  });
// Wall-clock date+time in America/Chicago -> instant. Probes the zone
// offset at that date (DST-safe enough for family events).
function chicagoWallToDate(date: string, time: string): Date {
  const guess = new Date(`${date}T${time || '12:00'}:00Z`);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(guess);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'),
    get('hour') % 24, get('minute'), get('second'));
  return new Date(guess.getTime() + (guess.getTime() - asUtc));
}
const eventDays = (ev: CalendarEvent): string[] => {
  // Every Chicago date the event touches; all-day end is exclusive.
  const start = zoneDate(ev.start_at);
  let end = zoneDate(ev.end_at);
  if (ev.all_day) end = addDays(end, -1);
  if (end < start) end = start;
  const days: string[] = [];
  for (let d = start, i = 0; d <= end && i < 62; d = addDays(d, 1), i++) days.push(d);
  return days;
};
const eventWhen = (ev: CalendarEvent): string => {
  const startDay = zoneDate(ev.start_at);
  const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  });
  if (ev.all_day) {
    const days = eventDays(ev);
    return days.length > 1
      ? `${nice(days[0])} – ${nice(days[days.length - 1])} · All day`
      : `${nice(startDay)} · All day`;
  }
  const endDay = zoneDate(ev.end_at);
  return endDay === startDay
    ? `${nice(startDay)} · ${zoneTime(ev.start_at)} – ${zoneTime(ev.end_at)}`
    : `${nice(startDay)} ${zoneTime(ev.start_at)} – ${nice(endDay)} ${zoneTime(ev.end_at)}`;
};


// Brand mark: Jesse (teal), Kristen (pink), Sereane (purple) as three
// interlocking board columns with heads — the family, not a generic house.
function BrandMark() {
  return (
    <svg viewBox="0 0 512 512" role="img" aria-label="Family Board">
      <defs>
        <linearGradient id="fb-bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#0b2a3d" />
          <stop offset="1" stopColor="#071521" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="112" fill="url(#fb-bg)" />
      <path d="M118 196 Q256 84 394 196" fill="none" stroke="#eef7f5" strokeWidth="26" strokeLinecap="round" opacity="0.92" />
      <circle cx="150" cy="218" r="34" fill="#2dd4bf" />
      <circle cx="256" cy="176" r="38" fill="#f472b6" />
      <circle cx="362" cy="218" r="34" fill="#a78bfa" />
      <rect x="112" y="268" width="76" height="132" rx="34" fill="#2dd4bf" />
      <rect x="218" y="228" width="76" height="172" rx="34" fill="#f472b6" />
      <rect x="324" y="268" width="76" height="132" rx="34" fill="#a78bfa" />
      <rect x="132" y="300" width="36" height="14" rx="7" fill="#071521" opacity="0.55" />
      <rect x="238" y="268" width="36" height="14" rx="7" fill="#071521" opacity="0.55" />
      <rect x="344" y="300" width="36" height="14" rx="7" fill="#071521" opacity="0.55" />
    </svg>
  );
}

// ---- weather (Carlton, MN via Open-Meteo, no key) -----------------------
type WeatherData = {
  temp: number; code: number; isDay: boolean; wind: number;
  hi: number; lo: number;
  hours: { label: string; temp: number; code: number; isDay: boolean; precip: number | null }[];
  week: { label: string; date: string; hi: number; lo: number; code: number; precip: number | null; wind: number | null }[];
};
const weatherLabel = (code: number, isDay = true): string =>
  code === 0 ? (isDay ? 'Clear' : 'Clear night') : code <= 2 ? (isDay ? 'Mostly sunny' : 'Mostly clear') : code === 3 ? 'Cloudy'
  : code === 45 || code === 48 ? 'Foggy'
  : code >= 51 && code <= 57 ? 'Drizzle'
  : code >= 61 && code <= 67 ? 'Rain'
  : code >= 71 && code <= 77 ? 'Snow'
  : code >= 80 && code <= 82 ? 'Showers'
  : code === 85 || code === 86 ? 'Snow showers'
  : code >= 95 ? 'Thunderstorms' : '—';
// One consistent stroke-icon set (same weight/size everywhere) instead of
// mixed text glyphs that rendered differently per condition/platform.
function WeatherGlyph({ code, isDay = true }: { code: number; isDay?: boolean }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  const cloud = <path {...common} d="M7 18h9.5a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 6.6 12 3.5 3.5 0 0 0 7 18Z" />;
  let body: React.ReactNode;
  if (code === 0 && !isDay) body = <path {...common} d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" />;
  else if (code === 0) body = (<><circle {...common} cx="12" cy="12" r="4" /><path {...common} d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.5 4.5l1.8 1.8M17.7 17.7l1.8 1.8M19.5 4.5l-1.8 1.8M6.3 17.7l-1.8 1.8" /></>);
  else if (code <= 2) body = (<>{isDay
    ? <><circle {...common} cx="8" cy="8" r="3" /><path {...common} d="M8 2v1.6M2 8h1.6M3.8 3.8l1.1 1.1" /></>
    : <path {...common} d="M15.5 3.5a5.5 5.5 0 1 0 5 7.2 4.5 4.5 0 0 1-5-7.2Z" />}{cloud}</>);
  else if (code === 45 || code === 48) body = (<>{cloud}<path {...common} d="M5 21h14M8 24h8" transform="translate(0 -2.5)" /></>);
  else if ((code >= 71 && code <= 77) || code === 85 || code === 86) body = (<>{cloud}<path {...common} d="M8.5 20.5h.01M12 22h.01M15.5 20.5h.01" strokeWidth={2.6} /></>);
  else if (code >= 95) body = (<>{cloud}<path {...common} d="M12.5 18.5 10.8 22h3l-1.7 3" transform="translate(0 -3.5)" /></>);
  else if (code >= 51) body = (<>{cloud}<path {...common} d="M9 20l-.8 2M13 20l-.8 2M17 20l-.8 2" transform="translate(0 -1.5)" /></>);
  else body = cloud;
  return (<svg className="weather-glyph-svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false">{body}</svg>);
}

function WeatherPanel() {
  const [wx, setWx] = useState<WeatherData | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const url = 'https://api.open-meteo.com/v1/forecast?latitude=46.66&longitude=-92.52'
          + '&current=temperature_2m,weather_code,is_day,wind_speed_10m'
          + '&hourly=temperature_2m,weather_code,is_day,precipitation_probability'
          + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max'
          + '&temperature_unit=fahrenheit&wind_speed_unit=mph'
          + '&timezone=America%2FChicago&forecast_days=7';
        const res = await fetch(url);
        if (!res.ok) throw new Error(String(res.status));
        const d = await res.json();
        const nowIso: string = d.current.time;
        const startIdx = Math.max(0, (d.hourly.time as string[]).findIndex((t) => t >= nowIso));
        const hours = [0, 3, 6, 9].map((off) => {
          const i = Math.min(startIdx + off, d.hourly.time.length - 1);
          const label = new Date(d.hourly.time[i]).toLocaleTimeString('en-US', { hour: 'numeric' });
          return { label, temp: Math.round(d.hourly.temperature_2m[i]), code: d.hourly.weather_code[i], isDay: d.hourly.is_day?.[i] === 1, precip: d.hourly.precipitation_probability?.[i] ?? null };
        });
        const week = (d.daily.time as string[]).map((date: string, i: number) => ({
          label: i === 0 ? 'Today' : new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long' }),
          date: new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
          hi: Math.round(d.daily.temperature_2m_max[i]), lo: Math.round(d.daily.temperature_2m_min[i]),
          code: d.daily.weather_code[i],
          precip: d.daily.precipitation_probability_max?.[i] ?? null,
          wind: d.daily.wind_speed_10m_max?.[i] != null ? Math.round(d.daily.wind_speed_10m_max[i]) : null,
        }));
        if (!alive) return;
        setWx({
          temp: Math.round(d.current.temperature_2m), code: d.current.weather_code,
          isDay: d.current.is_day === 1, wind: Math.round(d.current.wind_speed_10m),
          hi: Math.round(d.daily.temperature_2m_max[0]), lo: Math.round(d.daily.temperature_2m_min[0]),
          hours, week,
        });
        setFailed(false);
      } catch { if (alive) setFailed(true); }
    };
    load();
    const t = setInterval(load, 30 * 60 * 1000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  useEffect(() => {
    if (!open) return;
    document.body.classList.add('modal-open');
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => { document.body.classList.remove('modal-open'); window.removeEventListener('keydown', onKey); };
  }, [open]);
  if (!wx) return failed ? null : <div className="weather-panel weather-loading" aria-hidden="true" />;
  return (
    <>
    <button type="button" className="weather-panel weather-button" aria-haspopup="dialog"
      aria-label={`Carlton weather: ${wx.temp} degrees, ${weatherLabel(wx.code, wx.isDay)}. Open weekly forecast`}
      title="Weekly forecast" onClick={() => setOpen(true)}>
      <div className="weather-now">
        <span className="weather-glyph" aria-hidden="true"><WeatherGlyph code={wx.code} isDay={wx.isDay} /></span>
        <span className="weather-temp">{wx.temp}°</span>
        <span className="weather-meta">
          <strong>Carlton</strong>
          <span>{weatherLabel(wx.code, wx.isDay)} · H {wx.hi}° L {wx.lo}°</span>
        </span>
      </div>
    </button>
    {open && (
      <div className="modal-backdrop" onClick={() => setOpen(false)}>
        <div className="modal weather-modal" role="dialog" aria-modal="true" aria-label="Weekly weather, Carlton"
          onClick={(e) => e.stopPropagation()}>
          <div className="modal-header">
            <h2><WeatherGlyph code={wx.code} isDay={wx.isDay} /> Carlton — {wx.temp}° {weatherLabel(wx.code, wx.isDay)} · Wind {wx.wind} mph</h2>
            <button type="button" className="modal-close" aria-label="Close" title="Close"
              onClick={() => setOpen(false)}>×</button>
          </div>
          <div className="modal-body">
            <div className="weather-week">
              {wx.week.map((d) => (
                <div key={d.date + d.label} className="weather-week-row">
                  <span className="weather-week-day"><strong>{d.label}</strong><small>{d.date}</small></span>
                  <span className="weather-week-cond"><span aria-hidden="true"><WeatherGlyph code={d.code} /></span> {weatherLabel(d.code)}</span>
                  <span className="weather-week-temps"><strong>{d.hi}°</strong> / {d.lo}°</span>
                  <span className="weather-week-meta">{d.precip != null ? `💧 ${d.precip}%` : ''}</span>
                  <span className="weather-week-meta">{d.wind != null ? `Max wind ${d.wind} mph` : ''}</span>
                </div>
              ))}
            </div>
            <h3 className="weather-hours-title">Next hours</h3>
            <div className="weather-modal-hours">
              {wx.hours.map((h) => (
                <span key={h.label} className="weather-slot">
                  <span className="weather-slot-label">{h.label}</span><span aria-hidden="true"><WeatherGlyph code={h.code} isDay={h.isDay} /></span>
                  <strong>{h.temp}°</strong>
                  {h.precip != null && <small>💧{h.precip}%</small>}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
    )}
    </>
  );
}

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export default function App() {
  const now = useClock();
  const today = todayInZone(TIMEZONE, now);
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [comments, setComments] = useState<BoardComment[]>([]);
  const [postingAs, setPostingAs] = useState<string>(() => localStorage.getItem('fb-posting-as') ?? '');
  // Header "Show:" filter — independent of posting-as. 'all' or a member id.
  const [showFilter, setShowFilter] = useState<string>(() => localStorage.getItem('fb-show-filter') ?? 'all');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [standalone, setStandalone] = useState(isStandalone);
  const [wallControls, setWallControls] = useState(showWallControls);
  // Wake lock: keep the wall tablet's screen on while the board is open.
  // Default on, toggle persists per device.
  const [wakeEnabled, setWakeEnabled] = useState(() => localStorage.getItem('fb-wake-lock') !== '0');
  const [wakeStatus, setWakeStatus] = useState<'active' | 'unsupported' | 'denied' | 'off'>('off');
  const [showIosHint, setShowIosHint] = useState(
    () => isIOS() && !isStandalone() && localStorage.getItem('fb-ios-hint-dismissed') !== '1',
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<Item | 'new' | null>(null);
  const [dragOver, setDragOver] = useState<ItemStatus | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [prioritySupported, setPrioritySupported] = useState(false);
  const [assigneeGroupSupported, setAssigneeGroupSupported] = useState(false);
  const [repeatSupported, setRepeatSupported] = useState(false);
  const [repeatWeekdaysSupported, setRepeatWeekdaysSupported] = useState(false);
  const [showReminderSupported, setShowReminderSupported] = useState(false);
  // Internal calendar (migration-calendar.sql). Until it runs, the
  // Calendar view explains the one setup step; the board is untouched.
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [calEvents, setCalEvents] = useState<CalendarEvent[]>([]);
  const [calSync, setCalSync] = useState<CalendarSync | null>(null);
  const [calSupported, setCalSupported] = useState<boolean | null>(null);
  const [updateBuildId, setUpdateBuildId] = useState<string | null>(null);
  // Mouse: drag after 8px so a plain click still opens the tile.
  // Touch: press-and-hold 250ms to pick up (tablet). On phone widths
  // (<=900px, where columns swipe sideways) touch drag is OFF entirely:
  // dnd-kit's TouchSensor preventDefaults touchmove, so a swipe starting
  // on a card never scrolled the board (Jesse, v1.5). Tap opens the task;
  // the Status dropdown in the modal moves it. Phone landscape can clear
  // 900px wide, so it matches the landscape CSS breakpoint too.
  const phoneQuery =
    '(max-width: 900px), (orientation: landscape) and (max-width: 950px) and (max-height: 500px)';
  const [phoneWidth, setPhoneWidth] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(phoneQuery).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(phoneQuery);
    const onChange = () => setPhoneWidth(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const mouseSensor = useSensor(MouseSensor, { activationConstraint: { distance: 8 } });
  const touchSensor = useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } });
  const sensors = useSensors(...(phoneWidth ? [mouseSensor] : [mouseSensor, touchSensor]));

  // ---- auth -------------------------------------------------------------
  useEffect(() => {
    if (!supabase) { setAuthReady(true); return; }
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthReady(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  const loadBoard = useCallback(async (hid: string) => {
    if (!supabase) return;
    const [m, i, c] = await Promise.all([
      supabase.from('members').select('*').eq('household_id', hid).order('created_at'),
      supabase.from('items').select('*').eq('household_id', hid).order('sort_order'),
      supabase.from('comments').select('*').eq('household_id', hid).order('created_at'),
    ]);
    if (m.error || i.error || c.error) {
      setError((m.error ?? i.error ?? c.error)!.message);
      return;
    }
    // Priority column arrives via supabase/migration-priority.sql; probe so
    // the board keeps working (and never sends the field) before it runs.
    const probe = await supabase.from('items').select('priority').limit(1);
    setPrioritySupported(!probe.error);
    // Same probe for combo assignees (migration-assignee-groups.sql):
    // before it runs, combo options stay disabled and the field is
    // never sent; Mom or Dad still works via the legacy null encoding.
    const groupProbe = await supabase.from('items').select('assignee_group').limit(1);
    setAssigneeGroupSupported(!groupProbe.error);
    const repeatProbe = await supabase.from('items').select('repeat_type').limit(1);
    setRepeatSupported(!repeatProbe.error);
    // Multi-day weekly (migration-repeat-weekdays.sql): before it runs,
    // only the first selected day is saved (repeat_weekday fallback).
    const weekdaysProbe = await supabase.from('items').select('repeat_weekdays').limit(1);
    setRepeatWeekdaysSupported(!weekdaysProbe.error);
    // Show-reminder checkbox (migration-show-reminder.sql): before it
    // runs the field is never sent and every task reminds (default on).
    const reminderProbe = await supabase.from('items').select('show_reminder').limit(1);
    setShowReminderSupported(!reminderProbe.error);
    setMembers(m.data as Member[]);
    setItems(i.data as Item[]);
    setComments(c.data as BoardComment[]);
  }, []);

  const loadCalendar = useCallback(async (hid: string) => {
    if (!supabase) return;
    const [ev, sy] = await Promise.all([
      supabase.from('calendar_events').select('*').eq('household_id', hid).order('start_at'),
      supabase.from('calendar_sync').select('*').eq('household_id', hid).maybeSingle(),
    ]);
    if (ev.error || sy.error) { setCalSupported(false); return; }
    setCalSupported(true);
    setCalEvents(ev.data as CalendarEvent[]);
    setCalSync((sy.data as CalendarSync | null) ?? null);
  }, []);

  // Find this login's household, then load + subscribe.
  useEffect(() => {
    if (!supabase || !session) { setHouseholdId(null); return; }
    let cancelled = false;
    (async () => {
      setLoading(true);
      const { data, error: e } = await supabase
        .from('household_members')
        .select('household_id, member_id')
        .eq('user_id', session.user.id)
        .limit(1)
        .maybeSingle();
      if (cancelled) return;
      if (e) { setError(e.message); setLoading(false); return; }
      if (!data) {
        setError('This login is not linked to a household yet. Run the CLAIM block in supabase/schema.sql.');
        setLoading(false);
        return;
      }
      setHouseholdId(data.household_id);
      if (!localStorage.getItem('fb-posting-as')) setPostingAs(data.member_id);
      await Promise.all([loadBoard(data.household_id), loadCalendar(data.household_id)]);
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [session, loadBoard, loadCalendar]);

  useEffect(() => {
    if (!supabase || !householdId) return;
    const client = supabase;
    const channel = client
      .channel(`board-${householdId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'items', filter: `household_id=eq.${householdId}` },
        () => loadBoard(householdId))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'comments', filter: `household_id=eq.${householdId}` },
        () => loadBoard(householdId))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'calendar_events', filter: `household_id=eq.${householdId}` },
        () => loadCalendar(householdId))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'calendar_sync', filter: `household_id=eq.${householdId}` },
        () => loadCalendar(householdId))
      .subscribe();
    return () => { client.removeChannel(channel); };
  }, [householdId, loadBoard, loadCalendar]);

  // Check for a newer build on load, every 60 seconds, and whenever the
  // app comes back to the foreground (wall tablet waking / reopening).
  // version.json is fetched cache-busted + no-store; GitHub Pages CDN
  // propagation (~1-2 min after a deploy) is the remaining lag.
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const res = await fetch(`${import.meta.env.BASE_URL}version.json?t=${Date.now()}`, { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as { buildId?: string };
        if (cancelled || !data.buildId) return;
        if (data.buildId === BUNDLED_BUILD_ID) {
          sessionStorage.removeItem('fb-update-tried');
          setUpdateBuildId(null);
        } else {
          setUpdateBuildId(data.buildId);
        }
      } catch { /* offline / dev server without version.json: stay quiet */ }
    };
    check();
    const t = setInterval(check, 60 * 1000);
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    window.addEventListener('online', check);
    return () => {
      cancelled = true;
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('online', check);
    };
  }, []);

  // Newer build + nobody mid-edit: reload automatically (the wall tablet
  // should never sit on a stale build). GitHub Pages' CDN can serve the
  // old index.html for a bit after version.json flips, so a reload that
  // lands on the old shell retries with backoff (max 5 tries per build,
  // >=20s apart) instead of giving up after one attempt — that one-shot
  // guard was why updates took a few manual refreshes. After 5 tries the
  // banner below takes over.
  useEffect(() => {
    if (!updateBuildId || editing || calendarOpen) return;
    let tried: { id: string; count: number; at: number } | null = null;
    try { tried = JSON.parse(sessionStorage.getItem('fb-update-tried') ?? 'null'); } catch { /* legacy plain-string value */ }
    if (tried?.id === updateBuildId) {
      if (tried.count >= 5) return;
      const wait = Math.max(0, 20_000 - (Date.now() - tried.at));
      const timer = setTimeout(() => {
        sessionStorage.setItem('fb-update-tried', JSON.stringify({ id: updateBuildId, count: tried!.count + 1, at: Date.now() }));
        hardRefresh();
      }, wait);
      return () => clearTimeout(timer);
    }
    sessionStorage.setItem('fb-update-tried', JSON.stringify({ id: updateBuildId, count: 1, at: Date.now() }));
    hardRefresh();
  }, [updateBuildId, editing, calendarOpen]);

  useEffect(() => { if (postingAs) localStorage.setItem('fb-posting-as', postingAs); }, [postingAs]);
  useEffect(() => { localStorage.setItem('fb-show-filter', showFilter); }, [showFilter]);
  useEffect(() => { localStorage.removeItem('fb-wall'); }, []);

  // Calendar opens as a modal over the board, like a task: backdrop
  // click / Esc / x closes it, board stays put behind it.
  useEffect(() => {
    if (!calendarOpen) return;
    document.body.classList.add('modal-open');
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setCalendarOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.classList.remove('modal-open');
      window.removeEventListener('keydown', onKey);
    };
  }, [calendarOpen]);

  // Track fullscreen so the button label flips to Exit.
  useEffect(() => {
    const onChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  // Wall controls follow display mode / form factor live (installing
  // the PWA, rotating the tablet, entering full screen).
  useEffect(() => {
    const update = () => { setStandalone(isStandalone()); setWallControls(showWallControls()); };
    const queries = [
      '(display-mode: standalone)', '(display-mode: fullscreen)', '(pointer: coarse)',
    ].map((q) => window.matchMedia(q));
    queries.forEach((mq) => mq.addEventListener?.('change', update));
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    return () => {
      queries.forEach((mq) => mq.removeEventListener?.('change', update));
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
    };
  }, []);

  // Keep the wall tablet awake while the board is open. Tablet only:
  // desktop/phone never request a wake lock (their toggle is hidden).
  // The lock auto-releases when the page hides, so re-acquire on
  // visibilitychange. iPadOS Safari supports navigator.wakeLock in recent
  // versions; where unsupported we say so in the header toggle title and
  // the fallback is iPad Settings -> Display & Brightness -> Auto-Lock.
  useEffect(() => { localStorage.setItem('fb-wake-lock', wakeEnabled ? '1' : '0'); }, [wakeEnabled]);
  useEffect(() => {
    if (!wallControls || !wakeEnabled) { setWakeStatus('off'); return; }
    type WakeLockSentinel = { release: () => Promise<void>; addEventListener?: (t: string, fn: () => void) => void };
    const wakeLock = (navigator as { wakeLock?: { request: (t: string) => Promise<WakeLockSentinel> } }).wakeLock;
    if (!wakeLock) { setWakeStatus('unsupported'); return; }
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        lock = await wakeLock.request('screen');
        if (cancelled) { lock.release().catch(() => {}); return; }
        setWakeStatus('active');
        lock.addEventListener?.('release', () => { if (!cancelled) setWakeStatus('off'); });
      } catch { if (!cancelled) setWakeStatus('denied'); }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') acquire(); };
    acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      lock?.release().catch(() => {});
    };
  }, [wakeEnabled, wallControls]);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
      else (document.documentElement as { webkitRequestFullscreen?: () => void }).webkitRequestFullscreen?.();
    } catch { /* iOS Safari: Add to Home Screen is the route */ }
  };

  const memberById = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  // 'Wall Tablet' and 'Muse' are logins, not family members to post
  // as: never offer them in the posting-as picker, Post as dropdown,
  // or assignee select. Muse authors via API; memberById (all members)
  // still resolves its name/color on comments.
  const people = useMemo(
    () => members.filter((m) =>
      m.id !== '55555555-5555-5555-5555-555555555555' && m.display_name !== 'Wall Tablet' &&
      m.id !== '66666666-6666-6666-6666-666666666666' && m.display_name !== 'Muse'),
    [members],
  );
  useEffect(() => {
    // Wall-tablet login (or stale posting-as): default to the first person.
    if (people.length && !people.some((m) => m.id === postingAs)) setPostingAs(people[0].id);
  }, [people, postingAs]);
  useEffect(() => {
    // Stale filter (member gone): fall back to showing everyone.
    if (people.length && showFilter !== 'all' && !people.some((m) => m.id === showFilter)) setShowFilter('all');
  }, [people, showFilter]);
  // Task numbers: the stored task_number when the migration has run,
  // otherwise derived from creation order (oldest = #1).
  const taskNumbers = useMemo(() => {
    const map = new Map<string, number>();
    [...items]
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
      .forEach((item, idx) => map.set(item.id, item.task_number ?? idx + 1));
    return map;
  }, [items]);
  const commentCount = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of comments) map.set(c.item_id, (map.get(c.item_id) ?? 0) + 1);
    return map;
  }, [comments]);

  // ---- mutations ----------------------------------------------------------
  const fail = (e: { message: string } | null) => { if (e) setError(e.message); };

  const moveItem = async (item: Item, status: ItemStatus) => {
    if (!supabase || !householdId) return;
    setError(null);
    if (isRecurring(item) && status === 'done') {
      const patch = completionPatch(item, today);
      const { alreadyCounted, ...fields } = patch;
      fail((await supabase.from('items').update(fields).eq('id', item.id)).error);
      if (!alreadyCounted) {
        fail((await supabase.from('completions').upsert(
          { item_id: item.id, household_id: householdId, member_id: postingAs || null, completed_on: today },
          { onConflict: 'item_id,completed_on' },
        )).error);
      }
    } else if (isRecurring(item) && item.status === 'done' && status !== 'done') {
      const patch = reopenPatch(item, today);
      const { undoCounted, ...fields } = patch;
      fail((await supabase.from('items').update({ ...fields, status }).eq('id', item.id)).error);
      if (undoCounted) {
        fail((await supabase.from('completions').delete()
          .eq('item_id', item.id).eq('completed_on', today)).error);
      }
    } else {
      fail((await supabase.from('items').update({ status }).eq('id', item.id)).error);
    }
    loadBoard(householdId);
  };

  const saveItem = async (draftIn: Partial<Item> & { title: string }) => {
    if (!supabase || !householdId) return;
    setError(null);
    const draft = { ...draftIn };
    if (!prioritySupported) delete draft.priority;
    if (!assigneeGroupSupported) delete draft.assignee_group;
    if (!repeatSupported) { delete draft.repeat_type; delete draft.repeat_weekday; delete draft.repeat_weekdays; delete draft.repeat_monthday; }
    else if (!repeatWeekdaysSupported) delete draft.repeat_weekdays;
    if (!showReminderSupported) delete draft.show_reminder;
    const friendly = (e: { message: string } | null) => {
      if (!e) return false;
      setError(draft.assignee_group === 'everyone' && /assignee_group|check/i.test(e.message)
        ? 'Everyone needs the everyone migration run in Supabase first (supabase/migration-everyone.sql). Your task was not saved yet.'
        : draft.category === 'homework' && /category|check/i.test(e.message)
          ? 'Homework type needs the homework migration run in Supabase first (supabase/migration-homework.sql). Your task was not saved yet.'
          : e.message);
      return true;
    };
    if (editing && editing !== 'new') {
      const { status: nextStatus, ...fields } = draft;
      if (friendly((await supabase.from('items').update(fields).eq('id', editing.id)).error)) return;
      setEditing(null);
      if (nextStatus && nextStatus !== effectiveStatus(editing, today)) {
        await moveItem({ ...editing, ...fields }, nextStatus);
        return;
      }
    } else {
      if (friendly((await supabase.from('items').insert({
        ...draft,
        household_id: householdId,
        created_by_member_id: postingAs || null,
        sort_order: Date.now() / 1000,
      })).error)) return;
    }
    setEditing(null);
    loadBoard(householdId);
  };

  const deleteItem = async (item: Item) => {
    if (!supabase || !householdId) return;
    if (!window.confirm(`Delete "${item.title}"?`)) return;
    fail((await supabase.from('items').delete().eq('id', item.id)).error);
    setEditing(null);
    loadBoard(householdId);
  };

  const addComment = async (item: Item, body: string, parentId: string | null) => {
    if (!supabase || !householdId || !body.trim()) return;
    fail((await supabase.from('comments').insert({
      item_id: item.id,
      household_id: householdId,
      author_member_id: postingAs || null,
      parent_id: parentId,
      body: body.trim(),
    })).error);
    loadBoard(householdId);
  };

  // Post a question comment, move the task to Questions, and assign it
  // to whoever the question is for (single member or combo group).
  const askQuestion = async (item: Item, body: string, questionFor: string) => {
    if (!supabase || !householdId || !body.trim()) return;
    const label = questionFor.startsWith('member:')
      ? memberById.get(questionFor.slice(7))?.display_name ?? 'Someone'
      : ASSIGNEE_GROUPS.find((g) => g.id === questionFor.slice(6))?.label ?? 'Mom or Dad';
    fail((await supabase.from('comments').insert({
      item_id: item.id,
      household_id: householdId,
      author_member_id: postingAs || null,
      parent_id: null,
      body: `[Question for ${label}] ${body.trim()}`,
    })).error);
    const patch: Partial<Item> = {
      status: 'question',
      assignee_member_id: questionFor.startsWith('member:') ? questionFor.slice(7) : null,
    };
    if (assigneeGroupSupported) {
      patch.assignee_group = questionFor.startsWith('group:')
        ? (questionFor.slice(6) as AssigneeGroup) : null;
    }
    fail((await supabase.from('items').update(patch).eq('id', item.id)).error);
    setEditing(null);
    loadBoard(householdId);
  };

  // Returns an error message, or null on success. Confirmation is inline in
  // the modal (window.confirm can be suppressed / missed, and the page-level
  // error banner renders behind the modal backdrop — both read as "nothing
  // happened" when Jesse tried the old x button).
  const deleteComment = async (comment: BoardComment): Promise<string | null> => {
    if (!supabase || !householdId) return 'Not connected — reload the board and try again.';
    const { error: e, count } = await supabase
      .from('comments').delete({ count: 'exact' }).eq('id', comment.id);
    if (e) return e.message;
    if (!count) return 'Nothing was deleted — the comment may already be gone. Reload the board.';
    loadBoard(householdId);
    return null;
  };

  // ---- calendar mutations ---------------------------------------------------
  // Sync button: instant via Apps Script web app (runs on Jesse's Google
  // account, token-free). Stamp sync_request first as fallback — if the
  // script call fails, Muse's daily push still picks the request up.
  // Success clears the stamp server-side; realtime updates last synced.
  const requestSync = async () => {
    if (!supabase || !householdId) return;
    const { error: e } = await supabase.from('calendar_sync').upsert({
      household_id: householdId,
      sync_requested_at: new Date().toISOString(),
      sync_requested_by_member_id: postingAs || null,
    }, { onConflict: 'household_id' });
    if (e) { setError(e.message); return; }
    loadCalendar(householdId);
    try {
      await fetch(APPS_SCRIPT_SYNC_URL, { method: 'GET', mode: 'no-cors' });
    } catch { /* fallback stamp remains for daily push */ }
    loadCalendar(householdId);
  };

  const addLocalEvent = async (draft: {
    title: string; date: string; startTime: string; endTime: string;
    allDay: boolean; location: string; description: string;
  }): Promise<string | null> => {
    if (!supabase || !householdId) return 'Not connected.';
    // All-day: noon UTC on the date, end exclusive next day.
    // Timed: interpret wall time in America/Chicago via offset probe.
    const start = draft.allDay
      ? new Date(`${draft.date}T12:00:00Z`)
      : chicagoWallToDate(draft.date, draft.startTime);
    const end = draft.allDay
      ? new Date(start.getTime() + 24 * 60 * 60 * 1000)
      : chicagoWallToDate(draft.date, draft.endTime || draft.startTime);
    if (end < start) return 'End time is before start time.';
    const { error: e } = await supabase.from('calendar_events').insert({
      household_id: householdId,
      google_event_id: `local:${crypto.randomUUID()}`,
      title: draft.title.trim(),
      start_at: start.toISOString(),
      end_at: end.toISOString(),
      all_day: draft.allDay,
      location: draft.location.trim(),
      description: draft.description.trim(),
      source: 'local',
    });
    if (e) return e.message;
    loadCalendar(householdId);
    return null;
  };

  const deleteLocalEvent = async (ev: CalendarEvent): Promise<string | null> => {
    if (!supabase || !householdId) return 'Not connected.';
    const { error: e } = await supabase.from('calendar_events')
      .delete().eq('id', ev.id).eq('source', 'local');
    if (e) return e.message;
    loadCalendar(householdId);
    return null;
  };

  // ---- screens ------------------------------------------------------------
  const dateLabel = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: TIMEZONE });
  const timeLabel = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TIMEZONE });

  if (!isConfigured) {
    return (
      <div className="shell">
        <Header dateLabel={dateLabel} timeLabel={timeLabel} />
        <div className="center-card">
          <h2>One setup step left</h2>
          <p>
            Paste the Supabase <strong>anon public</strong> key into <code>src/config.ts</code>{' '}
            (dashboard → Project Settings → API). It's public by design — Row Level
            Security is the lock. Then the login screen appears here.
          </p>
        </div>
      </div>
    );
  }

  if (!authReady) return <div className="shell"><Header dateLabel={dateLabel} timeLabel={timeLabel} /><p className="muted center">Loading…</p></div>;
  if (!session) return <Login dateLabel={dateLabel} timeLabel={timeLabel} />;

  const assigneeLabel = (item: Item) =>
    item.assignee_member_id
      ? memberById.get(item.assignee_member_id)?.display_name ?? 'Someone'
      : groupOf(item)?.label ?? 'Mom or Dad';
  // Overdue + due today/tomorrow (household dates), not done, regardless
  // of the Show filter. Overdue first (oldest first), then today, then
  // tomorrow; priority, then task number inside each group.
  const tomorrow = addDays(today, 1);
  const dueRank = (i: Item) => (!i.due_date || i.due_date > tomorrow ? 3
    : i.due_date < today ? 0 : i.due_date === today ? 1 : 2);
  const dueSoon = items
    .filter((i) => dueRank(i) < 3
      && i.show_reminder !== false
      && effectiveStatus(i, today) !== 'done')
    .sort((a, b) =>
      dueRank(a) - dueRank(b) ||
      String(a.due_date).localeCompare(String(b.due_date)) ||
      (PRIORITY_RANK[a.priority ?? 'medium'] - PRIORITY_RANK[b.priority ?? 'medium']) ||
      ((taskNumbers.get(a.id) ?? 0) - (taskNumbers.get(b.id) ?? 0)));

  const filterMember = people.find((m) => m.id === showFilter) ?? null;
  const matchesFilter = (item: Item) => {
    if (!filterMember) return true;
    if (item.assignee_member_id) return item.assignee_member_id === filterMember.id;
    // Combo groups (and legacy null = Mom or Dad) match either person in them.
    return groupOf(item)?.people.includes(filterMember.display_name) ?? false;
  };
  const byColumn = (status: ItemStatus) =>
    items
      .filter((i) => effectiveStatus(i, today) === status && matchesFilter(i))
      .sort((a, b) =>
        (PRIORITY_RANK[a.priority ?? 'medium'] - PRIORITY_RANK[b.priority ?? 'medium']) ||
        (a.sort_order - b.sort_order));

  const showFilterRow = (
        <div className="posting" role="group" aria-label="Show tasks for">
          <span className="posting-label">Show:</span>
          <button
            type="button"
            className={`chip${showFilter === 'all' ? ' chip-active' : ''}`}
            aria-pressed={showFilter === 'all'}
            onClick={() => setShowFilter('all')}
          >
            All
          </button>
          {people.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`chip${showFilter === m.id ? ' chip-active' : ''}`}
              aria-pressed={showFilter === m.id}
              onClick={() => setShowFilter(m.id)}
            >
              <span className="avatar" style={{ background: m.color }} aria-hidden="true">{m.display_name[0]}</span>
              {m.display_name}
            </button>
          ))}
        </div>
  );

  return (
    <div className="shell">
      <header className="header">
        <div className="header-row header-row-top">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true"><BrandMark /></div>
          <div>
            <h1>Family Board</h1>
            <p>One board. Zero forgotten.</p>
          </div>
        </div>
        <button
          type="button"
          className="clock clock-button"
          aria-haspopup="dialog"
          aria-label={`Open calendar — ${dateLabel}, ${timeLabel}`}
          title="Open calendar"
          onClick={() => setCalendarOpen(true)}
        >
          <span className="clock-date">{dateLabel}</span>
          <span className="clock-time">{timeLabel}</span>
        </button>
        <WeatherPanel />
        </div>
      </header>

      {showIosHint && (
        <div className="ios-hint" role="note">
          <span>
            For true full screen on this iPad: tap <strong>Share</strong> →{' '}
            <strong>Add to Home Screen</strong>, then open Family Board from the
            new icon — no Safari bars, stays signed in.
          </span>
          <button
            type="button"
            className="ghost-button small"
            onClick={() => { localStorage.setItem('fb-ios-hint-dismissed', '1'); setShowIosHint(false); }}
          >
            Got it
          </button>
        </div>
      )}
      {updateBuildId && (editing || sessionStorage.getItem('fb-update-tried') === updateBuildId) && (
        <div className="update-banner" role="note">
          <span>A newer version of the board is available.</span>
          <button type="button" className="add-button small" onClick={hardRefresh}>
            Tap to refresh
          </button>
        </div>
      )}
      {error && <div className="error-banner" role="alert">{error}</div>}
      {loading && <p className="muted center">Loading the board…</p>}

      {dueSoon.length > 0 && (
        <div className={`due-banner${dueSoon.some((i) => i.due_date && i.due_date <= today) ? ' due-banner-urgent' : ''}`}
          role="note" aria-label="Overdue and due-soon tasks">
          <span className="due-banner-icon" aria-hidden="true">⏰</span>
          {dueSoon.map((item, idx) => (
            <span key={item.id} className="due-banner-item">
              {idx > 0 && <span className="due-banner-sep" aria-hidden="true">·</span>}
              <button
                type="button"
                className={`due-banner-link${item.due_date && item.due_date < today ? ' due-overdue' : item.due_date === today ? ' due-today' : ' due-tomorrow'}`}
                onClick={() => setEditing(item)}
              >
                {assigneeLabel(item)} — task #{taskNumbers.get(item.id)}{' '}
                {item.due_date && item.due_date < today
                  ? `overdue (was due ${item.due_date})`
                  : `due ${item.due_date === today ? 'today' : 'tomorrow'}`}
              </button>
            </span>
          ))}
        </div>
      )}

      <>
      <div className="add-task-row">
        <button type="button" className="add-button add-task-button" onClick={() => setEditing('new')}>
          + Add task
        </button>
        {showFilterRow}
      </div>

      <DndContext
        sensors={sensors}
        onDragStart={(e: DragStartEvent) => setActiveId(String(e.active.id))}
        onDragOver={(e: DragOverEvent) => setDragOver((e.over?.id as ItemStatus) ?? null)}
        onDragCancel={() => { setActiveId(null); setDragOver(null); }}
        onDragEnd={(e: DragEndEvent) => {
          setActiveId(null);
          setDragOver(null);
          const target = e.over?.id as ItemStatus | undefined;
          const item = items.find((i) => i.id === e.active.id);
          if (item && target && effectiveStatus(item, today) !== target) moveItem(item, target);
        }}
      >
      <main className="board">
        {COLUMNS.map((col) => {
          const colItems = byColumn(col.id);
          return (
            <DroppableColumn
              key={col.id}
              id={col.id}
              label={col.label}
              accent={col.accent}
              isOver={dragOver === col.id}
            >
              <h2 className="column-title">
                <span className="column-dot" style={{ background: col.accent }} />
                {col.label}
                <span className="column-count">{colItems.length}</span>
              </h2>
              <div className="column-body">
              {colItems.length === 0 && (
                <div className="column-empty">
                  {filterMember ? `No tasks for ${filterMember.display_name} here` : 'Nothing here yet'}
                </div>
              )}
              {colItems.map((item) => {
                const assignee = item.assignee_member_id ? memberById.get(item.assignee_member_id) : null;
                const group = assignee ? null : groupOf(item);
                const groupColors = group?.people.map(
                  (name) => people.find((m) => m.display_name === name)?.color ?? FALLBACK_COLORS[name],
                );
                const count = commentCount.get(item.id) ?? 0;
                const overdue = !!item.due_date && item.due_date < today && col.id !== 'done';
                return (
                  <DraggableCard key={item.id} item={item} done={col.id === 'done'} overdue={overdue} dragDisabled={phoneWidth} onOpen={() => setEditing(item)}>
                    <div className="card-title">
                      <span className="task-number">#{taskNumbers.get(item.id)}</span>{' '}
                      {item.title}
                    </div>
                    {item.notes && <p className="card-notes">{item.notes}</p>}
                    <div className="card-meta">
                      {assignee ? (
                        <span className="pill pill-assignee" style={{
                          background: `${assignee.color}33`,
                          borderColor: assignee.color,
                          color: assignee.color,
                        }}>
                          <span className="pill-avatar" style={{ background: assignee.color }} aria-hidden="true">{assignee.display_name[0]}</span>
                          {assignee.display_name}
                        </span>
                      ) : group && groupColors ? (
                        <span className="pill pill-assignee pill-combo" style={{
                          background: `linear-gradient(90deg, ${groupColors.map((c) => `${c}57`).join(', ')})`,
                          borderColor: groupColors[0],
                          boxShadow: `inset 0 0 0 1px ${groupColors[groupColors.length - 1]}59`,
                        }}>
                          <span className="pill-avatar" aria-hidden="true" style={{
                            background: `linear-gradient(90deg, ${groupColors.map((c, i) => `${c} ${(i * 100) / groupColors.length}% ${((i + 1) * 100) / groupColors.length}%`).join(', ')})`,
                          }} />
                          {group.label}
                        </span>
                      ) : null}
                      {item.category === 'chore' && <span className="pill pill-chore">Chore</span>}
                      {item.category === 'homework' && <span className="pill pill-homework">📚 Homework</span>}
                      {item.priority && item.priority !== 'medium' && (
                        <span className={`pill pill-priority-${item.priority}`}>
                          {PRIORITIES.find((p) => p.id === item.priority)?.label}
                        </span>
                      )}
                      {overdue
                        ? <span className="pill pill-overdue">⚠ Overdue · was due {item.due_date}</span>
                        : item.due_date && <span className="pill">Due {item.due_date}</span>}
                      {isRecurring(item) && (
                        <span className="pill pill-streak">
                          🔥 {item.streak} · {repeatLabel(item)}
                          {isDoneToday(item, today) && item.due_date ? ` · back ${item.due_date}` : ''}
                        </span>
                      )}
                      {count > 0 && <span className="pill">💬 {count}</span>}
                    </div>
                  </DraggableCard>
                );
              })}
              </div>
            </DroppableColumn>
          );
        })}
      </main>
      <DragOverlay dropAnimation={null}>
        {activeId ? (
          <div className="card card-ghost">
            <div className="card-title">{items.find((i) => i.id === activeId)?.title}</div>
          </div>
        ) : null}
      </DragOverlay>
      </DndContext>
      </>

      <footer className="footer">
        <span className="footer-signed-in">
          Signed in as {session.user.email} · updates live
          <span className="footer-version" title="Build version — if this doesn't match the latest, hit Refresh">
            {' '}· {BUNDLED_BUILD_VERSION}
          </span>
        </span>
        {wallControls && (
          <div className="wall-controls">
          <button
            type="button"
            className="ghost-button"
            aria-pressed={wakeEnabled}
            title={
              wakeStatus === 'unsupported'
                ? 'Wake lock not supported in this browser — set iPad Settings → Display & Brightness → Auto-Lock to Never (while plugged in) to keep the screen on'
                : wakeStatus === 'denied'
                  ? 'Wake lock was denied — check battery saver settings, or set Auto-Lock to Never while plugged in'
                  : 'Keep this screen on while the board is open'
            }
            onClick={() => setWakeEnabled(!wakeEnabled)}
          >
            <span className={`wake-dot${wakeStatus === 'active' ? ' wake-dot-on' : ''}`} aria-hidden="true" />
            Stay awake{wakeStatus === 'unsupported' ? ' (unsupported)' : wakeEnabled ? ': on' : ': off'}
          </button>
          {fullscreenSupported() && !standalone && (
            <button type="button" className="ghost-button" onClick={toggleFullscreen}>
              {isFullscreen ? 'Exit full screen' : 'Full screen'}
            </button>
          )}
          <button
            type="button"
            className="ghost-button"
            title="Reload the board and pick up the latest version"
            onClick={hardRefresh}
          >
            ↻ Refresh
          </button>
          </div>
        )}
        <button
          type="button"
          className="sign-out-button"
          onClick={() => supabase?.auth.signOut()}
        >
          Sign out
        </button>
      </footer>

      {calendarOpen && (
        <div className="modal-backdrop" onClick={() => setCalendarOpen(false)}>
          <div className="modal calendar-modal" role="dialog" aria-modal="true" aria-label="Calendar"
            onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>📅 Calendar</h2>
              <button type="button" className="modal-close" aria-label="Close" title="Close"
                onClick={() => setCalendarOpen(false)}>×</button>
            </div>
            <div className="modal-body calendar-modal-body">
              <CalendarView
                events={calEvents}
                sync={calSync}
                supported={calSupported}
                today={today}
                onSync={requestSync}
                onAdd={addLocalEvent}
                onDelete={deleteLocalEvent}
              />
            </div>
          </div>
        </div>
      )}

      {editing && (
        <ItemModal
          item={editing === 'new' ? null : editing}
          members={people}
          comments={editing === 'new' ? [] : comments.filter((c) => c.item_id === editing.id)}
          memberById={memberById}
          onClose={() => setEditing(null)}
          onSave={saveItem}
          onDelete={editing === 'new' ? undefined : () => deleteItem(editing)}
          onComment={editing === 'new' ? undefined : (body, parentId) => addComment(editing, body, parentId)}
          onQuestion={editing === 'new' ? undefined : (body, questionFor) => askQuestion(editing, body, questionFor)}
          onDeleteComment={editing === 'new' ? undefined : deleteComment}
          prioritySupported={prioritySupported}
          assigneeGroupSupported={assigneeGroupSupported}
          repeatSupported={repeatSupported}
          repeatWeekdaysSupported={repeatWeekdaysSupported}
          showReminderSupported={showReminderSupported}
          today={today}
          postingAs={postingAs}
          onPostingAsChange={setPostingAs}
          effectiveStatus={editing === 'new' ? 'todo' : effectiveStatus(editing, today)}
          taskNumber={editing === 'new' ? undefined : taskNumbers.get(editing.id)}
        />
      )}
    </div>
  );
}

function CalendarView(props: {
  events: CalendarEvent[];
  sync: CalendarSync | null;
  supported: boolean | null;
  today: string;
  onSync: () => void;
  onAdd: (draft: {
    title: string; date: string; startTime: string; endTime: string;
    allDay: boolean; location: string; description: string;
  }) => Promise<string | null>;
  onDelete: (ev: CalendarEvent) => Promise<string | null>;
}) {
  const [month, setMonth] = useState(props.today.slice(0, 7)); // YYYY-MM
  const [selectedDay, setSelectedDay] = useState(props.today);
  const [detail, setDetail] = useState<CalendarEvent | null>(null);
  const [adding, setAdding] = useState(false);
  const [syncTapped, setSyncTapped] = useState(false);
  useEffect(() => {
    if (!syncTapped) return;
    if (!props.sync?.sync_requested_at && props.sync?.last_synced_at) {
      setSyncTapped(false); return;
    }
    const t = setTimeout(() => setSyncTapped(false), 30000);
    return () => clearTimeout(t);
  }, [syncTapped, props.sync]);

  const byDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const ev of props.events) {
      for (const day of eventDays(ev)) {
        const list = map.get(day) ?? [];
        list.push(ev);
        map.set(day, list);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) =>
        Number(b.all_day) - Number(a.all_day) || a.start_at.localeCompare(b.start_at));
    }
    return map;
  }, [props.events]);

  if (props.supported === false) {
    return (
      <div className="center-card">
        <h2>📅 Calendar — one setup step left</h2>
        <p>
          Run <code>supabase/migration-calendar.sql</code> in the Supabase SQL
          Editor, then redeploy the board-api Edge Function. After that,
          Google Family calendar events sync in here — no leaving the board.
        </p>
      </div>
    );
  }

  const [y, m] = month.split('-').map(Number);
  const first = `${month}-01`;
  const startOffset = weekdayOf(first);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells: (string | null)[] = [
    ...Array.from({ length: startOffset }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) =>
      `${month}-${String(i + 1).padStart(2, '0')}`),
  ];
  while (cells.length % 7) cells.push(null);
  const monthLabel = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
    month: 'long', year: 'numeric', timeZone: 'UTC',
  });
  const shiftMonth = (delta: number) => {
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    setMonth(d.toISOString().slice(0, 7));
  };
  const todayEvents = byDay.get(props.today) ?? [];
  const selectedEvents = byDay.get(selectedDay) ?? [];
  const pending = !!props.sync?.sync_requested_at;
  const lastSynced = props.sync?.last_synced_at
    ? `Last synced ${new Date(props.sync.last_synced_at).toLocaleString('en-US', {
        month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: TIMEZONE,
      })}`
    : 'Not synced yet';

  const eventRow = (ev: CalendarEvent) => (
    <button key={ev.id} type="button" className="cal-event-row" onClick={() => setDetail(ev)}>
      <span className={`cal-event-dot${ev.source === 'local' ? ' cal-event-local' : ''}`} aria-hidden="true" />
      <span className="cal-event-main">
        <span className="cal-event-title">{ev.title}</span>
        <span className="cal-event-when">
          {ev.all_day ? 'All day' : `${zoneTime(ev.start_at)} – ${zoneTime(ev.end_at)}`}
          {ev.location ? ` · ${ev.location}` : ''}
        </span>
      </span>
    </button>
  );

  return (
    <main className="calendar">
      <section className="cal-month" aria-label="Month view">
        <div className="cal-toolbar">
          <button type="button" className="ghost-button small" aria-label="Previous month"
            onClick={() => shiftMonth(-1)}>‹</button>
          <h2 className="cal-month-label">{monthLabel}</h2>
          <button type="button" className="ghost-button small" aria-label="Next month"
            onClick={() => shiftMonth(1)}>›</button>
          <button type="button" className="ghost-button small"
            onClick={() => { setMonth(props.today.slice(0, 7)); setSelectedDay(props.today); }}>
            Today
          </button>
          <span className="spacer" />
          <span className="cal-sync-state" role="status">
            {pending || syncTapped ? 'Syncing…' : lastSynced}
          </span>
          <button
            type="button"
            className="ghost-button small"
            disabled={pending || syncTapped}
            title="Sync Google Family calendar now (also auto-syncs every few minutes)"
            onClick={() => { setSyncTapped(true); props.onSync(); }}
          >
            ↻ {pending || syncTapped ? 'Syncing…' : 'Sync Google'}
          </button>
          <button type="button" className="add-button small" onClick={() => setAdding(true)}>
            + Add event
          </button>
        </div>
        <div className="cal-weekdays" aria-hidden="true">
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => <span key={d}>{d}</span>)}
        </div>
        <div className="cal-grid">
          {cells.map((day, i) => day === null ? (
            <div key={`blank-${i}`} className="cal-cell cal-cell-blank" />
          ) : (
            <button
              key={day}
              type="button"
              className={`cal-cell${day === props.today ? ' cal-cell-today' : ''}${day === selectedDay ? ' cal-cell-selected' : ''}`}
              aria-label={`${day}${(byDay.get(day) ?? []).length ? `, ${(byDay.get(day) ?? []).length} events` : ''}`}
              onClick={() => setSelectedDay(day)}
            >
              <span className="cal-daynum">{Number(day.slice(8, 10))}</span>
              {(byDay.get(day) ?? []).slice(0, 3).map((ev) => (
                <span key={ev.id} className={`cal-chip${ev.source === 'local' ? ' cal-chip-local' : ''}`}>
                  <span className="cal-chip-time">
                    {ev.all_day ? '•' : zoneTime(ev.start_at).replace(':00 ', ' ')}
                  </span>{' '}
                  <span className="cal-chip-title">{ev.title}</span>
                </span>
              ))}
              {(byDay.get(day) ?? []).length > 3 && (
                <span className="cal-more">+{(byDay.get(day) ?? []).length - 3} more</span>
              )}
            </button>
          ))}
        </div>
      </section>

      <aside className="cal-side" aria-label="Day events">
        <h3>Today</h3>
        {todayEvents.length === 0
          ? <p className="muted">Nothing on the calendar today.</p>
          : todayEvents.map(eventRow)}
        <h3>
          {new Date(`${selectedDay}T12:00:00Z`).toLocaleDateString('en-US', {
            weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC',
          })}
        </h3>
        {selectedEvents.length === 0
          ? <p className="muted">No events this day.</p>
          : selectedEvents.map(eventRow)}
      </aside>

      {detail && (
        <div className="modal-backdrop modal-backdrop-nested" onClick={() => setDetail(null)}>
          <div className="modal cal-modal" role="dialog" aria-label={detail.title}
            onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>{detail.title}</h2>
              <button type="button" className="modal-close" aria-label="Close"
                onClick={() => setDetail(null)}>×</button>
            </div>
            <div className="modal-body">
              <p className="cal-detail-when">🕐 {eventWhen(detail)}</p>
              {detail.location && <p>📍 {detail.location}</p>}
              {detail.description && <p className="cal-detail-desc">{detail.description}</p>}
              <p className="muted">
                {detail.source === 'google'
                  ? 'From Google Family calendar — edit it there, then Sync.'
                  : 'Added on the Family Board.'}
              </p>
            </div>
            {detail.source === 'local' && (
              <div className="modal-footer">
                <button type="button" className="danger-button"
                  onClick={async () => {
                    const err = await props.onDelete(detail);
                    if (!err) setDetail(null);
                  }}>
                  Delete event
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {adding && (
        <AddEventModal
          initialDate={selectedDay}
          onClose={() => setAdding(false)}
          onAdd={async (draft) => {
            const err = await props.onAdd(draft);
            if (!err) setAdding(false);
            return err;
          }}
        />
      )}
    </main>
  );
}

function AddEventModal(props: {
  initialDate: string;
  onClose: () => void;
  onAdd: (draft: {
    title: string; date: string; startTime: string; endTime: string;
    allDay: boolean; location: string; description: string;
  }) => Promise<string | null>;
}) {
  const [title, setTitle] = useState('');
  const [date, setDate] = useState(props.initialDate);
  const [startTime, setStartTime] = useState('18:00');
  const [endTime, setEndTime] = useState('19:00');
  const [allDay, setAllDay] = useState(false);
  const [location, setLocation] = useState('');
  const [description, setDescription] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(await props.onAdd({ title, date, startTime, endTime, allDay, location, description }));
    setBusy(false);
  };

  return (
    <div className="modal-backdrop modal-backdrop-nested" onClick={props.onClose}>
      <form className="modal cal-modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <div className="modal-header">
          <h2>Add event</h2>
          <button type="button" className="modal-close" aria-label="Close"
            onClick={props.onClose}>×</button>
        </div>
        <div className="modal-body">
          <label className="title-field">
            Title
            <input required value={title} onChange={(e) => setTitle(e.target.value)}
              placeholder="What's happening?" />
          </label>
          <div className="form-row-2 due-type-row">
            <label>
              Date
              <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
            <label className="check">
              <input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} />
              All day
            </label>
          </div>
          {!allDay && (
            <div className="form-row-2 due-type-row">
              <label>
                Starts
                <input type="time" required value={startTime}
                  onChange={(e) => setStartTime(e.target.value)} />
              </label>
              <label>
                Ends
                <input type="time" required value={endTime}
                  onChange={(e) => setEndTime(e.target.value)} />
              </label>
            </div>
          )}
          <label>
            Where (optional)
            <input value={location} onChange={(e) => setLocation(e.target.value)} />
          </label>
          <label>
            Notes (optional)
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          {err && <div className="error-banner" role="alert">{err}</div>}
        </div>
        <div className="modal-footer">
          <button type="button" className="ghost-button" onClick={props.onClose}>Cancel</button>
          <span className="spacer" />
          <button type="submit" className="add-button" disabled={busy || !title.trim()}>
            {busy ? 'Adding…' : 'Add event'}
          </button>
        </div>
      </form>
    </div>
  );
}

function DroppableColumn(props: {
  id: ItemStatus; label: string; accent: string; isOver: boolean; children: React.ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: props.id });
  return (
    <section
      ref={setNodeRef}
      className={`column${props.id === 'done' ? ' column-done' : ''}${props.isOver ? ' column-dragover' : ''}`}
      style={{ '--accent': props.accent } as React.CSSProperties}
      aria-label={props.label}
    >
      {props.children}
    </section>
  );
}

// Overdue tiles get a braided border: 3 solid sine lines (coral, blue,
// teal) weaving around the tile and traveling, like Jesse's reference
// image (2026-12-31). Paths are generated from the tile's real size:
// sample the rounded-rect perimeter, offset each point along its normal
// by A*sin(2pi*s/wavelength + phase), phases 120 degrees apart.
function braidPaths(w: number, h: number, phase: number): string[] {
  const pad = 7; // room for wave amplitude outside the tile edge
  const x0 = pad, y0 = pad, x1 = w - pad, y1 = h - pad;
  const r = Math.min(18, (x1 - x0) / 2, (y1 - y0) / 2);
  const pts: Array<[number, number]> = [];
  const seg = (ax: number, ay: number, bx: number, by: number) => {
    const n = Math.max(2, Math.round(Math.hypot(bx - ax, by - ay) / 3));
    for (let i = 0; i < n; i++) pts.push([ax + ((bx - ax) * i) / n, ay + ((by - ay) * i) / n]);
  };
  const arc = (cx: number, cy: number, a0: number) => {
    const n = Math.max(4, Math.round((r * Math.PI) / 2 / 3));
    for (let i = 0; i < n; i++) {
      const a = a0 + (i / n) * (Math.PI / 2);
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
  };
  seg(x0 + r, y0, x1 - r, y0); arc(x1 - r, y0 + r, -Math.PI / 2);
  seg(x1, y0 + r, x1, y1 - r); arc(x1 - r, y1 - r, 0);
  seg(x1 - r, y1, x0 + r, y1); arc(x0 + r, y1 - r, Math.PI / 2);
  seg(x0, y1 - r, x0, y0 + r); arc(x0 + r, y0 + r, Math.PI);
  // arc lengths + outward normals
  const dist = [0];
  for (let i = 1; i <= pts.length; i++) {
    const [ax, ay] = pts[i - 1]; const [bx, by] = pts[i % pts.length];
    dist.push(dist[i - 1] + Math.hypot(bx - ax, by - ay));
  }
  const amp = 4.2, wavelength = 58;
  return [0, 1, 2].map((k) => {
    const ph = phase + (k * 2 * Math.PI) / 3;
    let d = '';
    for (let i = 0; i < pts.length; i++) {
      const [px, py] = pts[i];
      const [nx, ny] = pts[(i + 1) % pts.length];
      const [qx, qy] = pts[(i - 1 + pts.length) % pts.length];
      let tx = nx - qx, ty = ny - qy;
      const len = Math.hypot(tx, ty) || 1; tx /= len; ty /= len;
      const off = amp * Math.sin((2 * Math.PI * dist[i]) / wavelength + ph);
      // outward normal for clockwise perimeter
      const ox = px + ty * off, oy = py - tx * off;
      d += `${i === 0 ? 'M' : 'L'}${ox.toFixed(1)},${oy.toFixed(1)}`;
    }
    return d + 'Z';
  });
}

function OverdueSquiggle() {
  const ref = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = ref.current?.parentElement;
    if (!el) return;
    const update = () => setSize({ w: el.clientWidth + 14, h: el.clientHeight + 14 });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (!size || !ref.current) return;
    const paths = Array.from(ref.current.querySelectorAll('path'));
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      braidPaths(size.w, size.h, 0).forEach((d, i) => paths[i]?.setAttribute('d', d));
      return;
    }
    let raf = 0; const t0 = performance.now();
    const tick = (t: number) => {
      const phase = ((t - t0) / 1000) * 2.4;
      braidPaths(size.w, size.h, phase).forEach((d, i) => paths[i]?.setAttribute('d', d));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [size]);
  const colors = ['#fb7185', '#38bdf8', '#2dd4bf'];
  return (
    <svg ref={ref} className="overdue-squiggle" aria-hidden="true"
      viewBox={size ? `0 0 ${size.w} ${size.h}` : undefined}>
      {colors.map((c) => (
        <path key={c} fill="none" stroke={c} strokeWidth="2.6"
          strokeLinecap="round" strokeLinejoin="round" />
      ))}
    </svg>
  );
}

function DraggableCard(props: { item: Item; done?: boolean; overdue?: boolean; dragDisabled?: boolean; onOpen: () => void; children: React.ReactNode }) {
  // Phone: no drag listeners at all, so nothing (incl. MouseSensor
  // compatibility mouse events from touch) can claim a swipe.
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: props.item.id, disabled: props.dragDisabled });
  return (
    <article
      ref={setNodeRef}
      className={`card${props.done ? ' card-done' : ''}${props.overdue ? ' card-overdue' : ''}${isDragging ? ' card-dragging' : ''}`}
      title="Drag to another column, or tap to open"
      onClick={props.onOpen}
      {...(props.dragDisabled ? {} : listeners)}
      {...(props.dragDisabled ? {} : attributes)}
    >
      {props.overdue && <OverdueSquiggle />}
      {props.children}
    </article>
  );
}

function Header({ dateLabel, timeLabel }: { dateLabel: string; timeLabel: string }) {
  return (
    <header className="header">
      <div className="brand">
        <div className="brand-mark" aria-hidden="true"><BrandMark /></div>
        <div>
          <h1>Family Board</h1>
          <p>One board. Zero forgotten.</p>
        </div>
      </div>
      <div className="clock">
        <span className="clock-date">{dateLabel}</span>
        <span className="clock-time">{timeLabel}</span>
      </div>
    </header>
  );
}

function Login({ dateLabel, timeLabel }: { dateLabel: string; timeLabel: string }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setBusy(true);
    setErr(null);
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (error) setErr(error.message);
    setBusy(false);
  };

  return (
    <div className="shell">
      <Header dateLabel={dateLabel} timeLabel={timeLabel} />
      <form className="center-card" onSubmit={submit}>
        <h2>Welcome home</h2>
        <p className="muted">Sign in to see the family board.</p>
        <label>
          Email
          <input type="email" autoComplete="email" required value={email}
            onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" required value={password}
            onChange={(e) => setPassword(e.target.value)} />
        </label>
        {err && <div className="error-banner" role="alert">{err}</div>}
        <button type="submit" className="add-button" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        {showWallControls() && (
          <button type="button" className="ghost-button small" onClick={hardRefresh}>
            ↻ Refresh to latest version
          </button>
        )}
      </form>
    </div>
  );
}

function TrashIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

function ItemModal(props: {
  item: Item | null;
  members: Member[];
  comments: BoardComment[];
  memberById: Map<string, Member>;
  onClose: () => void;
  onSave: (draft: Partial<Item> & { title: string }) => void;
  onDelete?: () => void;
  onComment?: (body: string, parentId: string | null) => void;
  onQuestion?: (body: string, questionFor: string) => void;
  onDeleteComment?: (comment: BoardComment) => Promise<string | null>;
  prioritySupported?: boolean;
  assigneeGroupSupported?: boolean;
  repeatSupported?: boolean;
  repeatWeekdaysSupported?: boolean;
  showReminderSupported?: boolean;
  today: string;
  // Posting-as lives in the add-task modal and the comment composer
  // (the header chips are a Show filter now). One shared state,
  // persisted per device; it sets created_by / comment author.
  postingAs: string;
  onPostingAsChange: (memberId: string) => void;
  // Column the task is actually shown in today (a daily task done
  // yesterday is back in To do even though its stored status is done).
  effectiveStatus: ItemStatus;
  taskNumber?: number;
}) {
  const { item, members, comments, memberById } = props;
  const [title, setTitle] = useState(item?.title ?? '');
  const [notes, setNotes] = useState(item?.notes ?? '');
  const [status, setStatus] = useState<ItemStatus>(props.effectiveStatus);
  const [assignee, setAssignee] = useState(assigneeValueOf(item));
  const [category, setCategory] = useState<Item['category']>(item?.category ?? 'errand');
  const [due, setDue] = useState(item?.due_date ?? '');
  // Reminder on by default; only an explicit false hides the task
  // from the due banner (absent column/value = on).
  const [showReminder, setShowReminder] = useState(item?.show_reminder ?? true);
  const [repeat, setRepeat] = useState<RepeatType>(item ? repeatTypeOf(item) : 'none');
  // Weekly can repeat on several days (Sun/Wed/Fri). Seed from the
  // stored array / legacy single day; new tasks seed today's weekday.
  const initialWeekdays = item && repeatWeekdaysOf(item).length
    ? repeatWeekdaysOf(item) : [weekdayOf(props.today)];
  const [repeatWeekdays, setRepeatWeekdays] = useState<number[]>(initialWeekdays);
  const toggleWeekday = (day: number) => setRepeatWeekdays((prev) => {
    if (prev.includes(day)) {
      // At least one day must stay selected.
      return prev.length > 1 ? prev.filter((d) => d !== day) : prev;
    }
    return [...prev, day].sort((a, b) => a - b);
  });
  // Monthly is picked as a calendar date (mm/dd/yyyy in the picker);
  // only its day-of-month is stored (repeat_monthday). The picked date
  // doubles as the first due date, so picking 01/15/2027 means due
  // then, repeating on day 15 every month after.
  const initialMonthDate = item?.due_date
    ?? occurrenceOnOrAfter(props.today, 'monthly', null,
      item?.repeat_monthday ?? Number(props.today.slice(8, 10)));
  const [repeatMonthDate, setRepeatMonthDate] = useState(initialMonthDate);
  const repeatMonthday = Number(repeatMonthDate.slice(8, 10)) || 1;
  const [priority, setPriority] = useState<NonNullable<Item['priority']>>(item?.priority ?? 'medium');
  const [commentBody, setCommentBody] = useState('');
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [questionMode, setQuestionMode] = useState(false);
  const [questionFor, setQuestionFor] = useState(assigneeValueOf(item));
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const focusComposer = () => {
    setTimeout(() => {
      commentRef.current?.scrollIntoView({ block: 'center' });
      commentRef.current?.focus();
    }, 60);
  };
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletedIds, setDeletedIds] = useState<Set<string>>(new Set());
  const [commentError, setCommentError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  // Dirty = any field differs from how the modal opened, or a comment
  // draft is typed. Backdrop click / Escape / X close instantly when
  // clean; when dirty they ask inline instead of silently discarding.
  const dirty =
    title !== (item?.title ?? '') ||
    notes !== (item?.notes ?? '') ||
    status !== props.effectiveStatus ||
    assignee !== assigneeValueOf(item) ||
    category !== (item?.category ?? 'errand') ||
    due !== (item?.due_date ?? '') ||
    showReminder !== (item?.show_reminder ?? true) ||
    repeat !== (item ? repeatTypeOf(item) : 'none') ||
    repeatWeekdays.join(',') !== initialWeekdays.join(',') ||
    repeatMonthDate !== initialMonthDate ||
    priority !== (item?.priority ?? 'medium') ||
    commentBody.trim() !== '';
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const requestClose = useCallback(() => {
    if (dirtyRef.current) setConfirmDiscard(true);
    else props.onClose();
  }, [props]);
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  // Lock the board behind the modal. Scrolling inside the modal is
  // fully native (momentum + iOS rubber-band overscroll): no JS
  // touch/wheel handlers, which previously fought Safari's scroller
  // and made it feel wonky. The fixed-position body lock stops the
  // page behind from moving or chaining.
  useEffect(() => {
    const body = document.body;
    const scrollY = window.scrollY;
    const prev = {
      position: body.style.position,
      top: body.style.top,
      left: body.style.left,
      right: body.style.right,
      overflow: body.style.overflow,
    };
    body.style.position = 'fixed';
    body.style.top = `-${scrollY}px`;
    body.style.left = '0';
    body.style.right = '0';
    body.style.overflow = 'hidden';
    body.classList.add('modal-open');
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      body.style.position = prev.position;
      body.style.top = prev.top;
      body.style.left = prev.left;
      body.style.right = prev.right;
      body.style.overflow = prev.overflow;
      body.classList.remove('modal-open');
      window.scrollTo(0, scrollY);
    };
  }, []);

  const visible = comments.filter((c) => !deletedIds.has(c.id));
  const topLevel = visible.filter((c) => !c.parent_id);
  const replies = (id: string) => visible.filter((c) => c.parent_id === id);

  const runDeleteComment = async (c: BoardComment) => {
    if (!props.onDeleteComment) return;
    setDeletingId(c.id);
    setCommentError(null);
    const err = await props.onDeleteComment(c);
    setDeletingId(null);
    setConfirmDeleteId(null);
    if (err) { setCommentError(`Couldn't delete: ${err}`); return; }
    // Hide immediately (parent + its answers, matching the DB cascade);
    // the board reload/realtime then confirms it for every device.
    setDeletedIds((prev) => new Set([...prev, c.id, ...comments.filter((x) => x.parent_id === c.id).map((x) => x.id)]));
  };

  const deleteControl = (c: BoardComment, label: string) => {
    if (!props.onDeleteComment) return null;
    if (confirmDeleteId === c.id) {
      const n = replies(c.id).length;
      return (
        <span className="comment-delete-confirm">
          <span>{n > 0 ? `Delete + ${n} ${n === 1 ? 'answer' : 'answers'}?` : 'Delete?'}</span>
          <button type="button" className="danger-button small" disabled={deletingId === c.id}
            onClick={(e) => { e.stopPropagation(); runDeleteComment(c); }}>
            {deletingId === c.id ? 'Deleting…' : 'Yes, delete'}
          </button>
          <button type="button" className="ghost-button small"
            onClick={(e) => { e.stopPropagation(); setConfirmDeleteId(null); }}>Cancel</button>
        </span>
      );
    }
    return (
      <button type="button" className="comment-delete" aria-label={label} title={label}
        onClick={(e) => { e.stopPropagation(); setCommentError(null); setConfirmDeleteId(c.id); }}>
        <TrashIcon />
      </button>
    );
  };
  const authorName = (c: BoardComment) =>
    c.author_member_id ? memberById.get(c.author_member_id)?.display_name ?? 'Someone' : 'Someone';

  // Save and Complete/Reopen share one draft so completing from the
  // modal keeps any edits typed above. The parent routes a status
  // change through moveItem, which owns the daily streak logic.
  const draftWithStatus = (nextStatus: ItemStatus) => ({
    title: title.trim(),
    notes,
    status: nextStatus,
    category,
    assignee_member_id: assignee.startsWith('member:') ? assignee.slice(7) : null,
    assignee_group: assignee.startsWith('group:')
      ? (assignee.slice(6) as AssigneeGroup) : null,
    due_date: repeat === 'none' ? (due || null)
      : occurrenceOnOrAfter(due && due >= props.today ? due : props.today, repeat, repeatWeekdays, repeatMonthday),
    daily: repeat === 'daily',
    repeat_type: repeat,
    // First selected day doubles as the pre-migration fallback.
    repeat_weekday: repeat === 'weekly' ? repeatWeekdays[0] : null,
    repeat_weekdays: repeat === 'weekly' ? repeatWeekdays : null,
    repeat_monthday: repeat === 'monthly' ? repeatMonthday : null,
    show_reminder: showReminder,
    flagged: item?.flagged ?? false,
    priority,
  });

  return (
    <div className="modal-backdrop" ref={backdropRef} onClick={requestClose}>
      <div className="modal" ref={modalRef} role="dialog" aria-modal="true" aria-label={item ? 'Edit task' : 'Add task'}
        onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{item ? `Task${props.taskNumber ? ` #${props.taskNumber}` : ''}` : 'Add task'}</h2>
          <button type="button" className="modal-close" aria-label="Close" title="Close"
            onClick={requestClose}>×</button>
        </div>
        <div className="modal-body" ref={bodyRef}>
        <label className="title-field">
          Title
          {/* Autofocus only with a mouse/trackpad: on touch devices it
              pops the on-screen keyboard over the modal immediately. */}
          <input value={title} onChange={(e) => setTitle(e.target.value)}
            autoFocus={typeof window !== 'undefined' && window.matchMedia('(pointer: fine)').matches} />
        </label>
        <div className="form-row-3">
          <label>
            Status
            <select value={status} onChange={(e) => setStatus(e.target.value as ItemStatus)}>
              {COLUMNS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          </label>
          <label>
            Who
            <select value={assignee} onChange={(e) => setAssignee(e.target.value)}>
              <optgroup label="One person">
                {members.map((m) => <option key={m.id} value={`member:${m.id}`}>{m.display_name}</option>)}
              </optgroup>
              <optgroup label="Either">
                {ASSIGNEE_GROUPS.filter((g) => g.kind === 'either').map((g) => (
                  <option key={g.id} value={`group:${g.id}`}
                    disabled={!props.assigneeGroupSupported && g.id !== 'mom_or_dad'}>
                    {g.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Together">
                {ASSIGNEE_GROUPS.filter((g) => g.kind === 'together').map((g) => (
                  <option key={g.id} value={`group:${g.id}`} disabled={!props.assigneeGroupSupported}>
                    {g.label}
                  </option>
                ))}
              </optgroup>
            </select>
            {!props.assigneeGroupSupported && (
              <span className="muted">Combo options need the assignee-groups migration in Supabase first</span>
            )}
          </label>
          <label>
            Priority
            <select value={priority} disabled={!props.prioritySupported}
              onChange={(e) => setPriority(e.target.value as NonNullable<Item['priority']>)}>
              {PRIORITIES.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
            {!props.prioritySupported && <span className="muted">Needs the priority migration in Supabase first</span>}
          </label>
        </div>
        <div className={`due-type-row ${item ? 'form-row-2' : 'form-row-3'}`}>
          <label>
            Due
            <input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
          </label>
          <label>
            Type
            <select value={category} onChange={(e) => setCategory(e.target.value as Item['category'])}>
              <option value="errand">Errand</option>
              <option value="fix">Fix</option>
              <option value="buy">Buy</option>
              <option value="project">Project</option>
              <option value="chore">Chore</option>
              <option value="homework">📚 Homework</option>
            </select>
          </label>
          {!item && (
            <label>
              Posting as
              <select
                value={props.postingAs}
                onChange={(e) => props.onPostingAsChange(e.target.value)}
                aria-label="Posting as"
              >
                {members.map((m) => <option key={m.id} value={m.id}>{m.display_name}</option>)}
              </select>
            </label>
          )}
        </div>
        {/* Reminder toggle only matters when the task can land in the
            due banner: it repeats or has a due date. Hidden otherwise;
            the value (default on) is left untouched. */}
        {(repeat !== 'none' || due !== '') && (
          <label className="check reminder-check">
            <input type="checkbox" checked={showReminder}
              disabled={!props.showReminderSupported}
              onChange={(e) => setShowReminder(e.target.checked)} />
            Show reminder
            <span className="muted">(due today/tomorrow banner at the top)</span>
            {!props.showReminderSupported && (
              <span className="muted">Needs the show-reminder migration in Supabase first</span>
            )}
          </label>
        )}
        <div className="repeat-field">
          <div className="repeat-row">
            <label>
              Repeat
              <select value={repeat} aria-label="Repeat"
                onChange={(e) => {
                  const next = e.target.value as RepeatType;
                  setRepeat(next);
                  if (next === 'monthly') {
                    // Seed the calendar picker from Due (or today) and
                    // keep Due in sync with the picked date.
                    const seed = due || repeatMonthDate || props.today;
                    setRepeatMonthDate(seed);
                    setDue(seed);
                  }
                }}>
                <option value="none">No</option>
                <option value="daily">Daily</option>
                <option value="weekly" disabled={!props.repeatSupported}>Weekly</option>
                <option value="monthly" disabled={!props.repeatSupported}>Monthly</option>
              </select>
            </label>
            {repeat === 'weekly' && (
              <div className="weekday-field">
                <span className="weekday-label" id="repeats-on-label">Repeats on</span>
                <div className="weekday-chips" role="group" aria-labelledby="repeats-on-label">
                  {['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map((d, i) => {
                    const selected = repeatWeekdays.includes(i);
                    return (
                      <button key={d} type="button"
                        className={`weekday-chip${selected ? ' chip-active' : ''}`}
                        aria-pressed={selected}
                        aria-label={['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][i]}
                        title={selected && repeatWeekdays.length === 1 ? 'At least one day must stay selected' : undefined}
                        onClick={() => toggleWeekday(i)}>
                        {d}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {repeat === 'monthly' && (
              <label>
                Repeat date
                <input type="date" value={repeatMonthDate} aria-label="Repeat date"
                  onChange={(e) => {
                    if (!e.target.value) return;
                    setRepeatMonthDate(e.target.value);
                    setDue(e.target.value);
                  }} />
              </label>
            )}
          </div>
          {repeat === 'monthly' && (
            <span className="muted">
              Repeats monthly on day {repeatMonthday}
              {repeatMonthday >= 29 ? ' (clamps to month end in shorter months)' : ''}
            </span>
          )}
          {repeat === 'weekly' && !props.repeatWeekdaysSupported && repeatWeekdays.length > 1 && (
            <span className="muted">
              Multiple days need the repeat-weekdays migration in Supabase first —
              until then only the first selected day saves.
            </span>
          )}
          {!props.repeatSupported && (
            <span className="muted">Weekly/monthly need the recurrence migration in Supabase first</span>
          )}
        </div>
        <label>
          Notes
          <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>
        {item && props.onComment && (
          <div className="comments">
            <div className="modal-task-actions">
              <button
                type="button"
                className={`complete-button complete-button-modal${props.effectiveStatus === 'done' ? ' complete-button-reopen' : ''}`}
                disabled={!title.trim()}
                onClick={() => props.onSave(draftWithStatus(props.effectiveStatus === 'done' ? 'todo' : 'done'))}
              >
                {props.effectiveStatus === 'done' ? '↩ Reopen' : '✓ Complete'}
              </button>
              <button
                type="button"
                className={`question-action-button${questionMode ? ' chip-active' : ''}`}
                aria-pressed={questionMode}
                onClick={() => { setQuestionMode(true); setReplyTo(null); focusComposer(); }}
              >
                ❓ Ask a question
              </button>
            </div>
            <h3>Comments</h3>
            {commentError && <div className="error-banner" role="alert">{commentError}</div>}
            {topLevel.length === 0 && <p className="muted">No comments yet.</p>}
            {topLevel.map((c) => (
              <div key={c.id} className="comment">
                <div className="comment-head">
                  <div><strong>{authorName(c)}</strong> <span className="muted">{new Date(c.created_at).toLocaleString()}</span></div>
                  {deleteControl(c, 'Delete comment')}
                </div>
                {(() => { const q = parseQuestion(c.body); return q ? (
                  <p><span className="pill pill-question">❓ Question for {q.forLabel}</span><br />{q.text}</p>
                ) : <p>{c.body}</p>; })()}
                {replies(c.id).map((r) => (
                  <div key={r.id} className="comment reply">
                    <div className="comment-head">
                      <div><strong>{authorName(r)}</strong> <span className="muted">{new Date(r.created_at).toLocaleString()}</span></div>
                      {deleteControl(r, 'Delete answer')}
                    </div>
                    {(() => { const q = parseQuestion(r.body); return q ? (
                      <p><span className="pill pill-question">❓ Question for {q.forLabel}</span><br />{q.text}</p>
                    ) : <p>{r.body}</p>; })()}
                  </div>
                ))}
                <button type="button" className="ghost-button answer-button" onClick={() => setReplyTo(c.id)}>Answer</button>
              </div>
            ))}
            {props.effectiveStatus === 'question' && (
              <div className="answered-row">
                <span>❓ Waiting on a question</span>
                <span className="spacer" />
                <button type="button" className="complete-button complete-button-modal"
                  disabled={!title.trim()}
                  onClick={() => props.onSave(draftWithStatus('todo'))}>
                  ✓ Answered → To do
                </button>
              </div>
            )}
            <div className="composer-mode-row">
              <button type="button" className={`ghost-button small${!questionMode ? ' chip-active' : ''}`}
                aria-pressed={!questionMode}
                onClick={() => setQuestionMode(false)}>
                💬 Comment
              </button>
              <button type="button" className={`ghost-button small${questionMode ? ' chip-active' : ''}`}
                aria-pressed={questionMode}
                onClick={() => { setQuestionMode(true); setReplyTo(null); }}>
                ❓ Ask a question
              </button>
            </div>
            {questionMode && (
              <label>
                Question for:
                <select value={questionFor} onChange={(e) => setQuestionFor(e.target.value)}
                  aria-label="Question for">
                  <optgroup label="One person">
                    {members.map((m) => <option key={m.id} value={`member:${m.id}`}>{m.display_name}</option>)}
                  </optgroup>
                  <optgroup label="Either">
                    {ASSIGNEE_GROUPS.filter((g) => g.kind === 'either').map((g) => (
                      <option key={g.id} value={`group:${g.id}`}>{g.label}</option>
                    ))}
                  </optgroup>
                  <optgroup label="Together">
                    {ASSIGNEE_GROUPS.filter((g) => g.kind === 'together').map((g) => (
                      <option key={g.id} value={`group:${g.id}`}>{g.label}</option>
                    ))}
                  </optgroup>
                </select>
                <span className="muted">Posting moves this task to Questions and assigns it to them.</span>
              </label>
            )}
            <label>
              {questionMode ? 'Your question' : replyTo ? 'Your answer' : 'Add a comment'}
              <textarea rows={2} ref={commentRef} value={commentBody}
                onChange={(e) => setCommentBody(e.target.value)} />
            </label>
            <div className="modal-actions comment-composer-actions">
              <label className="post-as">
                Post as:
                <select
                  value={props.postingAs}
                  onChange={(e) => props.onPostingAsChange(e.target.value)}
                  aria-label="Post as"
                >
                  {members.map((m) => <option key={m.id} value={m.id}>{m.display_name}</option>)}
                </select>
              </label>
              {replyTo && (
                <button type="button" className="ghost-button" onClick={() => setReplyTo(null)}>
                  Cancel answer
                </button>
              )}
              <span className="spacer" />
              <button
                type="button"
                className="add-button"
                disabled={!commentBody.trim()}
                onClick={() => {
                  if (questionMode && props.onQuestion) {
                    props.onQuestion(commentBody, questionFor);
                  } else {
                    props.onComment!(commentBody, replyTo);
                  }
                  setCommentBody(''); setReplyTo(null);
                }}
              >
                {questionMode ? '❓ Ask' : 'Post'}
              </button>
            </div>
          </div>
        )}
        </div>
        <div className="modal-footer">
          {confirmDiscard ? (
            <>
              <span className="discard-prompt">Discard your changes?</span>
              <span className="spacer" />
              <button type="button" className="ghost-button" onClick={() => setConfirmDiscard(false)}>
                Keep editing
              </button>
              <button type="button" className="danger-button" onClick={props.onClose}>
                Discard
              </button>
            </>
          ) : (
            <>
              {props.onDelete && (
                <button type="button" className="danger-button" onClick={props.onDelete}>Delete</button>
              )}
              <span className="spacer" />
              <button type="button" className="ghost-button" onClick={props.onClose}>Cancel</button>
              <button
                type="button"
                className="add-button"
                disabled={!title.trim()}
                onClick={() => props.onSave(draftWithStatus(status))}
              >
                Save
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
