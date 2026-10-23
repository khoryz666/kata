-- API keys for Kata and Heimdall, set by admins from /admin and kept in Supabase
-- Vault (encrypted at rest). Only the service role can call these functions; the
-- admin page can set, replace and clear a key but never read it back. Servers read
-- a key here first and fall back to their environment variable.

create table if not exists public.app_secret_meta (
  name text primary key,
  last4 text not null,
  updated_by text not null,
  updated_at timestamptz not null default now()
);

-- No policies: service role only.
alter table public.app_secret_meta enable row level security;

create or replace function public.set_app_secret(secret_name text, secret_value text, changed_by text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing uuid;
begin
  select id into existing from vault.secrets where name = 'app:' || secret_name;
  if existing is null then
    perform vault.create_secret(secret_value, 'app:' || secret_name, 'Set from the Seventh Axis admin page');
  else
    perform vault.update_secret(existing, secret_value);
  end if;
  insert into public.app_secret_meta (name, last4, updated_by, updated_at)
  values (secret_name, right(secret_value, 4), changed_by, now())
  on conflict (name) do update set last4 = excluded.last4, updated_by = excluded.updated_by, updated_at = excluded.updated_at;
end;
$$;

create or replace function public.get_app_secret(secret_name text)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'app:' || secret_name;
$$;

create or replace function public.clear_app_secret(secret_name text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from vault.secrets where name = 'app:' || secret_name;
  delete from public.app_secret_meta where name = secret_name;
$$;

revoke all on function public.set_app_secret(text, text, text) from public, anon, authenticated;
revoke all on function public.get_app_secret(text) from public, anon, authenticated;
revoke all on function public.clear_app_secret(text) from public, anon, authenticated;
grant execute on function public.set_app_secret(text, text, text) to service_role;
grant execute on function public.get_app_secret(text) to service_role;
grant execute on function public.clear_app_secret(text) to service_role;
