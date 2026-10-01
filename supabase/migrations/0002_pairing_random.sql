-- Supabase keeps pgcrypto in the "extensions" schema: qualify gen_random_bytes.
create or replace function public.create_pairing_code(robot uuid)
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
    from (select extensions.gen_random_bytes(8) as b) r, generate_series(0, 7) as i;
  delete from public.pairing_codes where robot_id = robot and used_at is null;
  insert into public.pairing_codes (code, robot_id, created_by, expires_at)
    values (new_code, robot, auth.uid(), now() + interval '15 minutes');
  return new_code;
end;
$$;
