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

## Safety and security gates (Nov 2026)

What a program passes before a real arm moves, and where each gate lives. SAFETY.md is the
customer-facing version; keep both true to the code.

| Gate | Where |
|---|---|
| Clean simulation (whole arm, gripper, machine parts) | `motion.ts`, `api/approve.ts` (issues must be empty) |
| Safeguarding speed cap (collaborative 250 mm/s) | `cell.ts` `SAFEGUARDING`, `motion.ts`, `api/approve.ts` (`maxLinearSpeed` of the script) |
| Cell safety validation, signed off by a Seventh Axis admin with TOTP (aal2) | `api/validations.ts`, migration 0011, `api/approve.ts` (bound to `cellHash` of the definition) |
| URSim exemption only at a loopback address | `src/shared/hosts.ts`, `api/approve.ts`, `bridge/src/agent.ts` |
| Signed, single-use, 5-minute approval | `src/shared/approval.ts`, `api/approve.ts`, bridge re-verifies |
| Start confirmed at the bridge PC (type START at its console) | `bridge/src/agent.ts` (`Confirm`), `bridge/src/cli.ts` |
| Controller safety mode Normal/Reduced | `bridge/src/robot.ts` |

Other pieces: scanner fields from ISO 13855 (`safety.ts`); security headers in `vercel.json`
(the dev server reads them too); the bridge stores a DPAPI-encrypted refresh token
(`bridge/src/secrets.ts`), never a password; removing or unpairing a robot deletes its bridge
user (migration 0013); every change is in the append-only `audit_events` (migration 0012).
Migrations 0011–0013 must be applied before the code that uses them is deployed.
Not done yet: comparing the controller's live safety checksum with the validated one.

## The program language and its interpreter (Nov 2026, v2)

Read this before changing `shared/plan.ts`, `motion.ts`, `urscript.ts` or `celledit.ts`.

| Thing | Defined in | Notes |
|---|---|---|
| Steps, conditions, selectors, cell edits, the JSON schema, `validatePlan` | `src/shared/plan.ts` | Nothing is dropped silently: refusals go in `Plan.refused`. |
| Part kinds, signals, waypoints, sources, machines' I/O | `cell.ts` (`CellDefinition`) | `KINDS` is refilled by `loadCell()`: the three built-ins plus the cell's `parts`. |
| Running a plan | `motion.ts` `buildProgram` | An interpreter: selectors and conditions are resolved against the simulated cell as it goes. |
| Route search | `motion.ts` `carryTo`, `heightOver` | See below. |
| Loops and conditions in the export | `urscript.ts` | Block commands (`loop`, `if`, `else`, `end`) indent what is inside them. |
| Applying cell edits, auto-layout | `celledit.ts` | Pure: never calls `loadCell`. |
| Plan, apply edits, simulate, ask again | `planner.ts` `planChecked` | Up to two retries with the simulator's findings, AI plans only. |
| Endless programs in the Studio | `production.ts`, `main.ts` `playPass` | Played one pass at a time with `buildProgram(..., { passes: 1, from })`. |

### What is decided where

- **In simulation:** selectors, `count` / `full` / `empty` / `held` / `counter` conditions, `repeat times`
  and `repeat until <those>`. They are unrolled in the export, and the program carries the note
  `sim_decided`.
- **On the controller:** `input` conditions. `if` exports as a real `if`; simulation follows the
  "then" side and dry-runs the other from a snapshot (`branch_unchecked` if that side moves things).
- **Loops with no fixed count** (`forever`, `until <input>`): simulated pass after pass until the
  cell's `signature()` plus the arm's pose repeats. The commands between the two matching points
  become a real `while` loop. With no repeat inside `MAX_LOOPS` passes the export holds the passes
  simulated and the note `loop_unrolled`.
- **Loops that route parts** (`routedLoop`): a body of `if full → swap` guards, one pick by selector
  and `if held … → place` routes is written as routines instead: `pick_<source>()`, one
  `place_<station>_<n>()` for every place on every destination, a counter `n_<station>` each, and
  the `held` tests read from input signals whose `means` equals the test. Every place routine starts
  where the pick ends, finishes back over the pick position, and is checked with all the other
  destinations full (the most that can be in its way). A `held` test with no matching input leaves
  the loop to the repeat search, with the note `route_unmapped`.

A loop only repeats if every station that fills is emptied again: that is what `swap` is for.
`signature()` ignores object ids and (unless the body tests them) counters.

### Routes

`carryTo` tries, in order: over at the height this route needs (`heightOver` looks only at what is
under the tool's track), over at the cell's full clearance height, 15 cm higher, pulled in close to
the base and turned, and by way of home. The first route `check` finds clean is used. If none is,
it takes one that is at least reachable, so the issue reported is the collision. `home()` does the
same with three routes. The checker (`touches`) is the only judge of what collides; the routes are
just candidates.

### Arms

UR5e, UR16e, UR20 and UR30 use UR's nominal kinematics with estimated link envelopes and are drawn
procedurally (`robot.ts`). Check each on URSim before a real arm. Migration 0016 must be applied
before a robot of those models can be registered.
