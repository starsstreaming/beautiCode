#!/usr/bin/env node
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { recoverStaleCodexGuardianLock } from "./lifecycle.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultHelper = path.join(here, "watch-host.mjs");

// The launcher may have closed its pipes long before a helper exits. Keep
// restart diagnostics local, bounded and independent of inherited streams.
export function logGuardianEvent(home, message) {
  const dir = path.join(home, "logs");
  const file = path.join(dir, "codex-guardian.log");
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.lstatSync(dir).isDirectory()) return;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return;
    const line = `${new Date().toISOString()} guardian=${process.pid} ${message}\n`;
    fs.writeFileSync(file, line, {
      flag: !stat ? "wx" : stat.size >= 128 * 1024 ? "w" : "a", mode: 0o600,
    });
  } catch {
    // A read-only or busy log must not prevent a restart.
  }
}

export async function acquireCodexGuardianLease(home) {
  const vendor = path.join(here, "vendor", "core", "index.js");
  const workspace = path.join(here, "../../packages/core/dist/index.js");
  const modulePath = fs.existsSync(vendor) ? vendor : workspace;
  const { acquireFileLock } = await import(pathToFileURL(modulePath).href);
  const lockPath = path.join(home, "guardian.lock");
  const helperHome = path.dirname(path.dirname(home));
  await recoverStaleCodexGuardianLock(lockPath, [
    path.join(helperHome, "codex-plugin"),
    path.join(helperHome, "runtime", "codex-plugin"),
  ]);
  return acquireFileLock(lockPath, {
    purpose: "Codex guardian", staleMs: 10_000,
  });
}

export function startCodexHelperWatchdog({
  node = process.execPath,
  helper = defaultHelper,
  helperArgs = [],
  restartDelayMs = 1_000,
  spawnImpl = spawn,
  log = () => {},
} = {}) {
  let stopping = false;
  let child = null;
  let timer = null;

  const report = message => {
    try { log(message); } catch { /* best effort */ }
  };
  const retry = reason => {
    if (stopping || timer) return;
    timer = setTimeout(() => {
      timer = null;
      start();
    }, restartDelayMs);
    report(`helper stopped reason=${reason} retryMs=${restartDelayMs}`);
  };
  const spawnError = error => /^[A-Z0-9_]{1,32}$/.test(error?.code) ? error.code : "spawn-error";
  const start = () => {
    if (stopping) return;
    try {
      child = spawnImpl(node, [helper, ...helperArgs], {
        stdio: "ignore",
        env: process.env,
        windowsHide: true,
      });
    } catch (error) {
      retry(spawnError(error));
      return;
    }
    const current = child;
    const finished = reason => {
      if (child !== current) return;
      child = null;
      retry(reason);
    };
    current.once("exit", (code, signal) => finished(code ?? signal ?? "unknown"));
    current.once("error", error => finished(spawnError(error)));
    if (current.pid) report(`helper started pid=${current.pid}`);
  };

  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (timer) clearTimeout(timer);
    timer = null;
    try {
      child?.kill();
    } catch {
      /* already gone */
    }
    child = null;
  };

  start();
  return {
    stop,
    get childPid() {
      return child?.pid ?? null;
    },
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase()
) {
  try {
    const root = process.env.LOCALAPPDATA || (process.platform === "linux"
      ? (process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME) ? process.env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share"))
      : path.join(os.homedir(), "AppData", "Local"));
    const home = path.join(root, "beautiCode", "hosts", "codex");
    const lease = await acquireCodexGuardianLease(home);
    const log = message => logGuardianEvent(home, message);
    log("lease acquired");
    process.once("exit", code => log(`exit code=${code}`));
    const watchdog = startCodexHelperWatchdog({ log });
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, () => {
        log(`shutdown signal=${signal}`);
        watchdog.stop();
        void lease.release().finally(() => process.exit(0));
      });
    }
    await new Promise(() => {});
  } catch (error) {
    if (/Another Codex guardian is running/.test(String(error?.message))) process.exit(0);
    throw error;
  }
}
