-- Asking for a program to be approved, and sending it back with a reason.
--
-- A program's review is a short record on the program itself: requested (waiting for an
-- owner or operator), or returned (sent back, with the note the author sees). Approval
-- is still a signed run (runs); approving one clears the request. Only the API writes
-- these columns (api/reviews.ts, api/approve.ts), as it writes programs; members read
-- them under the existing "members see programs" policy. Both actions are logged in
-- audit_events by the API.

alter table public.programs
  add column if not exists review_status text check (review_status in ('requested', 'returned')),
  add column if not exists review_note text check (char_length(review_note) <= 1000),
  add column if not exists requested_by uuid references auth.users on delete set null,
  add column if not exists requested_at timestamptz,
  add column if not exists reviewed_by uuid references auth.users on delete set null,
  add column if not exists reviewed_at timestamptz;

-- The Approvals queue: a workspace's requested programs, newest first.
create index if not exists programs_review on public.programs (org_id, review_status, requested_at desc);
