-- ============================================================================
-- Family Board — Phase 1 schema + Row Level Security
-- Supabase project: family-board (lrholicahckhdnufznen, us-east-2)
--
-- HOW TO RUN
--   Supabase dashboard → SQL Editor → New query → paste this whole file → Run.
--   It is safe to re-run: tables/indexes use IF NOT EXISTS and every policy
--   is dropped and recreated, so running it twice changes nothing the
--   second time.
--
-- THE SECURITY IDEA (read this part — it's the whole point)
--   The anon key that ships in the website is public by design. It only
--   identifies the project. What actually protects the family's data is
--   Row Level Security (RLS): Postgres checks a policy on every row for
--   every query. Below, every table has RLS on, and the only policies are
--   for the `authenticated` role, gated on household membership. The `anon`
--   role (anyone with the link, not signed in) has no policies at all and
--   no table grants — the database returns nothing to them.
--   The service_role key bypasses RLS entirely: it never goes in the repo,
--   the website, or chat.
--
-- BOOTSTRAP ORDER
--   1. Run this script (SQL Editor runs as postgres, which bypasses RLS —
--      that's how the seed household/members at the bottom get in).
--   2. Dashboard → Authentication → Users → Add user: create Jesse's
--      email+password account. Copy his user UUID.
--   3. Run the commented CLAIM block at the bottom with that UUID pasted in.
--      That links Jesse's login to the seeded member row and makes him owner.
--   4. Repeat for Kristen (role 'member') and optionally a wall-tablet
--      account (role 'wall') when ready.
--   5. Dashboard → Authentication → Providers/Settings: disable public
--      sign-ups once the family accounts exist (defense in depth — RLS
--      already blocks strangers, this stops them even making accounts).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Tables
-- ----------------------------------------------------------------------------

create table if not exists public.households (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  timezone   text not null default 'America/Chicago',  -- daily-reset logic reads this
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- People shown on the board. A member is a *display person*, not a login:
-- Sereane has a member row with auth_user_id = null (posting-as covers her).
create table if not exists public.members (
  id           uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  display_name text not null,
  color        text not null default '#2dd4bf',
  auth_user_id uuid unique references auth.users(id) on delete set null,
  is_child     boolean not null default false,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  -- Lets other tables use composite FKs that prove "this member belongs to
  -- this household", not just "this member exists somewhere".
  unique (id, household_id)
);

-- The RLS gate: which login accounts belong to which household, and as whom.
-- Kept separate from `members` so display-people and auth-access can differ
-- (child with no login; wall tablet login that posts as anyone).
create table if not exists public.household_members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  member_id    uuid not null,
  role         text not null default 'member'
               check (role in ('owner', 'member', 'wall')),
  created_at   timestamptz not null default now(),
  primary key (household_id, user_id),
  unique (member_id),  -- one login per member row
  foreign key (member_id, household_id)
    references public.members(id, household_id) on delete cascade
);

create table if not exists public.items (
  id                   uuid primary key default gen_random_uuid(),
  household_id         uuid not null references public.households(id) on delete cascade,
  title                text not null check (char_length(trim(title)) > 0),
  notes                text not null default '',
  status               text not null default 'todo'
                       check (status in ('todo', 'doing', 'question', 'waiting', 'done')),
  category             text not null default 'errand'
                       check (category in ('project', 'fix', 'buy', 'errand')),
  assignee_member_id   uuid,  -- null = "Either"
  created_by_member_id uuid,
  due_date             date,
  flagged              boolean not null default false,
  daily                boolean not null default false,
  streak               integer not null default 0 check (streak >= 0),
  times_done           integer not null default 0 check (times_done >= 0),
  last_done_date       date,
  sort_order           numeric not null default 0,  -- fractional: drag-drop rewrites one row
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (id, household_id),
  foreign key (assignee_member_id, household_id)
    references public.members(id, household_id) on delete set null,
  foreign key (created_by_member_id, household_id)
    references public.members(id, household_id) on delete set null
);

-- household_id is denormalized onto comments/completions so RLS policies stay
-- a simple membership check instead of a join back through items.
create table if not exists public.comments (
  id               uuid primary key default gen_random_uuid(),
  item_id          uuid not null,
  household_id     uuid not null references public.households(id) on delete cascade,
  author_member_id uuid,
  parent_id        uuid,  -- set when this comment answers another comment
  body             text not null check (char_length(trim(body)) > 0),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (id, item_id),
  foreign key (item_id, household_id)
    references public.items(id, household_id) on delete cascade,
  foreign key (author_member_id, household_id)
    references public.members(id, household_id) on delete set null,
  -- An answer must belong to the same item as its parent question/comment.
  foreign key (parent_id, item_id)
    references public.comments(id, item_id) on delete cascade
);

-- One row per daily-task completion. Streaks are cached on items for display,
-- but this table is the honest history if streak logic ever changes.
create table if not exists public.completions (
  id            uuid primary key default gen_random_uuid(),
  item_id       uuid not null,
  household_id  uuid not null references public.households(id) on delete cascade,
  member_id     uuid,
  completed_on  date not null,
  created_at    timestamptz not null default now(),
  unique (item_id, completed_on),
  foreign key (item_id, household_id)
    references public.items(id, household_id) on delete cascade,
  foreign key (member_id, household_id)
    references public.members(id, household_id) on delete set null
);

-- ----------------------------------------------------------------------------
-- Indexes (board queries are always "this household, maybe this status")
-- ----------------------------------------------------------------------------
create index if not exists idx_members_household        on public.members(household_id);
create index if not exists idx_household_members_user   on public.household_members(user_id);
create index if not exists idx_items_household_status   on public.items(household_id, status, sort_order);
create index if not exists idx_comments_item            on public.comments(item_id, created_at);
create index if not exists idx_comments_household       on public.comments(household_id);
create index if not exists idx_completions_item         on public.completions(item_id, completed_on desc);
create index if not exists idx_completions_household    on public.completions(household_id);

-- ----------------------------------------------------------------------------
-- updated_at trigger
-- ----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_households_updated on public.households;
create trigger trg_households_updated before update on public.households
  for each row execute function public.set_updated_at();

drop trigger if exists trg_members_updated on public.members;
create trigger trg_members_updated before update on public.members
  for each row execute function public.set_updated_at();

drop trigger if exists trg_items_updated on public.items;
create trigger trg_items_updated before update on public.items
  for each row execute function public.set_updated_at();

drop trigger if exists trg_comments_updated on public.comments;
create trigger trg_comments_updated before update on public.comments
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- Membership helpers
-- SECURITY DEFINER = the function runs with its owner's rights, so checking
-- household_members inside a policy on household_members doesn't recurse
-- into itself. `stable` lets Postgres cache the result within a query.
-- search_path is pinned so the function can't be tricked into reading
-- look-alike tables from another schema.
-- ----------------------------------------------------------------------------
create or replace function public.is_household_member(p_household_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.household_members hm
    where hm.household_id = p_household_id
      and hm.user_id = auth.uid()
  );
$$;

create or replace function public.is_household_owner(p_household_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.household_members hm
    where hm.household_id = p_household_id
      and hm.user_id = auth.uid()
      and hm.role = 'owner'
  );
$$;

-- ----------------------------------------------------------------------------
-- Row Level Security
-- Pattern for board data: authenticated household members get full CRUD on
-- their own household's rows; anon gets nothing (no policy, no grant).
-- Membership rows themselves are tighter: you can see your household's
-- roster, but only an owner can add/remove logins.
-- ----------------------------------------------------------------------------
alter table public.households        enable row level security;
alter table public.members           enable row level security;
alter table public.household_members enable row level security;
alter table public.items             enable row level security;
alter table public.comments          enable row level security;
alter table public.completions       enable row level security;

-- Grants are the outer gate, RLS policies the inner one. Authenticated users
-- may attempt operations; policies decide which rows. Anon gets no grants.
revoke all on public.households, public.members, public.household_members,
              public.items, public.comments, public.completions
  from anon;
grant select, insert, update, delete
  on public.households, public.members, public.household_members,
     public.items, public.comments, public.completions
  to authenticated;

-- households: members can see and rename their household. No insert/delete
-- policy on purpose — households are created/removed in the SQL editor only,
-- so a random signed-up stranger can't create one through the API.
drop policy if exists households_select on public.households;
create policy households_select on public.households
  for select to authenticated
  using (public.is_household_member(id));

drop policy if exists households_update on public.households;
create policy households_update on public.households
  for update to authenticated
  using (public.is_household_member(id))
  with check (public.is_household_member(id));

-- members: full CRUD within your household (posting-as roster is family data).
drop policy if exists members_all on public.members;
create policy members_all on public.members
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

-- household_members: read the roster if you're in the household (or it's your
-- own row — needed right after sign-in to find your household); only owners
-- change who has a login.
drop policy if exists household_members_select on public.household_members;
create policy household_members_select on public.household_members
  for select to authenticated
  using (user_id = auth.uid() or public.is_household_member(household_id));

drop policy if exists household_members_insert on public.household_members;
create policy household_members_insert on public.household_members
  for insert to authenticated
  with check (public.is_household_owner(household_id));

drop policy if exists household_members_update on public.household_members;
create policy household_members_update on public.household_members
  for update to authenticated
  using (public.is_household_owner(household_id))
  with check (public.is_household_owner(household_id));

drop policy if exists household_members_delete on public.household_members;
create policy household_members_delete on public.household_members
  for delete to authenticated
  using (public.is_household_owner(household_id));

-- items / comments / completions: the board itself. Full CRUD for household
-- members; the with-check clause stops moving a row into another household.
drop policy if exists items_all on public.items;
create policy items_all on public.items
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists comments_all on public.comments;
create policy comments_all on public.comments
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists completions_all on public.completions;
create policy completions_all on public.completions
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

-- ----------------------------------------------------------------------------
-- Realtime: stream item/comment changes to the wall + phones.
-- RLS applies to realtime too — subscribers only receive their household's rows.
-- ----------------------------------------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'items'
  ) then
    alter publication supabase_realtime add table public.items;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public' and tablename = 'comments'
  ) then
    alter publication supabase_realtime add table public.comments;
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- Seed: the household and its three display members.
-- Fixed UUIDs + ON CONFLICT DO NOTHING = re-running never duplicates them.
-- No auth links yet — that's the CLAIM step below, after accounts exist.
-- (Names/colors only; no family task data ever goes in this public repo.)
-- ----------------------------------------------------------------------------
insert into public.households (id, name, timezone)
values ('11111111-1111-1111-1111-111111111111', 'Stenstrom Family', 'America/Chicago')
on conflict (id) do nothing;

insert into public.members (id, household_id, display_name, color, is_child)
values
  ('22222222-2222-2222-2222-222222222222',
   '11111111-1111-1111-1111-111111111111', 'Jesse',   '#2dd4bf', false),
  ('33333333-3333-3333-3333-333333333333',
   '11111111-1111-1111-1111-111111111111', 'Kristen', '#f472b6', false),
  ('44444444-4444-4444-4444-444444444444',
   '11111111-1111-1111-1111-111111111111', 'Sereane', '#a78bfa', true)
on conflict (id) do nothing;

-- ============================================================================
-- CLAIM BLOCK — run AFTER creating Jesse's auth user (dashboard →
-- Authentication → Users → Add user). Replace the placeholder UUID with
-- Jesse's real user UUID from that screen, uncomment, and run.
-- ============================================================================
-- update public.members
--    set auth_user_id = 'PASTE-JESSE-AUTH-UUID-HERE'
--  where id = '22222222-2222-2222-2222-222222222222';
--
-- insert into public.household_members (household_id, user_id, member_id, role)
-- values ('11111111-1111-1111-1111-111111111111',
--         'PASTE-JESSE-AUTH-UUID-HERE',
--         '22222222-2222-2222-2222-222222222222',
--         'owner')
-- on conflict (household_id, user_id) do nothing;
--
-- Kristen later: same two statements with her UUID, member
-- '33333333-3333-3333-3333-333333333333', role 'member'.
-- Wall tablet account: role 'wall' (its member_id can point at Jesse's
-- member row only if Jesse's login isn't using it — unique(member_id).
-- Cleaner: add a fourth member row 'Wall Tablet' for that login.)

-- ============================================================================
-- NEGATIVE TESTS — prove strangers see nothing. All commented; run pieces
-- by hand in the SQL editor after the schema + claim steps.
--
-- 1) RLS is on everywhere (expect rowsecurity = true for all six tables):
-- select tablename, rowsecurity from pg_tables
--  where schemaname = 'public'
--    and tablename in ('households','members','household_members',
--                      'items','comments','completions');
--
-- 2) Policy list (expect only `authenticated` policies, none for anon):
-- select tablename, policyname, roles, cmd from pg_policies
--  where schemaname = 'public' order by tablename, policyname;
--
-- 3) Simulate a logged-out visitor (expect: permission denied or 0 rows):
-- begin;
--   set local role anon;
--   select count(*) from public.items;
-- rollback;
--
-- 4) Simulate a signed-in stranger who belongs to no household
--    (expect 0 from both counts):
-- begin;
--   set local role authenticated;
--   set local request.jwt.claims =
--     '{"sub":"99999999-9999-9999-9999-999999999999","role":"authenticated"}';
--   select count(*) from public.items;
--   select count(*) from public.members;
-- rollback;
--
-- 5) Simulate Jesse after the claim step (expect 1 household, 3 members):
-- begin;
--   set local role authenticated;
--   set local request.jwt.claims =
--     '{"sub":"PASTE-JESSE-AUTH-UUID-HERE","role":"authenticated"}';
--   select count(*) from public.households;
--   select count(*) from public.members;
-- rollback;
-- ============================================================================
