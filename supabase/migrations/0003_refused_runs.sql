-- A bridge that refuses a run (bad signature, changed program, wrong robot) records it
-- straight away instead of leaving it "approved" until it expires.
alter type public.run_status add value if not exists 'refused';
