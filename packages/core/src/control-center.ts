import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONTROL_CENTER_HOSTS = new Set([
  "codex",
  "dsh",
  "workbuddy",
  "cursor",
  "doubao",
  "doubaowork",
]);

export interface LaunchControlCenterDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (file: string) => boolean;
  spawnFn?: typeof spawn;
}

/**
 * Launch (or focus/reuse) the local beautiCode Control Center for a specific host.
 * Prefers the installed stable launcher script written by `beauticode-desktop all install`,
 * falling back to `beauticode-desktop` on PATH.
 */
export function launchControlCenter(
  host: string,
  deps: LaunchControlCenterDeps = {},
): { ok: boolean; host: string; message: string } {
  const safeHost = CONTROL_CENTER_HOSTS.has(host) ? host : "codex";
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const exists = deps.exists ?? fs.existsSync;
  const spawnFn = deps.spawnFn ?? spawn;

  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const launcher = path.join(local, "beautiCode", "control-center", "launcher.ps1");
    if (exists(launcher)) {
      const ps = path.join(env.WINDIR || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const child = spawnFn(
        ps,
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", launcher, "-HostName", safeHost],
        { cwd: path.dirname(launcher), detached: true, stdio: "ignore", windowsHide: true },
      );
      child.on?.("error", () => {});
      child.unref?.();
      return { ok: true, host: safeHost, message: "正在打开 beautiCode 控制中心…" };
    }
    const child = spawnFn("beauticode-desktop.cmd", ["ui", "--host", safeHost], {
      detached: true, stdio: "ignore", windowsHide: true,
    });
    child.on?.("error", () => {});
    child.unref?.();
    return { ok: true, host: safeHost, message: "正在打开 beautiCode 控制中心…" };
  }

  if (platform === "linux") {
    const xdg = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
      ? env.XDG_DATA_HOME
      : path.join(home, ".local", "share");
    const launcher = path.join(xdg, "beautiCode", "control-center", "launcher.sh");
    const child = exists(launcher)
      ? spawnFn("/bin/sh", [launcher, "--host", safeHost], {
        cwd: path.dirname(launcher), detached: true, stdio: "ignore",
      })
      : spawnFn("beauticode-desktop", ["ui", "--host", safeHost], {
        detached: true, stdio: "ignore",
      });
    child.on?.("error", () => {});
    child.unref?.();
    return { ok: true, host: safeHost, message: "正在打开 beautiCode 控制中心…" };
  }

  return { ok: false, host: safeHost, message: "当前系统暂不支持快捷打开控制中心。" };
}
