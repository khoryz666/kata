// Keeps the bridge's refresh token unreadable to other accounts on the PC.
// On Windows it's encrypted with DPAPI for the current Windows user (PowerShell's
// ProtectedData, so no native module is needed); elsewhere it relies on the config
// file being readable by its owner only (written with mode 0600).

import { execFileSync } from "node:child_process";

const DPAPI = process.platform === "win32";

function powershell(script: string, input: string): string {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { input, encoding: "utf8", windowsHide: true }).trim();
}

export interface StoredToken {
  /** DPAPI-encrypted (base64), on Windows. */
  protected?: string;
  /** Plain, where DPAPI isn't available. */
  plain?: string;
}

export function protect(token: string): StoredToken {
  if (!DPAPI) return { plain: token };
  const out = powershell(
    "Add-Type -AssemblyName System.Security; $t = [Console]::In.ReadToEnd(); " +
      "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($t), $null, 'CurrentUser'))",
    token,
  );
  return { protected: out };
}

export function unprotect(stored: StoredToken): string {
  if (stored.plain) return stored.plain;
  if (!stored.protected) throw new Error("No bridge token saved. Pair the bridge again.");
  if (!DPAPI) throw new Error("This bridge token was encrypted on Windows by another account or PC. Pair the bridge again.");
  return powershell(
    "Add-Type -AssemblyName System.Security; $b = [Console]::In.ReadToEnd().Trim(); " +
      "[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($b), $null, 'CurrentUser'))",
    stored.protected,
  );
}
