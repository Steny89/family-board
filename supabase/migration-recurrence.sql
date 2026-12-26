-- Family Board: weekly/monthly repeats (in addition to daily).
-- Run once in Supabase SQL Editor. Safe to re-run.
alter table public.items add column if not exists repeat_type text not null default 'none';
alter table public.items add column if not exists repeat_weekday integer;
alter table public.items add column if not exists repeat_monthday integer;
update public.items set repeat_type='daily' where daily and repeat_type='none';
alter table public.items drop constraint if exists items_repeat_type_check;
alter table public.items add constraint items_repeat_type_check
  check (repeat_type in ('none','daily','weekly','monthly'));
alter table public.items drop constraint if exists items_repeat_weekday_check;
alter table public.items add constraint items_repeat_weekday_check
  check (repeat_weekday is null or repeat_weekday between 0 and 6);
alter table public.items drop constraint if exists items_repeat_monthday_check;
alter table public.items add constraint items_repeat_monthday_check
  check (repeat_monthday is null or repeat_monthday between 1 and 31);
