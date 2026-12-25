import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import test from "node:test";
import path from "node:path";
import { renderRuntimeLauncherPs1 } from "../../../scripts/portable-runtime.mjs";

test("quick launch starts a closed desktop host and does not restart a blind running host", async () => {
  const { decideDesktopQuickLaunch } = await import("../../../scripts/quick-launch.mjs").catch(() => ({}));
  assert.equal(typeof decideDesktopQuickLaunch, "function");
  assert.equal(decideDesktopQuickLaunch([]), "launch");
  assert.equal(decideDesktopQuickLaunch([{ pid: 12, port: null }]), "already-running-blind");
  assert.equal(decideDesktopQuickLaunch([{ pid: 12, port: 9341 }]), "already-running-cdp");
  assert.equal(decideDesktopQuickLaunch([{ pid: 12, port: null }, { pid: 13, port: null }]), "ambiguous");
});

test("quick-launch diagnostics never persist exception text", async () => {
  const { quickLaunchFailureCode } = await import("../../../scripts/quick-launch.mjs");
  assert.equal(quickLaunchFailureCode(new Error("cdp-target-unavailable")), "cdp-target-unavailable");
  assert.equal(quickLaunchFailureCode(new Error("private token https://example.test/path")), "unexpected-error");
});

test("stable launcher resolves a quick-launch entry from its active runtime", () => {
  const script = renderRuntimeLauncherPs1({ host: "cursor" });
  assert.match(script, /--quick-launch/);
  assert.match(script, /scripts[\\/]quick-launch\.mjs/);
  assert.match(script, /\$pointer\.entrypoint/);
});

test("Windows shortcut launcher executes the active quick entry", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "beauticode-quick-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const active = path.join(root, "versions", "v-test");
  fs.mkdirSync(path.join(active, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "current.json"), JSON.stringify({ schema: "beauticode.runtime/v1", host: "cursor", version: "v-test", entrypoint: "scripts/runner.mjs" }));
  fs.writeFileSync(path.join(active, "scripts", "runner.mjs"), 'process.stdout.write("guardian\\n");\n');
  fs.writeFileSync(path.join(active, "scripts", "quick-launch.mjs"), 'process.stdout.write(process.argv.slice(2).join(",") + "\\n");\n');
  const launcher = path.join(root, "launcher.ps1");
  fs.writeFileSync(launcher, renderRuntimeLauncherPs1({ host: "cursor" }));
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcher, "--quick-launch"], {
    encoding: "utf8", timeout: 10_000, env: { ...process.env, BEAUTICODE_NODE_PATH: process.execPath },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "cursor");
});

test("A09: WorkBuddy quick launch maps stable error codes for all reachable branches and never restarts running processes", async () => {
  const { runQuickLaunch, quickLaunchFailureCode, mapWorkBuddyQuickLaunchError } = await import("../../../scripts/quick-launch.mjs");
  const { ensureWorkBuddyCdp } = await import("../../adapter-workbuddy/dist/index.js");

  let stops = 0;
  let launches = 0;
  const baseDeps = {
    discover: async () => null,
    pickPort: async () => 9335,
    launchWithCdp: async () => { launches += 1; },
    stopFreshProcess: async () => { stops += 1; return true; },
  };
  const runWbQuick = (deps) => runQuickLaunch("workbuddy", {
    platform: "win32",
    ensureWorkBuddyCdp: (opts) => ensureWorkBuddyCdp({ ...opts, deps: { ...baseDeps, ...deps } }),
  });

  // 1. Not installed -> executable-not-found
  await assert.rejects(
    () => runWbQuick({ listProcesses: async () => [], findExecutable: () => null, waitForCdp: async () => null }),
    (err) => quickLaunchFailureCode(err) === "executable-not-found",
  );

  // 2. Already running without CDP -> already-running-without-cdp (NO restart!)
  const blindProc = { pid: 101, name: "WorkBuddy-app.exe", executablePath: "E:\\WB\\WorkBuddy-app.exe", commandLine: '"E:\\WB\\WorkBuddy-app.exe"', port: null, createdAtMs: Date.now() - 1_000 };
  await assert.rejects(
    () => runWbQuick({ listProcesses: async () => [blindProc], findExecutable: () => "E:\\WB\\WorkBuddy.exe", waitForCdp: async () => null }),
    (err) => quickLaunchFailureCode(err) === "already-running-without-cdp",
  );

  // 3. Multiple main processes -> multiple-main-processes (NO restart!)
  const blindProc2 = { ...blindProc, pid: 102 };
  await assert.rejects(
    () => runWbQuick({ listProcesses: async () => [blindProc, blindProc2], findExecutable: () => "E:\\WB\\WorkBuddy.exe", waitForCdp: async () => null }),
    (err) => quickLaunchFailureCode(err) === "multiple-main-processes",
  );

  // 4. Running with CDP port declared but CDP wait times out -> cdp-target-unavailable
  const cdpProc = { ...blindProc, pid: 103, port: 9335 };
  await assert.rejects(
    () => runWbQuick({ listProcesses: async () => [cdpProc], findExecutable: () => "E:\\WB\\WorkBuddy.exe", waitForCdp: async () => null }),
    (err) => quickLaunchFailureCode(err) === "cdp-target-unavailable",
  );

  // 5. Closed host launches cleanly and times out waiting for CDP -> cdp-target-unavailable
  await assert.rejects(
    () => runWbQuick({ listProcesses: async () => [], findExecutable: () => "E:\\WB\\WorkBuddy.exe", waitForCdp: async () => null }),
    (err) => quickLaunchFailureCode(err) === "cdp-target-unavailable",
  );

  assert.equal(stops, 0, "quick-launch must never kill or restart existing WorkBuddy processes");
  assert.equal(launches, 1, "only closed WorkBuddy may be launched");

  // Backward-compatible message fallback accepts both 未开启 CDP and 没有开启 CDP.
  assert.equal(mapWorkBuddyQuickLaunchError(new Error("WorkBuddy 已在运行但未开启 CDP。")).message, "already-running-without-cdp");
  assert.equal(mapWorkBuddyQuickLaunchError(new Error("WorkBuddy 已在运行但没有开启 CDP。")).message, "already-running-without-cdp");
});
