// One 3D cell view for the whole app. It moves between screens instead of being
// rebuilt, because browsers allow only a handful of WebGL contexts per page.

import "../styles/studio.css";
import { CellState, DEFAULT_CELL, type CellDefinition } from "../studio/cell.ts";
import { HOME_JOINTS } from "../studio/motion.ts";
import { CellScene, type CameraView } from "../studio/scene.ts";

let scene: CellScene | null = null;
const host = document.createElement("div");
host.className = "canvas stage";
let onFrame: ((dt: number) => void) | null = null;
let shownCell: CellDefinition | null = null;

export function stage(container: HTMLElement): CellScene {
  container.append(host);
  if (!scene) {
    scene = new CellScene(host);
    scene.follow = false;
    scene.setRobot(HOME_JOINTS, 0.24);
    showCell(DEFAULT_CELL);
    let last = performance.now();
    requestAnimationFrame(function frame(now: number) {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      onFrame?.(dt);
      scene!.render(dt);
      requestAnimationFrame(frame);
    });
  }
  return scene;
}

/** What runs every frame: a simulation player, the live twin, or nothing. */
export function animate(fn: ((dt: number) => void) | null): void {
  onFrame = fn;
}

/** Shows a cell in its starting layout (and makes it the cell the planner uses). */
export function showCell(def: CellDefinition): CellState {
  shownCell = def;
  const state = new CellState(def.objects);
  scene!.setCell(def, state);
  // A cell with another arm gets a new arm on the pedestal: stand it at its own home.
  scene!.setRobot(HOME_JOINTS, 0.24);
  scene!.showPath(null);
  return state;
}

export function currentStageCell(): CellDefinition | null {
  return shownCell;
}

/** The Studio's key, so station names stay on or off across the Studio and the app. */
const LABELS_KEY = "kata.labels";

function pressed(button: HTMLButtonElement, on: boolean): void {
  button.setAttribute("aria-pressed", String(on));
}

function tool(text: string, on: boolean, title?: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "tool";
  b.textContent = text;
  if (title) b.title = title;
  pressed(b, on);
  return b;
}

/**
 * The view toolbar above the cell, as in the Studio: standard camera views, station
 * labels, the reach area and the effects setting. `lead` goes first (a screen's own
 * switch), `trail` on the right (status).
 */
export function viewBar(lead: Node[] = [], trail: Node[] = []): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "viewbar";

  const views = document.createElement("div");
  views.className = "views";
  views.setAttribute("role", "group");
  views.setAttribute("aria-label", "Camera");
  const buttons = (["iso", "top", "front", "side"] as CameraView[]).map((v) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "view";
    b.textContent = v[0].toUpperCase() + v.slice(1);
    pressed(b, v === "iso");
    b.addEventListener("click", () => {
      scene!.view(v);
      for (const o of buttons) pressed(o, o === b);
    });
    return b;
  });
  views.append(...buttons);

  const tools = document.createElement("div");
  tools.className = "tools";
  tools.setAttribute("role", "group");
  tools.setAttribute("aria-label", "View");
  let labelsOn = true;
  try {
    labelsOn = localStorage.getItem(LABELS_KEY) !== "0";
  } catch {
    // Storage blocked: labels on.
  }
  const showLabels = (on: boolean) => host.querySelector(".cell-labels")?.classList.toggle("no-names", !on);
  showLabels(labelsOn);
  const labels = tool("Labels", labelsOn);
  labels.addEventListener("click", () => {
    labelsOn = !labelsOn;
    pressed(labels, labelsOn);
    showLabels(labelsOn);
    try {
      localStorage.setItem(LABELS_KEY, labelsOn ? "1" : "0");
    } catch {
      // Storage blocked: the choice lasts until the page reloads.
    }
  });
  let reachOn = true;
  const reach = tool("Reach", reachOn);
  reach.addEventListener("click", () => {
    reachOn = !reachOn;
    pressed(reach, reachOn);
    scene!.setReach(reachOn);
  });
  scene!.setReach(true);
  const effects = tool("Effects", scene!.effects, "Ambient occlusion, soft shadows and the shaded grid. Turn off on slow computers.");
  effects.addEventListener("click", () => {
    scene!.setEffects(!scene!.effects);
    pressed(effects, scene!.effects);
  });
  tools.append(labels, reach, effects);

  const right = document.createElement("div");
  right.className = "viewbar__status";
  right.append(...trail);
  bar.append(...lead, views, tools, right);
  return bar;
}
