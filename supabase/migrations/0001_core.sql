-- Seventh Axis core schema: workspaces, robots, cells, programs and runs.
--
-- Safety model: browsers never write programs or approvals directly. The server
-- (service role) builds every program from its plan, and an approval is a run row
-- the server creates and signs. Bridges report progress through report_run(),
-- which only allows forward transitions, so an approval can be used once.

create extension if not exists pgcrypto;

-- Workspaces and members ---------------------------------------------------

create type public.member_role as enum ('owner', 'operator', 'viewer', 'bridge');

create table public.orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 120),
  created_at timestamptz not null default now()
);

create table public.members (
  org_id uuid not null references public.orgs on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  role public.member_role not null,
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index members_user on public.members (user_id);

-- Security definer so policies can call it without recursing through members' own RLS.
create function public.has_role(org uuid, roles public.member_role[] default null)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m
    where m.org_id = org and m.user_id = auth.uid() and (roles is null or m.role = any (roles))
  );
$$;

-- Robots and their bridges -------------------------------------------------

create table public.robots (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs on delete cascade,
  name text not null check (length(trim(name)) between 1 and 80),
  model text not null default 'UR10e',
  -- Address of the controller on the factory network, as the bridge sees it.
  host text not null default '127.0.0.1',
  -- The auth user the paired bridge signs in as.
  bridge_user uuid references auth.users on delete set null,
  last_seen timestamptz,
  created_at timestamptz not null default now()
);
create index robots_org on public.robots (org_id);

create table public.pairing_codes (
  code text primary key,
  robot_id uuid not null references public.robots on delete cascade,
  created_by uuid not null references auth.users on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz
);

-- Cells, programs and runs ---------------------------------------------------

create table public.cells (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs on delete cascade,
  name text not null check (length(trim(name)) between 1 and 80),
  definition jsonb not null,
  updated_by uuid references auth.users on delete set null,
  updated_at timestamptz not null default now()
);
create index cells_org on public.cells (org_id);

create table public.programs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs on delete cascade,
  cell_id uuid references public.cells on delete set null,
  instruction text not null,
  plan jsonb not null,
  -- Built by the server from the plan; never accepted from a browser.
  script text not null,
  script_sha256 text not null,
  cycle_seconds numeric not null,
  issues jsonb not null default '[]',
  created_by uuid references auth.users on delete set null,
  created_at timestamptz not null default now()
);
create index programs_org on public.programs (org_id, created_at desc);

create type public.run_status as enum ('approved', 'running', 'finished', 'stopped', 'faulted', 'expired');

create table public.runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs on delete cascade,
  program_id uuid not null references public.programs on delete restrict,
  robot_id uuid not null references public.robots on delete restrict,
  status public.run_status not null default 'approved',
  approved_by uuid not null references auth.users,
  approved_at timestamptz not null default now(),
  -- Ed25519 signature over "run_id.program_id.robot_id.script_sha256.expires_at".
  signature text not null,
  expires_at timestamptz not null,
  started_at timestamptz,
  ended_at timestamptz,
  seconds numeric,
  detail text
);
create index runs_robot on public.runs (robot_id, approved_at desc);
create index runs_org on public.runs (org_id, approved_at desc);

-- Row level security ---------------------------------------------------------

alter table public.orgs enable row level security;
alter table public.members enable row level security;
alter table public.robots enable row level security;
alter table public.pairing_codes enable row level security;
alter table public.cells enable row level security;
alter table public.programs enable row level security;
alter table public.runs enable row level security;

create policy "members see their workspaces" on public.orgs for select to authenticated using (public.has_role(id));
create policy "owners rename workspaces" on public.orgs for update to authenticated
  using (public.has_role(id, '{owner}')) with check (public.has_role(id, '{owner}'));

create policy "members see each other" on public.members for select to authenticated using (public.has_role(org_id));

create policy "members see robots" on public.robots for select to authenticated using (public.has_role(org_id));
create policy "owners add robots" on public.robots for insert to authenticated
  with check (public.has_role(org_id, '{owner}') and bridge_user is null);
create policy "owners edit robots" on public.robots for update to authenticated
  using (public.has_role(org_id, '{owner}')) with check (public.has_role(org_id, '{owner}'));
create policy "owners remove robots" on public.robots for delete to authenticated using (public.has_role(org_id, '{owner}'));

-- pairing_codes: no client policies; create_pairing_code() and the server only.

create policy "members see cells" on public.cells for select to authenticated using (public.has_role(org_id));
create policy "operators add cells" on public.cells for insert to authenticated
  with check (public.has_role(org_id, '{owner,operator}') and updated_by = auth.uid());
create policy "operators edit cells" on public.cells for update to authenticated
  using (public.has_role(org_id, '{owner,operator}')) with check (public.has_role(org_id, '{owner,operator}') and updated_by = auth.uid());
create policy "owners remove cells" on public.cells for delete to authenticated using (public.has_role(org_id, '{owner}'));

-- programs and runs: read-only for clients. The server inserts them.
create policy "members see programs" on public.programs for select to authenticated using (public.has_role(org_id));
create policy "members see runs" on public.runs for select to authenticated using (public.has_role(org_id));

-- Functions clients may call ---------------------------------------------------

-- Creates a workspace with the caller as its owner.
create function public.create_org(org_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  new_id uuid;
begin
  if auth.uid() is null then
    raise exception 'sign in first';
  end if;
  insert into public.orgs (name) values (org_name) returning id into new_id;
  insert into public.members (org_id, user_id, role) values (new_id, auth.uid(), 'owner');
  return new_id;
end;
$$;

-- A short one-time code an owner types into a bridge to pair it with a robot.
create function public.create_pairing_code(robot uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  org uuid;
  new_code text;
begin
  select r.org_id into org from public.robots r where r.id = robot;
  if org is null or not public.has_role(org, '{owner}') then
    raise exception 'only an owner can pair a bridge';
  end if;
  -- 8 characters from an alphabet without look-alikes (no 0/O, 1/I/L).
  select string_agg(substr('23456789ABCDEFGHJKMNPQRSTUVWXYZ', 1 + (get_byte(b, i) % 31), 1), '')
    into new_code
    from (select gen_random_bytes(8) as b) r, generate_series(0, 7) as i;
  delete from public.pairing_codes where robot_id = robot and used_at is null;
  insert into public.pairing_codes (code, robot_id, created_by, expires_at)
    values (new_code, robot, auth.uid(), now() + interval '15 minutes');
  return new_code;
end;
$$;

-- The bridge reports a run's progress. Only the bridge paired with the run's robot
-- may call it, and only forward: approved -> running -> finished/stopped/faulted.
create function public.report_run(run uuid, new_status public.run_status, run_seconds numeric default null, run_detail text default null)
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
  elsif r.status = 'approved' and new_status = 'expired' then
    update public.runs set status = 'expired', ended_at = now(), detail = run_detail where id = run;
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

-- The bridge's heartbeat.
create function public.bridge_seen(robot uuid)
returns void language sql security definer set search_path = public as $$
  update public.robots set last_seen = now() where id = robot and bridge_user = auth.uid();
$$;

revoke all on function public.create_org(text) from public, anon;
revoke all on function public.create_pairing_code(uuid) from public, anon;
revoke all on function public.report_run(uuid, public.run_status, numeric, text) from public, anon;
revoke all on function public.bridge_seen(uuid) from public, anon;
grant execute on function public.create_org(text) to authenticated;
grant execute on function public.create_pairing_code(uuid) to authenticated;
grant execute on function public.report_run(uuid, public.run_status, numeric, text) to authenticated;
grant execute on function public.bridge_seen(uuid) to authenticated;

-- Live robot channel: private Realtime topic "robot:<id>" ------------------------
-- Any member may listen and send (the bridge streams state; anyone may send Stop).
-- A "run" message only names a run id: the bridge fetches the signed run itself.

create policy "members use their robot channels" on realtime.messages for select to authenticated using (
  realtime.topic() like 'robot:%'
  and exists (select 1 from public.robots r where 'robot:' || r.id::text = realtime.topic() and public.has_role(r.org_id))
);
create policy "members send on their robot channels" on realtime.messages for insert to authenticated with check (
  realtime.topic() like 'robot:%'
  and exists (select 1 from public.robots r where 'robot:' || r.id::text = realtime.topic() and public.has_role(r.org_id))
);
