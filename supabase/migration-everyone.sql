-- Family Board: add 'everyone' assignee (Jesse + Kristen + Sereane together).
-- Run once in the Supabase SQL Editor. Safe to re-run.
alter table public.items drop constraint if exists items_assignee_group_check;
alter table public.items
  add constraint items_assignee_group_check
  check (assignee_group is null or assignee_group in (
    'mom_or_dad', 'mom_or_sereane', 'dad_or_sereane',
    'mom_and_dad', 'mom_and_sereane', 'dad_and_sereane', 'everyone'
  ));
