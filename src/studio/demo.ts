// The public demo at /demo: the Studio with the demo cell and no sign-in.
export const isDemo = location.pathname === "/demo";

/**
 * What the demo shows but doesn't give: each locked control says what it does once
 * you're signed in, so the demo explains the whole product.
 */
export const LOCKED = {
  program: {
    title: "Program",
    text: "Plan for your own cells, save programs to your workspace, and request approval to run them.",
  },
  approvals: {
    title: "Approvals",
    text: "Review the simulation and sign one run of a program on one robot. Every run on a real arm is approved by a named person.",
  },
  robots: {
    title: "Robots",
    text: "Pair a bridge with your Universal Robots arm, see its live state, and stop a program from here.",
  },
  cells: {
    title: "Cells",
    text: "Lay out your own cells: stations, parts, signals, and the safety validation Seventh Axis signs off.",
  },
  runs: {
    title: "Runs",
    text: "Every approval and what the robot did with it, as a log that can't be edited.",
  },
  team: {
    title: "Team",
    text: "Invite your team as owners, operators or viewers.",
  },
  live: {
    title: "Live robot",
    text: "Watch your real robot move in the twin, with its safety state and a network Stop.",
  },
  save: {
    title: "Save program",
    text: "Keep programs in your workspace. The server writes the robot's script from the plan and checks it again.",
  },
  approve: {
    title: "Approve and run",
    text: "Approve one run on one of your robots. The bridge checks the signature, refuses anything changed or reused, and someone at the cell confirms the start.",
  },
} as const;

export type LockedFeature = keyof typeof LOCKED;

/** The app's screens, in its own order, for the Studio's top bar. */
export const APP_SCREENS: { id: LockedFeature; href: string }[] = [
  { id: "program", href: "/app#/program" },
  { id: "approvals", href: "/app#/approvals" },
  { id: "robots", href: "/app#/robots" },
  { id: "cells", href: "/app#/cells" },
  { id: "runs", href: "/app#/runs" },
  { id: "team", href: "/app#/team" },
];
