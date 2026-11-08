-- Bridge accounts get past the access list.
--
-- 0007's trigger refuses any new auth user whose email isn't in allowed_emails, and that
-- included the user api/pair.ts creates for each bridge (bridge-<robot>-<hex>@bridge...),
-- so pairing failed with not_on_access_list. Bridge users are created only by the server,
-- with app_metadata.bridge = true, which nobody can set from a browser; they get no
-- product access (the apps' is_allowed() still refuses them) and only a "bridge" role in
-- one workspace.

create or replace function public.enforce_access_list()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(new.raw_app_meta_data ->> 'bridge', '') = 'true' then
    return new;
  end if;
  if not exists (select 1 from public.allowed_emails where email = lower(new.email)) then
    raise exception 'not_on_access_list' using hint = 'Ask Seventh Axis to add this email.';
  end if;
  return new;
end;
$$;
