// One UR controller: live state over RTDE, power and stops over the Dashboard,
// programs over the secondary interface.

import { EventEmitter } from "node:events";
import { Dashboard } from "./dashboard.ts";
import { Rtde } from "./rtde.ts";
import { sendScript } from "./script.ts";

export const ROBOT_MODES: Record<number, string> = {
  [-1]: "NO_CONTROLLER",
  0: "DISCONNECTED",
  1: "CONFIRM_SAFETY",
  2: "BOOTING",
  3: "POWER_OFF",
  4: "POWER_ON",
  5: "IDLE",
  6: "BACKDRIVE",
  7: "RUNNING",
  8: "UPDATING_FIRMWARE",
};

export const SAFETY_MODES: Record<number, string> = {
  1: "NORMAL",
  2: "REDUCED",
  3: "PROTECTIVE_STOP",
  4: "RECOVERY",
  5: "SAFEGUARD_STOP",
  6: "SYSTEM_EMERGENCY_STOP",
  7: "ROBOT_EMERGENCY_STOP",
  8: "VIOLATION",
  9: "FAULT",
  10: "VALIDATE_JOINT_ID",
  11: "UNDEFINED",
  12: "AUTOMATIC_MODE_SAFEGUARD_STOP",
  13: "SYSTEM_THREE_POSITION_ENABLING_STOP",
};

const RUNTIME = { STOPPING: 0, STOPPED: 1, PLAYING: 2, PAUSING: 3, PAUSED: 4, RESUMING: 5 } as const;

export interface RobotState {
  /** Controller time, s. */
  t: number;
  /** Joint angles, rad, base to wrist 3. */
  q: number[];
  /** TCP pose in the base frame: x, y, z in m, then a rotation vector. */
  tcp: number[];
  robotMode: string;
  safetyMode: string;
  /** A program is running. */
  playing: boolean;
  speedScaling: number;
  /** Digital outputs 0-7 as bits. */
  outputs: number;
  /** Wrench at the TCP from the flange force/torque sensor: Fx, Fy, Fz in N, then Tx, Ty, Tz in Nm. */
  force: number[];
}

const OUTPUTS = [
  "timestamp",
  "actual_q",
  "actual_TCP_pose",
  "robot_mode",
  "safety_mode",
  "runtime_state",
  "speed_scaling",
  "actual_digital_output_bits",
  "output_bit_register_64",
  "actual_TCP_force",
];

/** How long the simulated sensor takes to "see" a box after the belt starts, ms. */
const SIMULATED_FEED_MS = 1200;

export interface RobotEvents {
  state: [RobotState];
  message: [string];
  disconnected: [];
}

export class Robot extends EventEmitter<RobotEvents> {
  readonly host: string;
  state: RobotState | null = null;
  version = "";
  private rtde: Rtde;
  private sensorRecipe: { id: number; types: string[] } | null = null;
  /** Input register 65: programs log their force checks instead of stopping (URSim). */
  private ftRecipe: { id: number; types: string[] } | null = null;
  /** The controller is URSim, which has no force/torque sensor. */
  readonly simulator: boolean;
  private sensorOn = false;
  private sensorTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private dashboard: Dashboard;

  constructor(host: string, options: { simulator?: boolean } = {}) {
    super();
    this.host = host;
    this.simulator = options.simulator ?? false;
    this.rtde = new Rtde(host);
    this.dashboard = new Dashboard(host);
  }

  async connect(): Promise<void> {
    await this.dashboard.connect();
    await this.rtde.connect();
    this.version = await this.rtde.controlVersion();
    await this.rtde.setupOutputs(OUTPUTS, 125);
    // The stand-in box sensor for conveyors set to "simulated by the bridge". Optional:
    // another RTDE client may already own the register.
    this.sensorRecipe = await this.rtde.setupInputs(["input_bit_register_64"]).catch(() => null);
    this.ftRecipe = await this.rtde.setupInputs(["input_bit_register_65"]).catch(() => null);
    this.rtde.on("data", (d) => {
      const runtime = d.runtime_state as number;
      this.state = {
        t: d.timestamp as number,
        q: d.actual_q as number[],
        tcp: d.actual_TCP_pose as number[],
        robotMode: ROBOT_MODES[d.robot_mode as number] ?? String(d.robot_mode),
        safetyMode: SAFETY_MODES[d.safety_mode as number] ?? String(d.safety_mode),
        playing: runtime === RUNTIME.PLAYING || runtime === RUNTIME.RESUMING,
        speedScaling: d.speed_scaling as number,
        outputs: Number((d.actual_digital_output_bits as bigint) & 0xffn),
        force: d.actual_TCP_force as number[],
      };
      this.simulateSensor(d.output_bit_register_64 === true);
      this.emit("state", this.state);
    });
    this.rtde.on("message", (m) => this.emit("message", `${m.source}: ${m.text}`));
    this.rtde.on("close", () => this.emit("disconnected"));
    await this.rtde.start();
    await this.waitFor(() => true, 2000, "first state");
  }

  /** The program asks for a box (register 64 high): "see" one shortly after; drop when it stops asking. */
  private simulateSensor(asking: boolean): void {
    if (!this.sensorRecipe) return;
    if (asking && !this.sensorOn && !this.sensorTimer) {
      this.sensorTimer = setTimeout(() => {
        this.sensorTimer = null;
        this.sensorOn = true;
        this.rtde.sendInputs(this.sensorRecipe!, [true]);
      }, SIMULATED_FEED_MS);
    } else if (!asking && (this.sensorOn || this.sensorTimer)) {
      if (this.sensorTimer) clearTimeout(this.sensorTimer);
      this.sensorTimer = null;
      this.sensorOn = false;
      this.rtde.sendInputs(this.sensorRecipe, [false]);
    }
  }

  close(): void {
    if (this.sensorTimer) clearTimeout(this.sensorTimer);
    this.rtde.close();
    this.dashboard.close();
  }

  dash(command: string): Promise<string> {
    return this.dashboard.send(command);
  }

  /** Powers the arm on and releases the brakes, waiting until it can move. */
  async ready(timeoutMs = 60_000): Promise<void> {
    if (this.state?.safetyMode !== "NORMAL" && this.state?.safetyMode !== "REDUCED") {
      throw new Error(`Robot is in ${this.state?.safetyMode}; clear it on the teach pendant first`);
    }
    if (this.state?.robotMode === "RUNNING") return;
    await this.dash("close popup");
    if (this.state?.robotMode !== "IDLE") {
      const r = await this.dash("power on");
      if (!/powering on/i.test(r)) throw new Error(`Power on refused: ${r}`);
      await this.waitFor((s) => s.robotMode === "IDLE" || s.robotMode === "RUNNING", timeoutMs, "power on");
    }
    const r = await this.dash("brake release");
    if (!/brake releasing/i.test(r)) throw new Error(`Brake release refused: ${r}`);
    await this.waitFor((s) => s.robotMode === "RUNNING", timeoutMs, "brake release");
  }

  /**
   * Runs a URScript program and resolves when it finishes. Every state sample during
   * the run is passed to `onSample`. Rejects if the robot stops for safety;
   * `stopped` is true when stop() ended it early.
   */
  async run(script: string, onSample?: (s: RobotState) => void, timeoutMs = 600_000): Promise<{ seconds: number; stopped: boolean }> {
    if (this.state?.robotMode !== "RUNNING") throw new Error(`Robot is ${this.state?.robotMode}, not ready to run`);
    if (this.state.playing) throw new Error("A program is already running");
    const listener = (s: RobotState) => onSample?.(s);
    this.on("state", listener);
    this.stopping = false;
    try {
      // Force checks stop the run on a real arm; on URSim (no sensor) they only log.
      if (this.ftRecipe) this.rtde.sendInputs(this.ftRecipe, [this.simulator]);
      else if (this.simulator) this.emit("message", "bridge: couldn't set input register 65, so force checks will stop this URSim run");
      await sendScript(this.host, script);
      const started = await this.waitFor((s) => s.playing, 5000, "program start").catch(() => null);
      if (!started) throw new Error("The controller did not start the program (is it in remote control?)");
      const t0 = started.t;
      const end = await this.waitFor((s) => !s.playing || !isSafe(s), timeoutMs, "program end");
      if (!isSafe(end)) throw new Error(`Program stopped: ${end.safetyMode}`);
      return { seconds: end.t - t0, stopped: this.stopping };
    } finally {
      this.off("state", listener);
    }
  }

  /** Stops any running program with a controlled deceleration. */
  async stop(): Promise<void> {
    this.stopping = true;
    await sendScript(this.host, "def seventh_axis_stop():\n  stopj(3.0)\nend\n");
    await this.waitFor((s) => !s.playing, 5000, "stop").catch(() => undefined);
  }

  waitFor(test: (s: RobotState) => boolean, timeoutMs: number, what: string): Promise<RobotState> {
    if (this.state && test(this.state)) return Promise.resolve(this.state);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("state", check);
        reject(new Error(`Timed out waiting for ${what}`));
      }, timeoutMs);
      const check = (s: RobotState) => {
        if (!test(s)) return;
        clearTimeout(timer);
        this.off("state", check);
        resolve(s);
      };
      this.on("state", check);
    });
  }
}

function isSafe(s: RobotState): boolean {
  return s.safetyMode === "NORMAL" || s.safetyMode === "REDUCED";
}
