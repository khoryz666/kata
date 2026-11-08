# Kata system architecture: simulation and export

Notes for whoever changes how the Studio simulates or exports robot programs. Read this before
changing motion, grippers, cells or the URScript export.

## One source of truth per thing

| Thing | Defined in | Used by |
|---|---|---|
| Arm numbers (joints, reach, payload, F/T sensor, link bounds, gripper) | `src/studio/arms.ts` | kinematics, motion, robot, urscript |
| Gripper shape (fingers or vacuum) | `src/studio/gripper.ts` | `robot.ts` (drawing), `motion.ts` (collisions) |
| Move timing: speeds and accelerations | `src/studio/profile.ts` | `motion.ts` (durations), `player.ts` (animation), `urscript.ts` (export) |
| Machine parts (column, spindle head, light) | `cell.ts` `machineParts()` | `scene.ts` (drawing), `stationFixtures()` (collisions) |
| Payload (gripper + part, centre of gravity) | `motion.ts` `payloadCommand()` | the commands, and `urscript.ts` `set_payload` |

If you change a shape or a number, change it at its source. Don't copy it into the scene or the
export.

## Collision check (`motion.ts` `clearOf`)

Every sampled pose of every `moveJ` / `moveL` tests three things:
1. The fingertip point, the gripper's boxes (`gripperBoxes`, closed on the held part or open), and
   the held part, as axis-aligned boxes against `state.obstacles()`.
2. The upper arm, forearm and wrists, as oriented boxes (`armBoxes(q)` with the stored mesh
   bounds) against the same obstacles, using `orientedOverlaps`.
3. The gripper and held part against the arm's own upper arm.

Obstacles marked `beside: true` (a machine's column and head) block moves but are left out of
`highestTop()`, so they don't set the carry height.

## Layout rules the checks enforce

- Slots across the gripper must clear an open finger: about 140 mm pitch for 90 mm billets, and
  250 mm for 200 mm boxes with fingers. The vacuum plate sits inside a box's top.
- Pallets fill back to front (`chooseSlot` breaks ties toward the farthest slot). The sort puts
  each colour where the arm never reaches past another stack.
- Rejects are dropped from 50 mm over a bin's walls, not reached down into.
- A machine's head parks at the column, at least 70 mm behind the vise.

## Timing

Moves are trapezoids (`profile.ts`). A `movej`'s speed is capped so that, with the tool about 70% of
the reach out, the tool stays near the plan's TCP limit. A place runs at approach speed to 15 mm
above the surface (`TOUCH_FROM`), then crawls at `TOUCH_SPEED` under force control.

## On URSim

The force checks and the part-present check stop the program on a real arm. On URSim the bridge
sets input register 65 and they only log. Neither has run on URSim or a controller yet.
