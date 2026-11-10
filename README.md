# Kata

Kata is the first product of [Seventh Axis](https://seventh-axis.vercel.app). *Kata* is Malay for "word" and Japanese for a rehearsed movement: factory staff describe a robot task in English, Bahasa Malaysia or 中文, and the Studio plans it, checks every move in a digital twin, waits for a named person to approve it, and only then runs it on a Universal Robots arm.

The marketing website lives in its own repository, [seventhaxisrobots/seventh-axis](https://github.com/seventhaxisrobots/seventh-axis).

## What you can say

- **Tasks:** "Stack the red boxes on pallet A, three high", "Tend the CNC", "Sort by colour".
- **Loops and production:** "Do that five times", "Palletize the conveyor onto pallet A, two layers", "Run production". A loop that comes back to where it started exports as a real URScript loop.
- **Signals:** "Wait for door closed, then turn on the lamp". Signals are named on the cell.
- **Paths:** "Trace a zigzag on the parts table" for glue, sealant or inspection.
- **The cell itself:** "New cell with a UR5e", "Add a pallet on the left", "Add 4 billets to the table", "Use a vacuum gripper".

The simulator checks every move, goes round obstacles where it can, and sends what it can't fix back to the planner before you see it. `system_architecture.md` has the details.

## What's here

| Path | What it is |
| --- | --- |
| `studio.html`, `src/studio/` | The Studio, Kata's planning and simulation workspace: the 3D cell, kinematics for six UR arms, the program interpreter with reach, clearance and payload checks and route search, cell editing by language, physics, the offline planner, URScript export. Also served as the public demo at `/studio` |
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

## Public demo (/demo)

`/demo` opens the Studio on the demo cell with no sign-in, so anyone with the link can try Kata. A banner points to `/app` for people who want their own cells; `/studio`, `/app` and `/admin` are unchanged. In dev, `/demo` is served by a small middleware in `vite.config.ts`; in production, by a rewrite in `vercel.json`.

The Gemini planner works for anonymous visitors only under strict limits, and only when Redis (`KV_REST_API_*` or `UPSTASH_REDIS_REST_*`) is configured: 10 requests per IP per 10 minutes and 500 per day across everyone, answered with 429 beyond that. Without Redis the limits can't be enforced, so anonymous requests get 401 and the demo uses the offline planner. Signed-in access-list users keep their own limit (30 per 10 minutes). The Studio falls back to the offline planner whenever the AI planner is unavailable.

## Credits

UR3e, UR5e, UR10e and UR16e meshes from [Universal Robots](https://github.com/UniversalRobots/Universal_Robots_ROS2_Description) (BSD-3-Clause, see `public/models/LICENSES.txt`; `scripts/ur-model.py` builds a model from UR's files). The UR20 and UR30 meshes are © 2023 Universal Robots A/S and are not BSD: their use is subject to UR's [Terms and Conditions for Use of Graphical Documentation](public/models/UR_GRAPHICAL_DOCUMENTATION_TERMS.txt); boxes, crate and lighting from [Poly Haven](https://polyhaven.com) (CC0). Physics by [Rapier](https://rapier.rs) (Apache-2.0). Typefaces: Barlow and Barlow Semi Condensed (SIL Open Font License).

Proprietary. © 2026 Seventh Axis. All rights reserved.
