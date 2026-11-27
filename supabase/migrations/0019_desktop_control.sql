-- Claude driving Kata for Windows, live (src/shared/desktop.ts).
--
-- The Kata connector sends a command to the user's own Realtime channel, desktop:<user id>,
-- through Realtime's broadcast API with the secret key. Each desktop app signed in as that
-- user listens on it, carries the command out on screen, and writes its answer to
-- desktop_replies, which the connector reads back and deletes. desktops says which PCs are
-- listening now, so the connector can say at once when none is.
--
-- Nobody else can listen on or send to someone's channel, and a user can only write rows
-- for themself. The commands only show things (open a page, play a plan in the simulator);
-- none approves, runs or changes anything.

create policy "users listen on their own desktop channel" on realtime.messages for select to authenticated using (
  realtime.topic() = 'desktop:' || auth.uid()::text
);

-- PCs running Kata for Windows with Claude's control on, as last seen.
create table public.desktops (
  user_id uuid not null references auth.users on delete cascade default auth.uid(),
  device_id text not null check (char_length(device_id) between 8 and 64),
  name text not null check (char_length(name) <= 100),
  version text not null check (char_length(version) <= 32),
  seen_at timestamptz not null default now(),
  primary key (user_id, device_id)
);

alter table public.desktops enable row level security;
create policy "users see their desktops" on public.desktops for select to authenticated using (user_id = auth.uid());
create policy "users add their desktops" on public.desktops for insert to authenticated with check (user_id = auth.uid());
create policy "users update their desktops" on public.desktops for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "users remove their desktops" on public.desktops for delete to authenticated using (user_id = auth.uid());

-- A desktop's answer to one command. The connector reads it with the secret key and deletes it.
create table public.desktop_replies (
  id uuid primary key,
  user_id uuid not null references auth.users on delete cascade default auth.uid(),
  reply jsonb not null check (pg_column_size(reply) <= 1500000),
  created_at timestamptz not null default now()
);

alter table public.desktop_replies enable row level security;
create policy "users answer their own commands" on public.desktop_replies for insert to authenticated with check (user_id = auth.uid());
