-- An append-only record of who did what to a workspace's robots, cells and runs.
--
-- Triggers write it, so it catches every change: the browser's own edits under row-level
-- security as well as the API's. The API adds the admin actions it alone performs (access
-- list, API keys). Nothing can update or delete a row, not even the service role: a
-- trigger refuses it. Owners read their workspace's events.

create table public.audit_events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  -- No foreign key: a workspace's history outlives the workspace (and its cascading deletes are logged too).
  org_id uuid,
  -- Who did it: the signed-in user, or the user a row names (approved_by, submitted_by, ...).
  actor uuid,
  actor_email text,
  action text not null check (char_length(action) between 3 and 60),
  target_id text,
  detail jsonb not null default '{}'
);

create index audit_events_org on public.audit_events (org_id, at desc);

alter table public.audit_events enable row level security;
create policy "owners read their workspace's audit log" on public.audit_events
  for select to authenticated using (org_id is not null and public.has_role(org_id, '{owner}'));

create or replace function public.audit_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'audit_events is append-only';
end $$;

create trigger audit_events_append_only before update or delete on public.audit_events
  for each row execute function public.audit_append_only();
create trigger audit_events_no_truncate before truncate on public.audit_events
  for each statement execute function public.audit_append_only();

-- One writer for every trigger below.
create or replace function public.audit(p_org uuid, p_actor uuid, p_action text, p_target text, p_detail jsonb)
returns void language sql security definer set search_path = public as $$
  insert into public.audit_events (org_id, actor, action, target_id, detail)
  values (p_org, p_actor, p_action, p_target, coalesce(p_detail, '{}'::jsonb));
$$;
revoke all on function public.audit(uuid, uuid, text, text, jsonb) from public, anon, authenticated;

-- Runs: approved (insert), then every status change the bridge reports.
create or replace function public.audit_runs() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform public.audit(new.org_id, new.approved_by, 'run.approved', new.id::text,
      jsonb_build_object('program', new.program_id, 'robot', new.robot_id, 'expires_at', new.expires_at));
  elsif new.status is distinct from old.status then
    perform public.audit(new.org_id, auth.uid(), 'run.' || new.status::text, new.id::text,
      jsonb_build_object('robot', new.robot_id, 'seconds', new.seconds, 'detail', new.detail));
  end if;
  return null;
end $$;
create trigger runs_audit after insert or update on public.runs for each row execute function public.audit_runs();

-- Cells: created, edited (with whether the safeguarding changed), removed.
create or replace function public.audit_cells() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform public.audit(new.org_id, auth.uid(), 'cell.created', new.id::text, jsonb_build_object('name', new.name));
  elsif tg_op = 'UPDATE' then
    if new.definition is distinct from old.definition or new.name is distinct from old.name then
      perform public.audit(new.org_id, auth.uid(), 'cell.edited', new.id::text, jsonb_build_object(
        'name', new.name,
        'safeguarding_from', old.definition->>'safeguarding',
        'safeguarding_to', new.definition->>'safeguarding'));
    end if;
  else
    perform public.audit(old.org_id, auth.uid(), 'cell.removed', old.id::text, jsonb_build_object('name', old.name));
  end if;
  return null;
end $$;
create trigger cells_audit after insert or update or delete on public.cells for each row execute function public.audit_cells();

-- Robots: added, address or model changed, bridge paired or unpaired, removed.
create or replace function public.audit_robots() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform public.audit(new.org_id, auth.uid(), 'robot.added', new.id::text, jsonb_build_object('name', new.name, 'model', new.model));
  elsif tg_op = 'UPDATE' then
    if new.bridge_user is distinct from old.bridge_user then
      perform public.audit(new.org_id, auth.uid(), case when new.bridge_user is null then 'robot.unpaired' else 'robot.paired' end, new.id::text, '{}');
    end if;
    if new.host is distinct from old.host or new.model is distinct from old.model or new.simulated is distinct from old.simulated then
      perform public.audit(new.org_id, auth.uid(), 'robot.edited', new.id::text, jsonb_build_object(
        'host', new.host, 'model', new.model, 'simulated', new.simulated));
    end if;
  else
    perform public.audit(old.org_id, auth.uid(), 'robot.removed', old.id::text, jsonb_build_object('name', old.name));
  end if;
  return null;
end $$;
create trigger robots_audit after insert or update or delete on public.robots for each row execute function public.audit_robots();

-- Safety validations: submitted, then approved or rejected by Seventh Axis.
create or replace function public.audit_validations() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform public.audit(new.org_id, new.submitted_by, 'validation.submitted', new.id::text,
      jsonb_build_object('cell', new.cell_id, 'safeguarding', new.safeguarding, 'risk_assessment', new.risk_assessment_ref));
  elsif new.status is distinct from old.status then
    perform public.audit(new.org_id, new.reviewed_by, 'validation.' || new.status::text, new.id::text,
      jsonb_build_object('cell', new.cell_id, 'note', new.review_note));
  end if;
  return null;
end $$;
create trigger cell_validations_audit after insert or update on public.cell_validations for each row execute function public.audit_validations();
