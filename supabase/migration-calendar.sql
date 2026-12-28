-- Family Board: internal calendar (Google Calendar sync + local adds).
-- Run once in Supabase SQL Editor. Safe to re-run.
--
-- calendar_events mirrors the Google Family calendar (source='google',
-- written only by the board-api Edge Function via service role) plus
-- events added on the board itself (source='local', written by signed-in
-- household members). Sync pruning only ever deletes source='google'.
-- calendar_sync is one state row per household: the Sync button stamps
-- sync_requested_at; Muse's sync stamps last_synced_at and clears it.
--
-- All-day events: store start_at/end_at at 12:00 UTC on the calendar
-- date (end exclusive, like Google) so America/Chicago rendering
-- never shifts the day.

create table if not exists public.calendar_events (
  id              uuid primary key default gen_random_uuid(),
  household_id    uuid not null references public.households(id) on delete cascade,
  google_event_id text not null,
  title           text not null check (char_length(trim(title)) > 0),
  start_at        timestamptz not null,
  end_at          timestamptz not null,
  all_day         boolean not null default false,
  location        text not null default '',
  description     text not null default '',
  source          text not null default 'google'
                  check (source in ('google', 'local')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (household_id, google_event_id),
  unique (id, household_id),
  check (end_at >= start_at)
);

create table if not exists public.calendar_sync (
  household_id              uuid primary key references public.households(id) on delete cascade,
  last_synced_at            timestamptz,
  sync_requested_at         timestamptz,
  sync_requested_by_member_id uuid,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  foreign key (sync_requested_by_member_id, household_id)
    references public.members(id, household_id) on delete set null
);

create index if not exists idx_calendar_events_household_start
  on public.calendar_events(household_id, start_at);

drop trigger if exists trg_calendar_events_updated on public.calendar_events;
create trigger trg_calendar_events_updated before update on public.calendar_events
  for each row execute function public.set_updated_at();

drop trigger if exists trg_calendar_sync_updated on public.calendar_sync;
create trigger trg_calendar_sync_updated before update on public.calendar_sync
  for each row execute function public.set_updated_at();

alter table public.calendar_events enable row level security;
alter table public.calendar_sync   enable row level security;

revoke all on public.calendar_events, public.calendar_sync from anon;
grant select, insert, update, delete on public.calendar_events to authenticated;
grant select, insert, update on public.calendar_sync to authenticated;
grant select, insert, update, delete on public.calendar_events, public.calendar_sync
  to service_role;

-- Household members read all events; they may add/edit/delete only
-- local events (Google-mirrored rows are read-only in the UI and RLS).
drop policy if exists calendar_events_select on public.calendar_events;
create policy calendar_events_select on public.calendar_events
  for select to authenticated
  using (public.is_household_member(household_id));

drop policy if exists calendar_events_insert on public.calendar_events;
create policy calendar_events_insert on public.calendar_events
  for insert to authenticated
  with check (public.is_household_member(household_id) and source = 'local');

drop policy if exists calendar_events_update on public.calendar_events;
create policy calendar_events_update on public.calendar_events
  for update to authenticated
  using (public.is_household_member(household_id) and source = 'local')
  with check (public.is_household_member(household_id) and source = 'local');

drop policy if exists calendar_events_delete on public.calendar_events;
create policy calendar_events_delete on public.calendar_events
  for delete to authenticated
  using (public.is_household_member(household_id) and source = 'local');

drop policy if exists calendar_sync_select on public.calendar_sync;
create policy calendar_sync_select on public.calendar_sync
  for select to authenticated
  using (public.is_household_member(household_id));

drop policy if exists calendar_sync_insert on public.calendar_sync;
create policy calendar_sync_insert on public.calendar_sync
  for insert to authenticated
  with check (public.is_household_member(household_id));

drop policy if exists calendar_sync_update on public.calendar_sync;
create policy calendar_sync_update on public.calendar_sync
  for update to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

-- Seed the sync state row for every existing household.
insert into public.calendar_sync (household_id)
select id from public.households
on conflict (household_id) do nothing;

-- Realtime: events + sync state stream to wall/phones (RLS applies).
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'calendar_events'
  ) then
    alter publication supabase_realtime add table public.calendar_events;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'calendar_sync'
  ) then
    alter publication supabase_realtime add table public.calendar_sync;
  end if;
end;
$$;
