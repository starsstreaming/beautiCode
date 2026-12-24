import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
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

const LOOPBACK_CC_URL =
  /^http:\/\/127\.0\.0\.1:\d{1,5}\/[a-f0-9]{48}\/(?:[a-z0-9._-]+)?(?:#[a-z0-9=&_-]*)?$/i;

export interface LaunchControlCenterDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (file: string) => boolean;
  spawnFn?: typeof spawn;
  fetchFn?: typeof fetch;
}

function localBeautiCodeRoot(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === "linux") {
    const xdg = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
      ? env.XDG_DATA_HOME
      : path.join(home, ".local", "share");
    return path.join(xdg, "beautiCode");
  }
  const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return path.join(local, "beautiCode");
}

function openLoopbackUrl(
  url: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  spawnFn: typeof spawn,
): boolean {
  if (!LOOPBACK_CC_URL.test(url)) return false;
  if (platform === "win32") {
    const ps = path.win32.join(
      env.SystemRoot || env.WINDIR || "C:\\Windows",
      "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    );
    const child = spawnFn(ps, [
      "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
      `Start-Process -FilePath '${url}' -ErrorAction Stop`,
    ], { detached: true, stdio: "ignore", windowsHide: true });
    child.on?.("error", () => {});
    child.unref?.();
    return true;
  }
  if (platform === "darwin") {
    const child = spawnFn("/usr/bin/open", [url], { detached: true, stdio: "ignore" });
    child.on?.("error", () => {});
    child.unref?.();
    return true;
  }
  if (platform === "linux") {
    const child = spawnFn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.on?.("error", () => {});
    child.unref?.();
    return true;
  }
  return false;
}

/**
 * Fast async path: if a local Control Center instance is already running, open its
 * loopback URL directly in the default browser without waiting for a wrapper process;
 * otherwise fall back to launching the stable launcher script.
 */
export async function openControlCenter(
  host: string,
  deps: LaunchControlCenterDeps = {},
): Promise<{ ok: boolean; host: string; message: string; reused?: boolean }> {
  const safeHost = CONTROL_CENTER_HOSTS.has(host) ? host : "codex";
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.home ?? os.homedir();
  const spawnFn = deps.spawnFn ?? spawn;
  const fetchFn = deps.fetchFn ?? fetch;

  const stateFile = path.join(localBeautiCodeRoot(platform, env, home), "control-center.json");
  try {
    const parsed = JSON.parse(await fsp.readFile(stateFile, "utf8")) as { url?: unknown };
    if (typeof parsed?.url === "string" && LOOPBACK_CC_URL.test(parsed.url)) {
      const base = parsed.url.replace(/#.*$/, "");
      const pingUrl = base.endsWith("/") ? `${base}ping` : `${base.replace(/[^/]+$/, "")}ping`;
      const res = await fetchFn(pingUrl, { signal: AbortSignal.timeout(500) });
      if (res.ok) {
        const data = await res.json() as { ok?: unknown; controlCenter?: unknown };
        if (data?.ok === true && data?.controlCenter === true) {
          const targetUrl = `${base}#host=${encodeURIComponent(safeHost)}`;
          if (openLoopbackUrl(targetUrl, platform, env, spawnFn)) {
            return {
              ok: true,
              host: safeHost,
              reused: true,
              message: "已在浏览器打开 beautiCode 控制中心。",
            };
          }
        }
      }
    }
  } catch {
    /* not running or unreachable; start via stable launcher */
  }
  return launchControlCenter(safeHost, deps);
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
