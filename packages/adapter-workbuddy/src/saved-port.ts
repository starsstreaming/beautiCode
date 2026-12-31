import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function validPort(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

// Quick launch has no explicit port. Use the same saved choice as wb-cdp-runner
// even when the shortcut inherited an older environment from Explorer.
export function savedWorkBuddyPort(): number | undefined {
  const home = os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME;
  const root = process.platform === "win32"
    ? process.env.APPDATA || path.join(home, "AppData", "Roaming")
    : process.platform === "darwin"
      ? path.join(home, "Library", "Application Support")
      : xdg && path.isAbsolute(xdg) ? xdg : path.join(home, ".config");
  try {
    const file = path.join(root, "beauticode", "workbuddy-port.json");
    return validPort(JSON.parse(fs.readFileSync(file, "utf8"))?.port);
  } catch { return undefined; }
}
