// Stills for the website, rendered from the digital twin itself: the same arm,
// cell and light everywhere. Dev only (not in the build). Frame a shot with the
// URL, then screenshot the page:
//   /render.html?theme=dark&cam=2.4,1.6,2.6&at=0,0.7,0&reach=0.5,0.35,-0.6,0&grip=0.12&person=1&place=box_r1:pallet_a:0:0

import { CellScene } from "../studio/scene.ts";
import { BENCH_CELL, CellState } from "../studio/cell.ts";
import { isArmModel } from "../studio/arms.ts";
import { solveIK, type Joints } from "../studio/kinematics.ts";
import { HOME_JOINTS } from "../studio/motion.ts";

const q = new URLSearchParams(location.search);
const nums = (key: string, fallback: number[]) => (q.get(key) ?? "").split(",").filter(Boolean).map(Number).concat(fallback.slice((q.get(key) ?? "").split(",").filter(Boolean).length));
const v3 = (key: string, fallback: [number, number, number]) => nums(key, fallback).slice(0, 3) as [number, number, number];

const report = (m: string) => (document.title = `${document.title} | ${m}`.slice(0, 300));
addEventListener("error", (e) => report(`error ${e.message}`));
addEventListener("unhandledrejection", (e) => report(`rejected ${String(e.reason)}`));

// w and h set the still's size in CSS pixels; name saves it through the dev server.
const host = document.getElementById("host")!;
if (q.has("w")) Object.assign(host.style, { width: `${q.get("w")}px`, height: `${q.get("h") ?? q.get("w")}px`, inset: "auto", left: "0", top: "0" });
const scene = new CellScene(host);
// cell=bench shows the UR3e bench cell instead of cell 1.
if (q.get("cell") === "bench") scene.setCell(BENCH_CELL, new CellState(BENCH_CELL.objects));
// arm=UR20 shows that arm alone on an empty floor.
const arm = q.get("arm");
if (isArmModel(arm)) scene.setCell({ v: 1, name: arm, description: "", arm, stations: [], objects: [] }, new CellState([]));
// place=box_r1:pallet_a:0:0,box_b1:pallet_a:1:0 moves objects before the shot.
const state = CellState.initial();
for (const spec of (q.get("place") ?? "").split(",").filter(Boolean)) {
  const [id, location, slot = "0", layer = "0"] = spec.split(":");
  const o = state.objects.get(id);
  if (o) Object.assign(o, { location, slot: Number(slot), layer: Number(layer) });
}
scene.syncObjects(state);

let joints: Joints = HOME_JOINTS;
if (q.has("reach")) {
  const [x, y, z, yaw] = nums("reach", [0.5, 0.3, 0.5, 0]);
  joints = solveIK({ x, y, z, yaw }) ?? HOME_JOINTS;
}
// joints=0,-1.2,1.4,-1.8,-1.57,0 poses the arm directly, in radians.
if (q.has("joints")) joints = nums("joints", [...HOME_JOINTS]).slice(0, 6) as Joints;
scene.setRobot(joints, Number(q.get("grip") ?? 0.2));

scene.photo({
  theme: q.get("theme") === "light" ? "light" : "dark",
  camera: v3("cam", [2.4, 1.6, 2.6]),
  target: v3("at", [0, 0.7, 0]),
  fov: Number(q.get("fov") ?? 34),
});

// person=x,z stands someone in the cell; ring=1 shows the reach envelope.
scene.stage({
  person: q.has("person") ? (nums("person", [1.2, 1.2]).slice(0, 2) as [number, number]) : undefined,
  ring: q.get("ring") === "1",
});

const frame = () => {
  scene.render(0);
  requestAnimationFrame(frame);
};
frame();
void scene.assets.then(() =>
  setTimeout(() => {
    document.title = "ready";
    const name = q.get("name");
    if (!name) return;
    scene.render(0);
    host.querySelector("canvas")!.toBlob(async (blob) => {
      const res = await fetch(`/__render?name=${name}`, { method: "POST", body: blob });
      document.title = res.ok ? `saved ${name}` : "save failed";
    }, "image/png");
  }, 2500),
);
