-- Family Board: per-task "Show reminder" checkbox (default on).
-- When off, the task is excluded from the due today/tomorrow banner
-- at the top of the board; its due date still shows on the tile.
-- Run once in Supabase SQL Editor. Safe to re-run.
alter table public.items
  add column if not exists show_reminder boolean not null default true;
