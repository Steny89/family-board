-- Family Board: task priority (Low / Medium / High / Urgent).
-- Run once in the Supabase SQL Editor. Safe to re-run.
alter table public.items
  add column if not exists priority text not null default 'medium'
  check (priority in ('low', 'medium', 'high', 'urgent'));

create index if not exists idx_items_household_priority
  on public.items (household_id, status, priority, sort_order);
