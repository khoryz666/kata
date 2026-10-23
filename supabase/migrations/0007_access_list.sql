-- Seventh Axis access list: Kata and Heimdall are open only to emails listed here.
-- Sign-ups from other emails are refused, and both apps and their APIs check the
-- list on every visit, so removing a row (or a product from it) takes access away.

create table if not exists public.allowed_emails (
  email text primary key check (email = lower(email)),
  products text[] not null default '{kata,heimdall}' check (products <@ '{kata,heimdall}'),
  note text,
  added_at timestamptz not null default now()
);

-- No policies: only the service role and the functions below can read it.
alter table public.allowed_emails enable row level security;

-- Is the signed-in caller allowed into this product?
create or replace function public.is_allowed(product text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.allowed_emails a
    where a.email = lower(auth.jwt() ->> 'email') and product = any (a.products)
  );
$$;

revoke all on function public.is_allowed(text) from public, anon;
grant execute on function public.is_allowed(text) to authenticated, service_role;

-- Refuse to create an account for an email that isn't on the list.
create or replace function public.enforce_access_list()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.allowed_emails where email = lower(new.email)) then
    raise exception 'not_on_access_list' using hint = 'Ask Seventh Axis to add this email.';
  end if;
  return new;
end;
$$;

drop trigger if exists enforce_access_list on auth.users;
create trigger enforce_access_list
  before insert on auth.users
  for each row execute function public.enforce_access_list();

insert into public.allowed_emails (email, note) values
  ('zishaanahmedkhan07@gmail.com', 'Founder'),
  ('iamzishaan@gmail.com', 'Founder')
on conflict (email) do nothing;
