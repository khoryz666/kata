// Dashboard Server client, port 29999: plain-text commands, one line in, one line out.
// Used for power, brakes, protective stops and stopping programs.

import { Socket } from "node:net";

export const DASHBOARD_PORT = 29999;

export class Dashboard {
  private socket = new Socket();
  private buffer = "";
  private lines: string[] = [];
  private wake: (() => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly host: string;
  private readonly port: number;

  constructor(host: string, port = DASHBOARD_PORT) {
    this.host = host;
    this.port = port;
    this.socket.setEncoding("utf8");
    this.socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let i;
      while ((i = this.buffer.indexOf("\n")) >= 0) {
        this.lines.push(this.buffer.slice(0, i).replace(/\r$/, ""));
        this.buffer = this.buffer.slice(i + 1);
      }
      this.wake?.();
    });
  }

  /** Connects and returns the server's greeting. */
  async connect(timeoutMs = 5000): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Dashboard: no answer from ${this.host}:${this.port}`)), timeoutMs);
      this.socket.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      this.socket.connect(this.port, this.host, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.next(timeoutMs);
  }

  /** Sends one command and returns the controller's one-line reply. Commands run one at a time. */
  send(command: string, timeoutMs = 5000): Promise<string> {
    const run = this.queue.then(() => {
      this.socket.write(command + "\n");
      return this.next(timeoutMs);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.socket.end();
    this.socket.destroy();
  }

  private async next(timeoutMs: number): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (!this.lines.length) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("Dashboard: no reply");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = null;
    }
    return this.lines.shift()!;
  }
}
