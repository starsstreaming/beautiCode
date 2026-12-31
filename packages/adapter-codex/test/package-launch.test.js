import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { buildCodexLaunchCommand, verifyWindowsRepair } from "../dist/launch.js";

const exe = "D:\\WindowsApps\\OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe";

test("a failed preflight, changed generation, stale process or second main never allows a stop", async () => {
  const proc = { pid: 111, executablePath: exe, createdAtMs: 99_000, port: null };
  let current = [proc];
  const deps = { now: () => 100_000, preflight: async () => {}, list: async () => current };
  await assert.rejects(verifyWindowsRepair(proc, exe, 10000, {
    ...deps, preflight: async () => { throw Error("activation unavailable"); },
  }), /unavailable/);
  for (current of [[], [proc, { ...proc, pid: 112 }], [{ ...proc, port: 9335 }],
    [{ ...proc, createdAtMs: 99_001 }], [{ ...proc, executablePath: "C:\\Other.exe" }]]) {
    assert.equal(await verifyWindowsRepair(proc, exe, 10000, deps), false);
  }
  current = [proc];
  assert.equal(await verifyWindowsRepair(proc, exe, 10000, { ...deps, now: () => 109_000 }), false);
  const pair = await Promise.all([1, 2].map(() => verifyWindowsRepair(proc, exe, 10000, deps)));
  assert.equal(pair.filter(Boolean).length, 1);
  current = [{ ...proc, pid: 112, createdAtMs: 100_000 }];
  assert.equal(await verifyWindowsRepair(current[0], exe, 10000, deps), false);
});

test("packaged Codex uses the activation helper and passes the port as data", () => {
  const cmd = buildCodexLaunchCommand(9335, exe);
  assert.equal(cmd.file, "powershell.exe");
  assert.deepEqual(cmd.args.slice(-4), ["-Executable", exe, "-CdpPort", "9335"]);
  assert.match(cmd.args[cmd.args.indexOf("-File") + 1], /codex-package\.ps1$/);
  assert.equal(buildCodexLaunchCommand(9336, exe.replaceAll("\\", "/")).file, cmd.file);
  assert.equal(buildCodexLaunchCommand(9335, "/opt/Codex/Codex").file, "/opt/Codex/Codex");
});

test("unknown WindowsApps targets and invalid ports cannot fall through to direct spawn", () => {
  for (const path of [exe.replace("OpenAI.Codex", "Different.App"), exe.replace("ChatGPT", "Codex"),
    exe.replace("app\\", "app\\..\\app\\"), exe.replace("2p2nqsd0c76g0", "other")]) {
    assert.throws(() => buildCodexLaunchCommand(9335, path), /WindowsApps/);
  }
  for (const port of [0, 1.5, NaN, 65536]) assert.throws(() => buildCodexLaunchCommand(port, exe), /port/);
});

test("the Windows activation helper rejects an unregistered path before COM activation",
  { skip: process.platform !== "win32" }, () => {
    const cmd = buildCodexLaunchCommand(9335, exe.replace("26.1218.6710.0", "0.0.0.0"));
    assert.equal(cmd.file, "powershell.exe");
    const res = spawnSync(cmd.file, [...cmd.args, "-CheckOnly"], {
      windowsHide: true, encoding: "utf8", timeout: 12000,
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /package-path-mismatch/);
  });

test("a confirmed Store launch allows a second user start within the old cooldown", async () => {
  const { CodexStartupRepairController } = await import("../dist/startup-policy.js");
  const launch = await import("../dist/launch.js");
  let time = 200_000;
  let current = { pid: 201, executablePath: exe, createdAtMs: time - 100, port: null };
  const deps = { now: () => time, preflight: async () => {}, list: async () => [current] };
  const calls = [];
  const controller = new CodexStartupRepairController({
    now: deps.now, repair: async proc => {
      if (!await verifyWindowsRepair(proc, exe, 10000, deps)) return false;
      calls.push(proc.pid);
    },
  });
  const first = current;
  assert.equal(await controller.observe(first), "repaired");
  time += 500;
  current = { ...current, pid: 202, createdAtMs: time - 100 };
  assert.equal(await controller.observe(current), "deferred");
  assert.deepEqual(calls, [201]);
  time += 14500;
  current = { ...current, pid: 203, createdAtMs: time - 100 };
  assert.equal(await controller.observe(current), "deferred");
  launch.confirmPackageRepair(first);
  assert.equal(await controller.observe(current), "repaired");
  launch.confirmPackageRepair(first); // late receipt must not release the newer attempt
  current = { ...current, pid: 204, createdAtMs: time };
  assert.equal(await controller.observe(current), "deferred");
  assert.deepEqual(calls, [201, 203]);
});
