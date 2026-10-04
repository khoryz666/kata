-- What was in the cell when a program was built (it can differ from the cell's starting
-- layout once boxes have been fed or moved). Kept for the record next to the script.
alter table public.programs add column if not exists start_objects jsonb;
