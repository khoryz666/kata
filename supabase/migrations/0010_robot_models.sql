-- Robots are a UR3e or a UR10e, and may be URSim. URSim has no force/torque sensor, so
-- before each run the bridge tells the program to log its force checks instead of
-- stopping (input register 65).

alter table public.robots
  add constraint robots_model check (model in ('UR3e', 'UR10e'));

alter table public.robots
  add column if not exists simulated boolean not null default false;
