-- Family Board: stable task numbers (#1, #2, ... shown on tiles,
-- in the task modal, and in the due-date banner).
--
-- Run once in Supabase dashboard -> SQL Editor -> New query -> Run.
-- Existing tasks are numbered in creation order; new tasks take the
-- next number from the sequence automatically. Numbers never change
-- and are never reused, even if a task is deleted.
-- Until this runs, the app derives numbers from creation order
-- (which can shift if an older task is deleted).

alter table public.items
  add column if not exists task_number bigint;

create sequence if not exists public.items_task_number_seq;

-- Backfill anything unnumbered, oldest first, continuing after the
-- highest number already assigned (so re-running is harmless).
with base as (
  select coalesce(max(task_number), 0) as max_n from public.items
),
numbered as (
  select id,
         row_number() over (order by created_at, id) as rn
  from public.items
  where task_number is null
)
update public.items i
set task_number = base.max_n + numbered.rn
from numbered, base
where i.id = numbered.id;

alter sequence public.items_task_number_seq
  owned by public.items.task_number;

select setval(
  'public.items_task_number_seq',
  coalesce((select max(task_number) from public.items), 0) + 1,
  false
);

alter table public.items
  alter column task_number set default nextval('public.items_task_number_seq'),
  alter column task_number set not null;

create unique index if not exists idx_items_task_number
  on public.items (task_number);
