// URSim runs on the bridge PC itself; a real UR controller is never on a loopback address.
// So a robot marked as URSim must be at one, or the "simulated" flag could be used to
// skip the cell's safety validation and make the force checks only log on a real arm.

export function isLoopback(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}
