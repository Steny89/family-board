-- Family Board: combo assignees (either-of and together pairs).
-- Run once in the Supabase SQL Editor. Safe to re-run.
-- Singles stay in assignee_member_id; combos go in assignee_group.
-- Existing null assignee_member_id rows keep displaying as Mom or Dad.
alter table public.items
  add column if not exists assignee_group text;

alter table public.items
  drop constraint if exists items_assignee_group_check;
alter table public.items
  add constraint items_assignee_group_check
  check (assignee_group is null or assignee_group in (
    'mom_or_dad', 'mom_or_sereane', 'dad_or_sereane',
    'mom_and_dad', 'mom_and_sereane', 'dad_and_sereane'
  ));

alter table public.items
  drop constraint if exists items_assignee_one_kind_check;
alter table public.items
  add constraint items_assignee_one_kind_check
  check (assignee_member_id is null or assignee_group is null);
