-- Admins manage the access list from Kata's /admin page (api/admin.ts). Being an
-- admin is set here in SQL only; the page can't make or unmake admins.

alter table public.allowed_emails add column if not exists admin boolean not null default false;

update public.allowed_emails set admin = true where email = 'iamzishaan@gmail.com';
