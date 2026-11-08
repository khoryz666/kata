-- A bridge's sign-in dies with its pairing. Removing a robot, unpairing its bridge
-- (bridge_user set to null by an owner) or pairing a new one deletes the old bridge
-- user. That revokes its refresh token, and its workspace membership goes with it
-- (members.user_id cascades). Before this, removing a robot left the bridge user as a
-- member, so a copied token kept reading the workspace.

create or replace function public.revoke_bridge() returns trigger
language plpgsql security definer set search_path = public, auth as $$
begin
  if old.bridge_user is not null and (tg_op = 'DELETE' or new.bridge_user is distinct from old.bridge_user) then
    delete from auth.users where id = old.bridge_user;
  end if;
  return null;
end $$;

create trigger robots_revoke_bridge after update of bridge_user or delete on public.robots
  for each row execute function public.revoke_bridge();

-- Bridges already orphaned by removed robots: bridge members with no robot pointing at them.
delete from auth.users u
where exists (select 1 from public.members m where m.user_id = u.id and m.role = 'bridge')
  and not exists (select 1 from public.robots r where r.bridge_user = u.id);
