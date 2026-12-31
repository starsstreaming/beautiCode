#!/usr/bin/env node
/**
 * npx beauticode-codex — copy a stable watch host and start it on login.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recoverStaleCodexLock, stopInstalledCodexGuardians } from "./lifecycle.mjs";
import { createCodexAutostartAdapter, createCodexRunKeyAdapter, createCodexTaskAdapter, uninstallCodexWiring } from "./task-wiring.mjs";
import { probeLocalCodexHealth } from "./health.mjs";
import { stopManagedGuardians } from "./guardian-process.mjs";

function findPackageRoot(startDir) {
  let dir = startDir;
  for (let i = 0; i < 6; i += 1) {
    if (
      fs.existsSync(path.join(dir, "package.json")) &&
      fs.existsSync(path.join(dir, "watch-host.mjs"))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return startDir;
}

const here = findPackageRoot(path.dirname(fileURLToPath(import.meta.url)));

function pluginHome() {
  const local = process.env.LOCALAPPDATA || process.env.BEAUTICODE_DATA_ROOT;
  if (local) return path.join(local, "beautiCode", "codex-plugin");
  if (process.platform === "linux") {
    // Same XDG data root as core's defaultDataRoot() and the guardian lease.
    const xdg = process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME)
      ? process.env.XDG_DATA_HOME
      : path.join(os.homedir(), ".local", "share");
    return path.join(xdg, "beautiCode", "codex-plugin");
  }
  return path.join(os.homedir(), ".beauticode", "codex-plugin");
}

async function copyJsTree(fromDir, toDir) {
  await fsp.mkdir(toDir, { recursive: true });
  const entries = await fsp.readdir(fromDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.endsWith(".map") || entry.name.endsWith(".d.ts")) continue;
    const source = path.join(fromDir, entry.name);
    const dest = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      await copyJsTree(source, dest);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".js") && !entry.name.endsWith(".css")) continue;
    await fsp.copyFile(source, dest);
  }
}

async function loadPortableRuntime() {
  const bundled = path.join(here, "portable-runtime.mjs");
  if (fs.existsSync(bundled)) return import(pathToFileURL(bundled).href);
  const source = path.resolve(here, "../../scripts/portable-runtime.mjs");
  return import(pathToFileURL(source).href);
}

function codexRuntimeFilter(relative, entry) {
  const normalized = relative.replaceAll("\\", "/");
  const prefixes = ["watch-host.mjs", "codex-watchdog.mjs", "lifecycle.mjs", "task-wiring.mjs", "health.mjs", "quick-launch.mjs", "portable-runtime.mjs", "xdg-autostart.mjs", "package.json", "vendor/"];
  return entry.isDirectory()
    ? prefixes.some((prefix) => prefix.startsWith(normalized) || normalized.startsWith(prefix))
    : prefixes.some((prefix) => prefix.endsWith("/") ? normalized.startsWith(prefix) : normalized === prefix);
}

async function copyFileAtomic(source, destination) {
  const temporary = `${destination}.tmp-${process.pid}-${crypto.randomUUID()}`;
  await fsp.copyFile(source, temporary);
  await fsp.rename(temporary, destination).catch(async (error) => {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw error;
  });
}

function rewriteCoreImports(text) {
  return text
    .replaceAll('from "@beauticode/core"', 'from "../core/index.js"')
    .replaceAll("from '@beauticode/core'", "from '../core/index.js'");
}

async function ensureVendor(destRoot) {
  const vendorRoot = path.join(destRoot, "vendor");
  const vendorAdapter = path.join(vendorRoot, "adapter-codex");
  const temporaryVendor = `${vendorRoot}.tmp-${process.pid}-${crypto.randomUUID()}`;
  await fsp.rm(temporaryVendor, { recursive: true, force: true });
  const packed = path.join(here, "vendor", "adapter-codex");
  if (fs.existsSync(path.join(packed, "index.js"))) {
    await copyJsTree(path.join(here, "vendor"), temporaryVendor);
    await fsp.rm(vendorRoot, { recursive: true, force: true });
    await fsp.rename(temporaryVendor, vendorRoot);
    return;
  }
  const repoCore = path.resolve(here, "../../packages/core/dist");
  const repoAdapter = path.resolve(here, "../../packages/adapter-codex/dist");
  if (!fs.existsSync(path.join(repoAdapter, "index.js"))) {
    throw new Error("缺少 adapter-codex 产物。请先运行 npm run build。");
  }
  const temporaryAdapter = path.join(temporaryVendor, "adapter-codex");
  await copyJsTree(repoCore, path.join(temporaryVendor, "core"));
  await copyJsTree(repoAdapter, temporaryAdapter);
  for (const name of await fsp.readdir(temporaryAdapter)) {
    if (!name.endsWith(".js")) continue;
    const filePath = path.join(temporaryAdapter, name);
    await fsp.writeFile(filePath, rewriteCoreImports(await fsp.readFile(filePath, "utf8")));
  }
  await fsp.rm(vendorRoot, { recursive: true, force: true });
  await fsp.rename(temporaryVendor, vendorRoot);
}

function startHidden(node, script) {
  const child = spawn(node, [script], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function startIndependentWindows(starter) {
  const commandLine =
    `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ${JSON.stringify(starter)}`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(commandLine)} }`,
    "if ($null -eq $result) { throw 'Win32_Process.Create returned no result' }",
    "if ([int]$result.ReturnValue -ne 0) { exit [int]$result.ReturnValue }",
  ].join("; ");
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { stdio: "pipe", windowsHide: true },
  );
}

/** Stop the previous guardian and wait until it released its lease. */
async function stopLinuxGuardians(home, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs;
  while (stopInstalledCodexGuardians(home, home) > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// Same teardown the renderer runs on a host handoff: background stage, rail
// entry and console go away without touching the saved theme on disk.
const CODEX_PAGE_RESTORE = `(() => {
  try { window.__BEAUTICODE_BG__?.dispose?.(); } catch {}
  try { window.__beauticodeConsoleDispose?.(); } catch {}
  for (const node of document.querySelectorAll('[id^="beauticode-"]')) node.remove();
  // Drop the load guards too, or a later reinstall in this same page sees
  // "already loaded" and never re-mounts the 背景 entry.
  try { if (window.__beauticodeGalleryKeydown) document.removeEventListener("keydown", window.__beauticodeGalleryKeydown); } catch {}
  for (const key of ["__beauticodeConsoleLoaded", "__beauticodeConsoleRev", "__beauticodeGalleryLoaded", "__beauticodeGalleryKeydown", "__BEAUTICODE_BG__"]) {
    try { delete window[key]; } catch {}
  }
  return true;
})()`;

/** Linux uninstall: restore open Codex windows instead of waiting for a restart. */
async function restoreLinuxCodexPages(home) {
  const adapterFile = [path.join(home, "vendor", "adapter-codex", "index.js"), path.join(here, "vendor", "adapter-codex", "index.js"),
    path.resolve(here, "../../packages/adapter-codex/dist/index.js")].find((file) => fs.existsSync(file));
  if (!adapterFile) return 0;
  const adapter = await import(pathToFileURL(adapterFile).href);
  const ports = [...new Set((await adapter.listCodexProcesses()).map((proc) => proc.port).filter(Number.isInteger))];
  let restored = 0;
  for (const port of ports) {
    let targets = [];
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) })).json(); }
    catch { continue; }
    for (const target of targets) {
      if (target.type !== "page" || !String(target.url || "").startsWith("app://")) continue;
      const debuggerUrl = new URL(target.webSocketDebuggerUrl);
      if (debuggerUrl.hostname !== "127.0.0.1" || Number(debuggerUrl.port) !== port) continue;
      await new Promise((resolve) => {
        const ws = new WebSocket(debuggerUrl.href);
        const done = () => { clearTimeout(timer); try { ws.close(); } catch {} resolve(); };
        const timer = setTimeout(done, 3_000);
        ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: CODEX_PAGE_RESTORE, returnByValue: true } })));
        ws.addEventListener("message", (event) => {
          if (JSON.parse(String(event.data)).id === 1) { restored += 1; done(); }
        });
        ws.addEventListener("error", done);
      });
    }
  }
  return restored;
}

async function readRuntimeRecord(file) {
  const stat = await fsp.lstat(file);
  if (!stat.isFile() || stat.size > 16 * 1024) return null;
  try { return JSON.parse(await fsp.readFile(file, "utf8")); }
  catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// npm may invoke a different CLI version for uninstall. In that case only
// accept a second reference from the active snapshot with its matching receipt.
async function matchesInstalledWatchdog(home, contents) {
  const current = await readRuntimeRecord(path.join(home, "current.json"));
  if (current?.schema !== "beauticode.runtime/v1" || current.host !== "codex-plugin" ||
      current.entrypoint !== "codex-watchdog.mjs" || typeof current.version !== "string" ||
      !/^v-\d{10,16}-\d{1,10}-[0-9a-f]{8}$/.test(current.version)) return false;
  const versions = path.join(home, "versions");
  const active = path.join(versions, current.version);
  if (!(await fsp.lstat(versions)).isDirectory() || !(await fsp.lstat(active)).isDirectory()) return false;
  const owner = await readRuntimeRecord(path.join(active, ".beauticode-owned-runtime.json"));
  if (owner?.schema !== current.schema || owner.host !== current.host || owner.version !== current.version) return false;
  const file = path.join(active, current.entrypoint);
  const stat = await fsp.lstat(file);
  return stat.isFile() && stat.size === contents.length && (await fsp.readFile(file)).equals(contents);
}

// Aggregate status uses the top-level watchdog as its installation marker.
// Leave versioned runtime copies, user state and modified launchers alone.
export async function retireCodexWatchdogMarker(home) {
  const filename = "codex-watchdog.mjs";
  const marker = path.join(home, filename);
  try {
    if (!(await fsp.lstat(path.dirname(home))).isDirectory() ||
        !(await fsp.lstat(home)).isDirectory() ||
        await fsp.realpath(home) === await fsp.realpath(here)) return false;
    const st = await fsp.lstat(marker);
    if (!st.isFile() || st.nlink !== 1 || st.size === 0 || st.size > 1024 * 1024) return false;
    const contents = await fsp.readFile(marker);
    const reference = await fsp.readFile(path.join(here, filename));
    if (!contents.equals(reference) && !await matchesInstalledWatchdog(home, contents)) return false;
    const latest = await fsp.lstat(marker);
    if (!latest.isFile() || latest.nlink !== 1 || latest.dev !== st.dev || latest.ino !== st.ino ||
        latest.size !== st.size || latest.ctimeMs !== st.ctimeMs) return false;
    await fsp.unlink(marker);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function parseCodexCliMode(argv) {
  if (argv.length === 0) return "install";
  if (argv.length !== 1) throw new Error("Unknown Codex option");
  if (argv[0] === "--health" || argv[0] === "--status") return "health";
  if (argv[0] === "--remove") return "remove";
  if (argv[0] === "--help") return "help";
  throw new Error("Unknown Codex option");
}

export async function runCli(argv = process.argv.slice(2)) {
  const mode = parseCodexCliMode(argv);
  if (mode === "help") {
    console.log("Usage: beauticode-codex [--health|--status|--remove|--help]");
    return;
  }
  if (mode === "health") {
    console.log(JSON.stringify(await probeLocalCodexHealth(), null, 2));
    return;
  }
  const home = pluginHome();
  if (mode === "remove") {
    if (process.platform === "win32") {
      await uninstallCodexWiring({
        task: createCodexTaskAdapter(path.join(home, "start-watch.ps1")),
        runKey: createCodexRunKeyAdapter(path.join(home, "start-watch.ps1")),
        stopOwned: async () => {
          const stopped = await stopManagedGuardians(home, 4_000);
          if (stopped.status !== "stopped") {
            throw new Error(`无法确认已停止旧 Codex 守护进程（${stopped.reason}）。`);
          }
        },
      });
    } else if (process.platform === "linux") {
      createCodexAutostartAdapter(path.join(home, "launcher.sh")).removeOwned();
      const stopped = await stopManagedGuardians(home);
      if (stopped.status !== "stopped") {
        throw new Error(`已移除开机自启，但无法确认旧 Codex 守护进程已退出（${stopped.reason}）。`);
      }
      const restored = await restoreLinuxCodexPages(home).catch(() => 0);
      if (restored) console.log(`已还原 ${restored} 个打开的 Codex 页面（保存的主题保留）。`);
    }
    if (process.platform === "win32" || process.platform === "linux") {
      await retireCodexWatchdogMarker(home);
    }
    console.log("已取消开机自动注入。打开 Codex 前请自行启动 beautiCode。");
    return;
  }
  await fsp.mkdir(home, { recursive: true });
  for (const name of ["watch-host.mjs", "codex-watchdog.mjs", "lifecycle.mjs", "task-wiring.mjs", "health.mjs", "quick-launch.mjs", "portable-runtime.mjs", "xdg-autostart.mjs", "package.json"]) {
    const source = ["quick-launch.mjs", "portable-runtime.mjs", "xdg-autostart.mjs"].includes(name) && !fs.existsSync(path.join(here, name))
      ? path.resolve(here, "../../scripts", name)
      : path.join(here, name);
    await copyFileAtomic(source, path.join(home, name));
  }
  await ensureVendor(home);
  const portable = await loadPortableRuntime();
  const runtime = await portable.syncStableRuntime({
    sourceRoot: home,
    stableRoot: path.dirname(home),
    host: path.basename(home),
    entrypoint: "codex-watchdog.mjs",
    filter: codexRuntimeFilter,
    activate: false,
  });
  try {
    await portable.resolveNodeExecutable({ stableRoot: runtime.hostRoot });
    await portable.activateStableRuntime(runtime);
  } catch (error) {
    await portable.discardStableRuntime(runtime);
    throw error;
  }
  const watch = path.join(home, "codex-watchdog.mjs");
  const starter = path.join(home, "start-watch.ps1");
  if (process.platform === "win32") {
    await portable.writeTextAtomic(starter, portable.renderCodexStarter({ launcher: runtime.launcher }));
  }
  const namespaceLock = path.join(home, "..", "hosts", "codex", "injector.lock");
  await recoverStaleCodexLock(namespaceLock, home).catch(() => false);
  if (process.platform === "win32") {
    const runKey = createCodexRunKeyAdapter(starter);
    await runKey.read();
    await runKey.restore(`powershell.exe -NoProfile -WindowStyle Hidden -File "${starter}"`);
    try {
      startIndependentWindows(starter);
    } catch (error) {
      console.warn(
        `本次未能立即启动后台监视器：${error instanceof Error ? error.message : String(error)}。下次登录时会自动启动。`,
      );
    }
  } else if (process.platform === "linux") {
    // XDG autostart replaces the scheduled task / Run key; the guardian is
    // also started now, detached from this terminal.
    const autostart = createCodexAutostartAdapter(runtime.launcher);
    autostart.write(portable.renderXdgDesktopEntry({
      name: "beautiCode Codex background guardian",
      comment: "Re-applies beautiCode backgrounds to Codex through loopback CDP",
      launcher: runtime.launcher,
    }));
    await stopLinuxGuardians(home);
    portable.startDetachedLauncher(runtime.launcher);
  } else {
    const node = await portable.resolveNodeExecutable({ stableRoot: runtime.hostRoot });
    startHidden(node.path, watch);
  }
  console.log("已安装 Codex 后台注入。");
  console.log("打开 Codex Desktop 后，侧栏「探索」下方会出现「背景」。");
  console.log(`常驻目录：${home}`);
  console.log("卸载：npx beauticode-codex --remove");
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
