-- The access list's products are now Kata, Meridian and Loom. Meridian replaced Heimdall
-- as Seventh Axis's second product, so anyone who had Heimdall access gets Meridian; the
-- founders get all three. New entries default to Kata only.

alter table public.allowed_emails drop constraint allowed_emails_products_check;

update public.allowed_emails
set products = array(
  select distinct case when p = 'heimdall' then 'meridian' else p end
  from unnest(products) as p
  order by 1
);

update public.allowed_emails
set products = '{kata,meridian,loom}'
where email in ('iamzishaan@gmail.com', 'zishaanahmedkhan07@gmail.com');

alter table public.allowed_emails
  add constraint allowed_emails_products_check check (products <@ '{kata,meridian,loom}'::text[]),
  alter column products set default '{kata}';

comment on column public.allowed_emails.products is 'Seventh Axis products this email may use: kata, meridian, loom.';
