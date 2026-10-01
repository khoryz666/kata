-- Show teammates by email (the run log names who approved each run), and let the
-- server find an existing account by email when an owner invites someone.

alter table public.members add column if not exists email text;

update public.members m set email = u.email from auth.users u where u.id = m.user_id and m.email is null;

create or replace function public.create_org(org_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  new_id uuid;
begin
  if auth.uid() is null then
    raise exception 'sign in first';
  end if;
  insert into public.orgs (name) values (org_name) returning id into new_id;
  insert into public.members (org_id, user_id, role, email) values (new_id, auth.uid(), 'owner', auth.email());
  return new_id;
end;
$$;

-- Server only: the id of the account with this email, if there is one.
create or replace function public.user_id_by_email(address text)
returns uuid language sql stable security definer set search_path = public, auth as $$
  select id from auth.users where lower(email) = lower(address) limit 1;
$$;
revoke all on function public.user_id_by_email(text) from public, anon, authenticated;
grant execute on function public.user_id_by_email(text) to service_role;

-- Owners may change a teammate's role or remove them, but never their own owner role.
create policy "owners change roles" on public.members for update to authenticated
  using (public.has_role(org_id, '{owner}') and user_id <> auth.uid())
  with check (public.has_role(org_id, '{owner}') and role <> 'bridge');
create policy "owners remove members" on public.members for delete to authenticated
  using (public.has_role(org_id, '{owner}') and user_id <> auth.uid());
