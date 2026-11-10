-- Robots may also be a UR5e, UR16e, UR20 or UR30. The model check from 0010 only
-- listed the UR3e and UR10e, so replace it with one that allows all six.

alter table public.robots
  drop constraint if exists robots_model;

alter table public.robots
  add constraint robots_model check (model in ('UR3e', 'UR5e', 'UR10e', 'UR16e', 'UR20', 'UR30'));
