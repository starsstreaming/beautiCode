import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { renderWindowsStartupVbs, writeTextAtomic } from "./portable-runtime.mjs";
import { readOwnedFile, replaceOwnedFile, undoFileChange } from "./owned-file.mjs";

export function createDesktopWindowsStartup({ startup, legacy, launcher, args }) {
  const expected = renderWindowsStartupVbs({ launcher, args });
  let published = null;
  function assertAbsentOrOwned() {
    const stat = fs.lstatSync(startup, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size !== Buffer.byteLength(expected))) {
      throw new Error("Startup file is not owned by this launcher; preserved.");
    }
    const current = readOwnedFile(startup);
    if (current !== null && current !== expected) {
      throw new Error("Startup file is not owned by this launcher; preserved.");
    }
    return current;
  }
  function removeLegacy() {
    if (path.resolve(legacy) === path.resolve(startup)) return;
    const stat = fs.lstatSync(legacy, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.nlink === 1 && stat.size === Buffer.byteLength(expected) &&
        readOwnedFile(legacy) === expected) {
      replaceOwnedFile(legacy, expected, null);
    }
  }
  return {
    assertAbsentOrOwned,
    assertOwned() {
      if (assertAbsentOrOwned() === null) throw new Error("Startup file is missing.");
    },
    install() {
      if (assertAbsentOrOwned() !== null) return;
      replaceOwnedFile(startup, null, expected, undefined, identity => { published = identity; });
    },
    restore(before) {
      if (!published || before !== null) return;
      const current = fs.lstatSync(startup, { bigint: true, throwIfNoEntry: false });
      if (!current || current.dev !== published.dev || current.ino !== published.ino) return;
      undoFileChange(startup, before, expected);
      published = null;
    },
    removeOwned() {
      if (assertAbsentOrOwned() === expected) replaceOwnedFile(startup, expected, null);
      removeLegacy();
    },
    removeLegacy,
  };
}

function normalized(value) {
  return path.win32.normalize(String(value || "")).toLowerCase();
}

export function isManagedDesktopRunner(record, current, context) {
  if (!record || !current || !context || record.schema !== "beauticode.desktop-runner/v1") return false;
  if (record.host !== context.host || Number(record.pid) !== Number(current.pid)) return false;
  if (normalized(record.image) !== normalized(current.image) || !/\\node(?:\.exe)?$/i.test(normalized(current.image))) return false;
  const runner = normalized(record.runner);
  const hostRoot = normalized(context.stableHostRoot);
  const stable = runner.startsWith(`${hostRoot}\\`) && runner.endsWith("\\scripts\\desktop-cdp-runner.mjs");
  if (!stable && runner !== normalized(context.sourceRunner)) return false;
  if (normalized(record.pidFile) !== normalized(context.pidFile)) return false;
  const cmd = String(current.commandLine || "");
  const lower = normalized(cmd);
  if (!lower.includes(runner) || !lower.includes(normalized(context.pidFile))) return false;
  if (!/(?:^|\s)--watchdog(?:\s|$)/i.test(cmd)) return false;
  if (!new RegExp(`(?:^|\\s)--host(?:=|\\s+)${context.host}(?:\\s|$)`, "i").test(cmd)) return false;
  const created = Number(current.createdAtMs);
  const started = Number(record.startedAtMs);
  return Number.isFinite(created) && created > 0 && Number.isFinite(started) && started > 0 &&
    Math.abs(created - started) <= 120_000;
}

export async function startDesktopGuardian({
  context, start, readRecord, readProcess,
  deadlineMs = 8_000, now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const startedAt = now();
  await start();
  const deadline = startedAt + deadlineMs;
  do {
    const record = await readRecord();
    if (record && Number(record.startedAtMs) >= startedAt - 1_000) {
      const current = await readProcess(Number(record.pid));
      if (isManagedDesktopRunner(record, current, context)) {
        return { pid: Number(current.pid), createdAtMs: Number(current.createdAtMs) };
      }
    }
    if (now() >= deadline) break;
    await sleep(150);
  } while (now() <= deadline);
  throw new Error("guardian-not-ready");
}

async function readOptional(file) {
  try { return await fsp.readFile(file, "utf8"); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

export async function withDesktopWiringRollback({ pointerPath, startupVbs, executableRecord, restoreStartup, run }) {
  const beforePointer = await readOptional(pointerPath);
  const beforeStartup = await readOptional(startupVbs);
  const beforeExecutable = executableRecord ? await readOptional(executableRecord) : null;
  try { return await run(); }
  catch (error) {
    if (beforePointer === null) await fsp.rm(pointerPath, { force: true });
    else await writeTextAtomic(pointerPath, beforePointer);
    if (executableRecord) {
      if (beforeExecutable === null) await fsp.rm(executableRecord, { force: true });
      else await writeTextAtomic(executableRecord, beforeExecutable);
    }
    if (restoreStartup) await restoreStartup(beforeStartup);
    else if (beforeStartup === null) await fsp.rm(startupVbs, { force: true });
    else await writeTextAtomic(startupVbs, beforeStartup);
    throw error;
  }
}
