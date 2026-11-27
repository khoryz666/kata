// One 3D cell view for the whole app. It moves between screens instead of being
// rebuilt, because browsers allow only a handful of WebGL contexts per page.

import "../styles/studio.css";
import { CellState, DEFAULT_CELL, type CellDefinition } from "../studio/cell.ts";
import { HOME_JOINTS } from "../studio/motion.ts";
import { CellScene } from "../studio/scene.ts";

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

/** A chip over the cell that turns the 3D effects on or off; the choice is shared with the Studio. */
export function effectsChip(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "chip chip--button";
  button.title = "Ambient occlusion, soft shadows and the shaded grid. Turn off on slow computers.";
  const show = () => {
    button.textContent = scene!.effects ? "Effects on" : "Effects off";
    button.setAttribute("aria-pressed", String(scene!.effects));
  };
  button.addEventListener("click", () => {
    scene!.setEffects(!scene!.effects);
    show();
  });
  show();
  return button;
}
