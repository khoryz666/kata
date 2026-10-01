// Sends URScript to the controller's secondary interface (port 30002). A script that
// starts with `def name():` runs as a program and replaces whatever was running.

import { Socket } from "node:net";

export const SECONDARY_PORT = 30002;

export function sendScript(host: string, script: string, port = SECONDARY_PORT, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Script: no answer from ${host}:${port}`));
    }, timeoutMs);
    socket.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    socket.connect(port, host, () => {
      // The controller reads until it sees the end of the program, so a newline must follow it.
      socket.end(script.endsWith("\n") ? script : script + "\n", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    // The secondary interface streams robot state back; we don't need it here.
    socket.on("data", () => undefined);
  });
}
