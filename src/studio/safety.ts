// Safety-scanner zones sized with ISO 13855's minimum distance for a horizontal
// protective field (a laser scanner looking across the floor):
//
//   S = K·T + C      K = 1600 mm/s, the approach speed it assumes for a walking person
//                    T = the scanner's response time + the robot's stopping time
//                    C = 1200 − 0.4·H (at least 850 mm), H the scanning plane's height
//
// S is measured from the hazard, here the arm's reach plus its tool, so the protective
// stop field starts S beyond that. Entering the slow field switches the controller to
// reduced speed first. The inputs belong to the cell: take the stopping time from the
// "stopping time" limit in the controller's safety configuration and the response time
// from the scanner's datasheet. The defaults are assumptions to replace, not data.

import type { ArmSpec } from "./arms.ts";
import type { CellDefinition } from "./cell.ts";
import { ARM } from "./kinematics.ts";

export interface ScannerSettings {
  /** Robot stopping time, ms: the stopping-time limit in the controller's safety configuration. */
  stopTimeMs: number;
  /** Scanner response time, ms, from its datasheet. */
  responseMs: number;
  /** Height of the scanning plane above the floor, mm (0–1000). */
  planeHeightMm: number;
  /** How much further out the reduced-speed field starts, mm. */
  slowMarginMm: number;
}

/** Assumed values, shown as such; an integrator replaces them with the cell's own. */
export const SCANNER_DEFAULTS: ScannerSettings = { stopTimeMs: 500, responseMs: 80, planeHeightMm: 300, slowMarginMm: 800 };

export const SCANNER_LIMITS: Record<keyof ScannerSettings, [number, number]> = {
  stopTimeMs: [50, 2000],
  responseMs: [10, 500],
  planeHeightMm: [0, 1000],
  slowMarginMm: [0, 3000],
};

/** ISO 13855's approach speed for horizontal protective fields, mm/s. */
export const K_MM_S = 1600;

export interface Separation {
  /** T, s; C and S, m. */
  T: number;
  C: number;
  S: number;
  /** Radii from the robot's base axis, m: the hazard (reach + tool), the protective stop field, the reduced-speed field. */
  hazard: number;
  stop: number;
  slow: number;
  /** Whether any input is still an assumed default. */
  assumed: boolean;
}

export function scannerSettings(def: CellDefinition): ScannerSettings {
  return { ...SCANNER_DEFAULTS, ...def.scanner };
}

export function separation(def: CellDefinition, arm: ArmSpec): Separation {
  const s = scannerSettings(def);
  const T = (s.stopTimeMs + s.responseMs) / 1000;
  const C = Math.max(850, 1200 - 0.4 * s.planeHeightMm) / 1000;
  const S = (K_MM_S / 1000) * T + C;
  const hazard = arm.reach + ARM.tool;
  const stop = hazard + S;
  const assumed = (Object.keys(SCANNER_DEFAULTS) as (keyof ScannerSettings)[]).some((k) => def.scanner?.[k] === undefined);
  return { T, C, S, hazard, stop, slow: stop + s.slowMarginMm / 1000, assumed };
}
