-- Family Board: add 'homework' task Type (for Sereane).
-- Run once in the Supabase SQL Editor. Safe to re-run.
alter table public.items drop constraint if exists items_category_check;
alter table public.items
  add constraint items_category_check
  check (category in ('project', 'fix', 'buy', 'errand', 'chore', 'homework'));
