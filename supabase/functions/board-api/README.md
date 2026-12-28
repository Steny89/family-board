# board-api — Muse's private door to the Family Board

A Supabase Edge Function that lets Muse (the assistant) list, add, comment
on, move, and update board tasks with one API call instead of a browser
sign-in. Everything it creates is authored by the **Muse** member, so the
family can always tell what came from the assistant.

## Security model

- The caller must send header `x-board-key` matching the `BOARD_API_KEY`
  secret. No secret set, or a wrong key, returns **401** (fail closed).
- Inside, the function uses the auto-injected `SUPABASE_SERVICE_ROLE_KEY`
  (bypasses RLS). That is why the function is locked down: fixed household,
  whitelisted actions/fields only, enum/length validation, no delete.
- The key never appears in this repo, the website, or chat. It lives in
  exactly two places: Supabase Edge Function secrets and Muse's secure
  vault (connector `custom.family-board`).
- Family logins and RLS are untouched. If the key ever leaks, rotate it in
  both places (below) — nothing else changes.

## One-time setup

1. **Pick the key.** Generate a long random string (32+ characters), e.g.
   from a password manager. Don't paste it in chat.
2. **Store it in Supabase:** dashboard → Edge Functions → Secrets →
   add `BOARD_API_KEY` = the key.
   (`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected
   automatically; do not add them yourself.)
3. **Deploy the function:** dashboard → Edge Functions → Deploy a new
   function → Via Editor → name it exactly `board-api`, paste
   `index.ts`, deploy. Then open the function's settings and turn
   **Verify JWT off** — the caller authenticates with `x-board-key`,
   not a user token, so the platform JWT check would reject every call.
   (CLI equivalent: `supabase functions deploy board-api --no-verify-jwt`.)
4. **Store the same key in Muse's vault** when Muse sends the secure
   entry card for connector `custom.family-board` (header `x-board-key`,
   host `lrholicahckhdnufznen.supabase.co`).
5. **Test:** Muse runs the local helper's `list` action; a board listing
   back means the door works. A 401 means the two copies of the key differ.

## API

`POST https://lrholicahckhdnufznen.supabase.co/functions/v1/board-api`
with header `x-board-key: <key>` and a JSON body:

| action    | body fields |
|-----------|-------------|
| `list`    | — returns `{ ok, items, comments }` for the household |
| `add`     | `title` (required), `notes?`, `status?` (`todo`/`doing`/`question`/`waiting`/`done`, default `todo`), `category?` (`project`/`fix`/`buy`/`errand`/`chore`/`homework`, default `errand`), `priority?` (`low`/`medium`/`high`/`urgent`, default `medium`), `assignee?` (`jesse`/`kristen`/`sereane`, a group id like `mom_or_dad`/`dad_and_sereane`, or `null` = Mom or Dad), `due_date?` (`YYYY-MM-DD` or `null`), `show_reminder?` (default `true`; `false` hides it from the due banner), `flagged?`, `daily?` |
| `comment` | `item_id`, `body`, `parent_id?` (to answer another comment) |
| `move`    | `item_id`, `status` — lands at the end of that column |
| `update`  | `item_id`, `fields` with any of `title`/`notes`/`priority`/`category`/`due_date`/`show_reminder`/`flagged` (anything else is ignored) |
| `events_upsert` | `events` (max 500: `google_event_id`, `title`, `start_at`, `end_at` ISO, optional `all_day`/`location`/`description`), optional `window_start`/`window_end` — Google rows in the window absent from the payload are pruned (cancellations); local board events are never touched. Stamps `last_synced_at`, clears the sync request. All-day: noon UTC on the date, end exclusive |
| `sync_request` | — returns `{ pending, last_synced_at, sync_requested_at }` for the board's Sync Google button |

Responses are JSON: `{ ok: true, item|comment|items+comments }` on success,
`{ ok: false, error }` with 400/401/404/502 on failure. There is
deliberately **no delete** action.

## Rotating the key

Set a new `BOARD_API_KEY` in Edge Function secrets and re-save the same
value in Muse's vault. The old key stops working immediately.
