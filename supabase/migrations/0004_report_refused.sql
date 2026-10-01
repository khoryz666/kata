-- report_run: also allow approved -> refused (separate file: a new enum value can't be
-- used in the transaction that adds it).
create or replace function public.report_run(run uuid, new_status public.run_status, run_seconds numeric default null, run_detail text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  r public.runs;
begin
  select * into r from public.runs where id = run for update;
  if r.id is null then
    raise exception 'no such run';
  end if;
  if not exists (select 1 from public.robots b where b.id = r.robot_id and b.bridge_user = auth.uid()) then
    raise exception 'not the bridge for this robot';
  end if;
  if r.status = 'approved' and new_status = 'running' then
    if r.expires_at < now() then
      update public.runs set status = 'expired', ended_at = now() where id = run;
      raise exception 'approval expired';
    end if;
    update public.runs set status = 'running', started_at = now() where id = run;
  elsif r.status = 'approved' and new_status in ('expired', 'refused') then
    update public.runs set status = new_status, ended_at = now(), detail = run_detail where id = run;
  elsif r.status = 'running' and new_status in ('finished', 'stopped', 'faulted') then
    update public.runs
      set status = new_status, ended_at = now(), seconds = run_seconds, detail = run_detail
      where id = run;
  else
    raise exception 'run is %, cannot become %', r.status, new_status;
  end if;
  update public.robots set last_seen = now() where id = r.robot_id;
end;
$$;
