import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { STAR_PROJECT_URL } from "./star-project.js";

const run = promisify(execFile);

export function starProjectBrowserCommand(platform: NodeJS.Platform): [string, string[]] {
  if (platform === "win32") {
    const powershell = path.win32.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    );
    return [powershell, [
      "-NoProfile", "-NonInteractive", "-Command",
      `Start-Process -FilePath '${STAR_PROJECT_URL}' -ErrorAction Stop`,
    ]];
  }
  if (platform === "darwin") return ["/usr/bin/open", [STAR_PROJECT_URL]];
  if (platform === "linux") return ["xdg-open", [STAR_PROJECT_URL]];
  throw new Error("Unsupported default browser platform.");
}

/** Opens the fixed project URL with the user's registered browser. */
export async function openStarProjectInDefaultBrowser(): Promise<void> {
  const [file, args] = starProjectBrowserCommand(process.platform);
  await run(file, args, { windowsHide: true, timeout: 5_000 });
}
