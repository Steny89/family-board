# Family Board calendar sync (Google Apps Script)

Free, token-free sync: this script runs on Jesse's Google account,
reads the Family calendar, and pushes events to the board-api Edge
Function every 5 minutes, whenever the calendar changes, and on
demand via its web-app URL. **This is the primary sync.** Muse's daily push is backup only.

## Setup (once, ~5 minutes, on Jesse's laptop)

1. Go to <https://script.google.com> → **New project**.
   Name it `Family Board Calendar Sync`.
2. Delete the placeholder code, paste in all of
   [`calendar-sync.gs`](calendar-sync.gs), save.
3. **Project Settings** (gear icon) → **Script Properties** →
   **Add script property**:
   - Property: `BOARD_API_KEY`
   - Value: the same board key stored in Supabase Edge Function
     secrets (the one entered during board-api setup).
   Never paste the key into chat or into the code.
4. Back in the editor, pick **`setup`** in the function dropdown →
   **Run**. Approve the Google authorization prompts (Calendar +
   external request access). This creates the 5-minute trigger,
   tries the calendar-change trigger, and runs a first sync.
5. Check **Executions** (left sidebar) / the log: success looks like
   `Synced N events (upserted N, pruned 0) at ...`.
   Then open the Family Board calendar — "last synced" should be
   current, and editing a Google event should show up within
   ~5 minutes (near-instant if the calendar trigger was created).

## Instant Sync button (live)

Deployed as a web app (**Execute as: Me**, **Anyone with the link**).
The board's **Sync Google** button calls the web-app URL
(`fetch` GET, `no-cors`) for instant sync, showing "Syncing…" until
realtime updates last-synced. It also stamps `sync_requested_at`
first as a fallback for Muse's daily backup push.

The URL is a public trigger only: it syncs and returns counts
(`{ok, upserted, pruned, last_synced_at}`) — no event data, no key.
Current verified deployment URL (curl-tested 2026-12-27, synced 31):
`https://script.google.com/macros/s/AKfycbyYziVtVKW5FxKw2DgzXijNDZDf8aUmVkKDvNjajC4SALaYQYlqtF9KLfKehC38eGf8hg/exec`
If the deployment is ever recreated, update `APPS_SCRIPT_SYNC_URL`
in `src/App.tsx` and the URL above.

## How it maps to board-api

- Calendar: `family07064106729855946075@group.calendar.google.com`
- Window: today −7 days to +60 days; recurring events expanded
  into instances, `google_event_id = <series id>_<instance start ISO>`
- All-day events: `start_at`/`end_at` at 12:00 UTC on the date,
  end exclusive, `all_day: true`
- POST `https://lrholicahckhdnufznen.supabase.co/functions/v1/board-api`
  with header `x-board-key` from Script Properties and body
  `{action:"events_upsert", events:[...], window_start, window_end}`
  (max 500 events; cancellations inside the window prune,
  board-added local events are never touched)

## Troubleshooting

- `BOARD_API_KEY script property is not set` → step 3.
- `board-api HTTP 401` → script property doesn't match the
  Supabase `BOARD_API_KEY` secret.
- `Calendar not found` → signed into the wrong Google account;
  the Family calendar must be accessible to the script owner.
- Re-running `setup` is safe: it deletes and recreates triggers.
