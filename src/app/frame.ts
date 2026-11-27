// What runs every frame beside the 3D cell: a simulation player, the live twin, or nothing.
// Kept apart from stage.ts so screens without a cell (Runs, Team) can clear it without
// loading three.js.

let onFrame: ((dt: number) => void) | null = null;

export function animate(fn: ((dt: number) => void) | null): void {
  onFrame = fn;
}

export function frame(dt: number): void {
  onFrame?.(dt);
}
