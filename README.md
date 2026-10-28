# Kata

Kata is the first product of [Seventh Axis](https://seventh-axis.vercel.app). *Kata* is Malay for "word" and Japanese for a rehearsed movement: factory staff describe a robot task in English, Bahasa Malaysia or 中文, and the Studio plans it, checks every move in a digital twin, waits for a named person to approve it, and only then runs it on a Universal Robots arm.

The marketing website lives in its own repository, [seventhaxisrobots/seventh-axis](https://github.com/seventhaxisrobots/seventh-axis).

## What's here

| Path | What it is |
| --- | --- |
| `studio.html`, `src/studio/` | The Studio, Kata's planning and simulation workspace: the 3D cell, kinematics and inverse kinematics for the UR10e, motion planning with reach, clearance and payload checks, physics, the offline planner, URScript export. Also served as the public demo at `/studio` |
| `app.html`, `src/app/` | The app: workspaces, robots, cells, programs, runs and team, on Supabase |
| `api/plan.ts` | Turns an instruction and the cell state into a structured plan with Gemini |
| `api/approve.ts`, `src/shared/approval.ts` | Signs an approval for exactly one run of one program on one robot |
| `api/pair.ts`, `api/programs.ts`, `api/invite.ts` | Pairs a bridge with a robot, serves approved programs, invites teammates |
| `bridge/` | The bridge that runs next to a robot: talks to the controller over RTDE, the Dashboard Server and URScript, verifies signatures and refuses anything changed, reused or expired |
| `supabase/migrations/` | Database schema and row-level security |
| `tests/` | Kinematics, planning, physics, cells, approvals and bridge protocol tests |
| `scripts/` | End-to-end robot run against URSim, conveyor feed check |
| `tools/` | One-off model conversion and calibration helpers |

## Run it locally

```bash
npm install
cp .env.example .env.local
npm run dev            # http://localhost:4318/studio.html and /app.html
npm test
npm run build
```

Simulator and bridge:

```bash
npm run ursim          # Universal Robots' official simulator in Docker
npm run bridge -- <pairing-code>
npm run e2e:robot
```

## Deploy

Live at https://kata-seventh-axis.vercel.app (Vercel project `kata`). Import this repository in Vercel (Vite, `npm run build`, output `dist`) and add the variables from `.env.example`. `/` redirects to `/studio`. Bridges pair against `SEVENTH_AXIS_URL`, which defaults to https://kata-seventh-axis.vercel.app.

## Credits

UR10e and UR3e meshes from [Universal Robots](https://github.com/UniversalRobots/Universal_Robots_ROS2_Description) (BSD-3-Clause, see `public/models/LICENSES.txt`); boxes, crate and lighting from [Poly Haven](https://polyhaven.com) (CC0). Physics by [Rapier](https://rapier.rs) (Apache-2.0). Typefaces: Barlow and Barlow Semi Condensed (SIL Open Font License).

Proprietary. © 2026 Seventh Axis. All rights reserved.
