/**
 * Family Board calendar sync — Google Apps Script edition.
 *
 * Runs on Jesse's Google account, free, no Muse tokens:
 *   - every 5 minutes (time trigger)
 *   - whenever the Family calendar changes (calendar trigger)
 *   - on demand via the deployed web-app URL (doGet/doPost)
 *
 * Reads the Google Family calendar, expands recurring events into
 * instances, and POSTs them to the board-api Edge Function
 * (action "events_upsert"), which upserts Google-mirrored rows,
 * prunes cancellations inside the window, stamps last_synced_at,
 * and clears any board Sync-button request. Board-added ("local")
 * events are never touched.
 *
 * Secret: board key comes from Script Properties BOARD_API_KEY
 * (Project Settings → Script Properties). Never hardcode it here.
 * It must match BOARD_API_KEY in Supabase Edge Function secrets.
 */

var CALENDAR_ID = 'family07064106729855946075@group.calendar.google.com';
var BOARD_API_URL = 'https://lrholicahckhdnufznen.supabase.co/functions/v1/board-api';
var WINDOW_PAST_DAYS = 7;
var WINDOW_FUTURE_DAYS = 60;
var MAX_EVENTS = 500; // board-api cap

/** One-time setup: create triggers, then run a first sync. */
function setup() {
  // Remove any triggers this script created before (safe re-run).
  ScriptApp.getProjectTriggers().forEach(function (t) {
    ScriptApp.deleteTrigger(t);
  });

  // Every 5 minutes.
  ScriptApp.newTrigger('syncCalendar')
    .timeBased()
    .everyMinutes(5)
    .create();

  // Near-instant: fire when the Family calendar is edited.
  // (Calendar triggers need the calendar shared with / owned by
  // this account; if creation fails, the 5-minute trigger still
  // covers sync.)
  try {
    ScriptApp.newTrigger('syncCalendar')
      .forUserCalendar(CALENDAR_ID)
      .onEventUpdated()
      .create();
  } catch (e) {
    Logger.log('Calendar trigger not created (%s); 5-minute trigger still active.', e);
  }

  var result = syncCalendar();
  Logger.log('Setup done. First sync: %s', JSON.stringify(result));
}

/** Main sync. Safe to run manually from the editor. */
function syncCalendar() {
  var key = PropertiesService.getScriptProperties().getProperty('BOARD_API_KEY');
  if (!key) {
    throw new Error(
      'BOARD_API_KEY script property is not set. ' +
      'Project Settings → Script Properties → add BOARD_API_KEY ' +
      '(same value as the Supabase Edge Function secret).'
    );
  }

  // Don't let the 5-minute and calendar triggers overlap.
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    Logger.log('Another sync is running; skipping.');
    return { ok: true, skipped: true };
  }
  try {
    var now = new Date();
    var windowStart = new Date(now.getTime() - WINDOW_PAST_DAYS * 86400000);
    var windowEnd = new Date(now.getTime() + WINDOW_FUTURE_DAYS * 86400000);

    var calendar = CalendarApp.getCalendarById(CALENDAR_ID);
    if (!calendar) {
      throw new Error('Calendar not found or not accessible: ' + CALENDAR_ID);
    }

    // getEvents expands recurring series into instances in range.
    var events = calendar.getEvents(windowStart, windowEnd);
    var rows = [];
    var seen = {};
    events.forEach(function (ev) {
      var row = toRow_(ev);
      if (!row || seen[row.google_event_id]) return;
      seen[row.google_event_id] = true;
      rows.push(row);
    });
    rows.sort(function (a, b) {
      return a.start_at < b.start_at ? -1 : a.start_at > b.start_at ? 1 : 0;
    });
    if (rows.length > MAX_EVENTS) rows = rows.slice(0, MAX_EVENTS);

    var payload = {
      action: 'events_upsert',
      events: rows,
      window_start: windowStart.toISOString(),
      window_end: windowEnd.toISOString()
    };

    var response = UrlFetchApp.fetch(BOARD_API_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-board-key': key },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    var code = response.getResponseCode();
    var text = response.getContentText();
    if (code < 200 || code >= 300) {
      throw new Error('board-api HTTP ' + code + ': ' + text);
    }
    var result = JSON.parse(text);
    Logger.log(
      'Synced %s events (upserted %s, pruned %s) at %s',
      rows.length, result.upserted, result.pruned, result.last_synced_at
    );
    return result;
  } finally {
    lock.releaseLock();
  }
}

/** Convert one CalendarEvent instance to a board-api event row. */
function toRow_(ev) {
  var title = (ev.getTitle() || '').trim();
  if (!title) return null;

  var start = ev.getStartTime();
  var end = ev.getEndTime();
  var allDay = ev.isAllDayEvent();
  var startIso, endIso;

  if (allDay) {
    // Board convention: all-day at 12:00 UTC on the date, end
    // exclusive, so America/Chicago rendering never shifts a day.
    startIso = noonUtc_(start);
    endIso = noonUtc_(end);
    if (endIso <= startIso) {
      // Single-day events can report end == start; make it +1 day.
      var d = new Date(startIso);
      d.setUTCDate(d.getUTCDate() + 1);
      endIso = d.toISOString();
    }
  } else {
    startIso = start.toISOString();
    endIso = end.toISOString();
    if (endIso < startIso) endIso = startIso;
  }

  return {
    // Unique per instance: series id + instance start.
    google_event_id: ev.getId() + '_' + startIso,
    title: title.slice(0, 500),
    start_at: startIso,
    end_at: endIso,
    all_day: allDay,
    location: (ev.getLocation() || '').slice(0, 500),
    description: (ev.getDescription() || '').slice(0, 10000)
  };
}

/** 12:00 UTC on the local calendar date of `date`, as ISO. */
function noonUtc_(date) {
  return new Date(Date.UTC(
    date.getFullYear(), date.getMonth(), date.getDate(), 12, 0, 0
  )).toISOString();
}

/**
 * Web-app entry points: hitting the deployed URL syncs now.
 * Deploy as: Execute as Me, access "Anyone with the link"
 * (the URL only triggers a sync and returns counts — no event
 * data, no key). The board Sync button can call this later.
 */
function doGet() {
  return jsonOut_(runSyncSafe_());
}

function doPost() {
  return jsonOut_(runSyncSafe_());
}

function runSyncSafe_() {
  try {
    var r = syncCalendar();
    return {
      ok: true,
      upserted: r.upserted || 0,
      pruned: r.pruned || 0,
      last_synced_at: r.last_synced_at || null,
      skipped: !!r.skipped
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
