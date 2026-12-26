-- Family Board: multi-day weekly repeats (e.g. Sunday/Wednesday/Friday).
-- Run once in Supabase SQL Editor. Safe to re-run.
-- repeat_weekday stays as the first selected day (fallback for older
-- clients / the board API before it is redeployed).
alter table public.items add column if not exists repeat_weekdays integer[];
update public.items
  set repeat_weekdays = array[repeat_weekday]
  where repeat_type = 'weekly'
    and repeat_weekday is not null
    and (repeat_weekdays is null or cardinality(repeat_weekdays) = 0);
alter table public.items drop constraint if exists items_repeat_weekdays_check;
alter table public.items add constraint items_repeat_weekdays_check
  check (
    repeat_weekdays is null
    or (
      cardinality(repeat_weekdays) between 1 and 7
      and repeat_weekdays <@ array[0,1,2,3,4,5,6]
    )
  );
