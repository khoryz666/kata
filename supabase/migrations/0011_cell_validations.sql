-- A cell's safety validation, signed off by Seventh Axis before any run on a real robot.
--
-- The integrator validates the cell on site (risk assessment to ISO 12100, safeguarding,
-- the controller's safety configuration). A workspace owner records that here; a Seventh
-- Axis admin (allowed_emails.admin) reviews it with a second factor and approves or
-- rejects it (api/validations.ts). The record is bound to the cell's definition as it was
-- submitted: editing the cell afterwards needs a new validation (api/approve.ts checks).
-- Writes only go through the API (service role); members can read their own workspace's.

create type public.validation_status as enum ('submitted', 'approved', 'rejected');

create table public.cell_validations (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs on delete cascade,
  cell_id uuid not null references public.cells on delete cascade,
  -- sha256 of the cell's definition (jsonb text) when submitted.
  definition_sha256 text not null check (definition_sha256 ~ '^[0-9a-f]{64}$'),
  safeguarding text not null check (safeguarding in ('fenced', 'scanner', 'collaborative')),
  risk_assessment_ref text not null check (char_length(risk_assessment_ref) between 3 and 200),
  integrator text not null check (char_length(integrator) between 2 and 120),
  validated_on date not null,
  -- The controller's safety configuration checksum, as shown on the teach pendant.
  safety_checksum text not null check (safety_checksum ~ '^[0-9A-Za-z]{4,64}$'),
  status public.validation_status not null default 'submitted',
  submitted_by uuid not null references auth.users,
  submitted_at timestamptz not null default now(),
  reviewed_by uuid references auth.users,
  reviewed_at timestamptz,
  review_note text check (review_note is null or char_length(review_note) <= 500)
);

create index cell_validations_cell on public.cell_validations (cell_id, submitted_at desc);
create index cell_validations_pending on public.cell_validations (status, submitted_at) where status = 'submitted';

alter table public.cell_validations enable row level security;

-- Read-only for the workspace; no insert, update or delete policies, so only the API writes.
create policy "members see their cells' validations" on public.cell_validations
  for select to authenticated using (public.has_role(org_id));
