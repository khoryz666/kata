# Kata

Kata is the first product of [Seventh Axis](https://seventh-axis.vercel.app). *Kata* is Malay for "word" and Japanese for a rehearsed movement: factory staff describe a robot task in plain English, and the Studio plans it, checks every move in a digital twin, waits for a named person to approve it, and only then runs it on a Universal Robots arm.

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
| `studio.html`, `src/studio/` | The Studio, Kata's planning and simulation workspace: the 3D cell, kinematics for six UR arms, the program interpreter with reach, clearance and payload checks and route search, cell editing by language, physics, URScript export. Also served as the public demo at `/studio` |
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

The Gemini planner works for anonymous visitors only under strict limits, and only when Redis (`KV_REST_API_*` or `UPSTASH_REDIS_REST_*`) is configured: 10 requests per IP per 10 minutes and 500 per day across everyone, answered with 429 beyond that. Without Redis the limits can't be enforced, so anonymous requests get 401 and the demo says it can't plan. Signed-in access-list users keep their own limit (30 per 10 minutes). Kata only plans with the AI planner: when it is unavailable, busy or doesn't answer, the Studio says so and nothing is planned.

## Claude connector (/mcp)

Kata is also a remote MCP server, so Claude (claude.ai and Claude Desktop custom connectors, or
Claude Code) can work in a user's Kata workspaces: list and describe cells, learn the step
language, simulate plans in the Studio's own simulator, export URScript, and save programs. It
can't approve or run anything: a saved program waits for an operator, and only an approval in
Kata reaches a robot. The server is `api/mcp.ts` (protocol and tools in `api/_lib/mcp.ts`):
stateless Streamable HTTP, protocol versions 2025-03-26 to 2026-07-28.

People sign in with their Kata accounts through Supabase Auth's OAuth 2.1 server (beta), and
approve Claude on Kata's consent page. To switch it on, in the Supabase dashboard:

1. Authentication > OAuth Server: enable the OAuth 2.1 server, and turn on dynamic client
   registration (claude.ai registers itself).
2. Set its Authorization Path to `/oauth/consent`. It is joined to the Site URL (Authentication >
   URL Configuration), which must then be the site's origin, for example `https://kata.example`,
   so that consent lands on `https://kata.example/oauth/consent`.
3. Switch the project to asymmetric JWT signing keys if it still uses HS256 (recommended for OAuth).

Then add `https://<your Kata domain>/mcp` as a custom connector in Claude. Only Kata users on the
access list can sign in, and only tokens issued to an OAuth client are accepted (the app's own
session tokens aren't). `MCP_CLIENT_IDS` (comma-separated) limits it to named OAuth clients.
Supabase issues every token for the audience `authenticated`, so the connector can't check that a
token was issued for it alone; `MCP_CLIENT_IDS` is the way to narrow it. Calls are limited to 120
per user per 10 minutes.

### Showing it live in Kata for Windows

Four more tools let Claude drive the user's Kata for Windows (the `kata-desktop` repository) while
the user watches: `play_in_kata` plays a plan or a saved program in the Studio's simulator,
`control_kata_playback` plays, pauses, restarts or holds a step, `show_in_kata` opens a page, and
`look_at_kata` returns what the window shows plus a screenshot. They only show things. The command
protocol is `src/shared/desktop.ts`. The connector broadcasts each command on the user's own
private Realtime channel `desktop:<user id>` (`api/_lib/desktop.ts`), the desktop app carries it
out and writes its answer to `desktop_replies`, and `desktops` records which PCs are listening
(`supabase/migrations/0019_desktop_control.sql`). The Studio's side is at the end of
`src/studio/main.ts`, and the pages' link to the desktop app is `src/app/desktop.ts`.

## Credits

UR3e, UR5e, UR10e and UR16e meshes from [Universal Robots](https://github.com/UniversalRobots/Universal_Robots_ROS2_Description) (BSD-3-Clause, see `public/models/LICENSES.txt`; `scripts/ur-model.py` builds a model from UR's files). The UR20 and UR30 meshes are © 2023 Universal Robots A/S and are not BSD: their use is subject to UR's [Terms and Conditions for Use of Graphical Documentation](public/models/UR_GRAPHICAL_DOCUMENTATION_TERMS.txt); boxes, crate and lighting from [Poly Haven](https://polyhaven.com) (CC0). Physics by [Rapier](https://rapier.rs) (Apache-2.0). Typefaces: Barlow and Barlow Semi Condensed (SIL Open Font License).

Proprietary. © 2026 Seventh Axis. All rights reserved.
