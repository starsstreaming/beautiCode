import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { syncBuiltinESMExports } from "node:module";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc cursor launch "));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (name, text) => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return file;
  };
  const exe = await write("Cursor.exe", "test fixture");
  const metadata = await write("resources/app/package.json", '{"version":"3.36.4"}');
  await write("resources/app/out/main.js", "Release builds don't allow debugger switches: remote-debugging-port");
  await write("package.json", '{"type":"module"}');
  await write("packages/adapter-cursor/dist/index.js", "export const CURSOR_CDP_SPEC = {kind:'cursor'};");
  await write("packages/adapter-desktop-cdp/dist/index.js", [
    "export const listDesktopProcesses = () => [];",
    "export const findDesktopExecutable = () => " + JSON.stringify(exe) + ";",
    "export const pickAvailableDesktopPort = () => 9341;",
    "export const launchDesktopWithCdp = () => {};",
    "export const waitForDesktopCdp = () => true;",
  ].join("\n"));
  const quick = await write("scripts/quick-launch.mjs", await fs.readFile(new URL("../../../scripts/quick-launch.mjs", import.meta.url)));
  const source = new URL("../src/cursor-bundle.mjs", import.meta.url);
  await write("packages/beauticode-desktop/src/cursor-bundle.mjs", await fs.readFile(source));
  return { exe, metadata, quick: await import(pathToFileURL(quick)) };
}

test("a blocked Cursor shortcut starts the editor once without a debugging switch or a connected claim", async t => {
  if (!["win32", "linux"].includes(process.platform)) return t.skip("desktop shortcut platforms");
  const calls = [];
  const mock = t.mock.method(childProcess, "spawn", (exe, args, options) => {
    calls.push({ exe, args, options });
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const { exe, metadata, quick } = await fixture(t);
  assert.equal(await quick.runQuickLaunch("cursor"), "launched-without-cdp");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, exe);
  assert.deepEqual(calls[0].args, []);
  assert.ok(!calls[0].options.shell);
  mock.mock.mockImplementationOnce(() => {
    const failed = new EventEmitter();
    queueMicrotask(() => failed.emit("error", new Error("test-spawn-failure")));
    return failed;
  });
  await assert.rejects(quick.runQuickLaunch("cursor"), /test-spawn-failure/);
  await fs.writeFile(metadata, '{"version":"3.36.4-rc.1"}');
  assert.equal(await quick.runQuickLaunch("cursor"), "connected");
  assert.equal(calls.length, 1);
});

test("the guardian must not terminate a regular Cursor launched from a restricted installation", async t => {
  const { exe, metadata } = await fixture(t);
  const { canMonitorCursorStartup } = await import("../src/cursor-bundle.mjs");
  assert.equal(canMonitorCursorStartup([exe]), false);
  assert.equal(canMonitorCursorStartup([path.join(os.tmpdir(), "missing-install", "Cursor.exe"), exe]), false);
  await fs.writeFile(metadata, '{"version":"2.5.1"}');
  assert.equal(canMonitorCursorStartup([exe]), true);
});

test("a running startup monitor rechecks the observed Cursor bundle before each stop", async t => {
  const { exe, metadata } = await fixture(t);
  const { canMonitorCursorStartup, canRepairCursorExecutable } = await import("../src/cursor-bundle.mjs");
  const { repairDesktopProcess } = await import("../../adapter-desktop-cdp/dist/startup-repair.js");
  const update = version => fs.writeFile(metadata, JSON.stringify({ version }));
  await update("2.0.0");
  assert.equal(canMonitorCursorStartup([exe]), true);
  const spec = { kind: "cursor", processName: "Cursor.exe", displayName: "Cursor", defaultPort: 9341,
    executableCandidates: [exe], canRepairExecutable: canRepairCursorExecutable };
  for (const mode of ["updated", "during-port-selection", "during-close", "supported"]) {
    await update(mode === "updated" ? "3.36.4" : "2.0.0");
    const row = { pid: 40, createdAtMs: 999, executablePath: exe, commandLine: '"' + exe + '"', port: null };
    const actions = [];
    let now = 1000, alive = true;
    await repairDesktopProcess(spec, row, undefined, {
      exists: () => true, now: () => now, sleep: async ms => { now += ms; },
      pickPort: async () => { if (mode === "during-port-selection") await update("3.36.4"); return 9341; },
      listProcesses: async () => alive ? [row] : [],
      terminate: async () => {
        actions.push("close");
        if (mode === "during-close") await update("3.36.4");
        else alive = false;
        return true;
      },
      forceTerminate: async () => { actions.push("force"); alive = false; return true; },
      launch: async () => { actions.push("launch"); },
      waitForCdp: async () => null,
    });
    assert.deepEqual(actions, mode === "supported" ? ["close", "launch"] : mode === "during-close" ? ["close"] : [], mode);
  }
});

for (const mode of ["missing bundle", "invalid metadata", "conflict", "unreadable executable"]) {
  test("Cursor startup repair leaves an unverified installation alone: " + mode, async t => {
    const { exe, metadata } = await fixture(t);
    const { canRepairCursorExecutable } = await import("../src/cursor-bundle.mjs");
    if (mode === "missing bundle") await fs.unlink(path.join(path.dirname(metadata), "out", "main.js"));
    if (mode === "invalid metadata") await fs.writeFile(metadata, "{bad");
    if (mode === "conflict") await fs.writeFile(path.join(path.dirname(metadata), "product.json"), '{"version":"2.0.0"}');
    if (mode === "unreadable executable") {
      await fs.writeFile(metadata, '{"version":"2.0.0"}');
      await fs.unlink(exe);
      await fs.mkdir(exe);
    }
    assert.equal(canRepairCursorExecutable(exe), false);
  });
}

test("two Cursor installations share a monitor but only the supported executable is repaired", async t => {
  const normal = await fixture(t);
  const restricted = await fixture(t);
  await fs.writeFile(normal.metadata, '{"version":"2.0.0"}');
  const { canMonitorCursorStartup, canRepairCursorExecutable } = await import("../src/cursor-bundle.mjs");
  const { repairDesktopProcess } = await import("../../adapter-desktop-cdp/dist/startup-repair.js");
  const candidates = [restricted.exe, normal.exe];
  assert.equal(canMonitorCursorStartup(candidates), true);
  assert.equal(canMonitorCursorStartup([...candidates].reverse()), true);
  const spec = { kind: "cursor", processName: "Cursor.exe", displayName: "Cursor", defaultPort: 9341,
    executableCandidates: candidates, canRepairExecutable: canRepairCursorExecutable };
  for (const exe of candidates) {
    const row = { pid: 40, createdAtMs: 999, executablePath: exe, commandLine: '"' + exe + '"', port: null };
    const actions = [];
    let now = 1000;
    await repairDesktopProcess(spec, row, undefined, {
      exists: () => true, now: () => now, sleep: async ms => { now += ms; },
      pickPort: async () => 9341, listProcesses: async () => actions.length ? [] : [row],
      terminate: async p => { actions.push(["close", p.executablePath]); return true; },
      forceTerminate: async () => assert.fail("unexpected force"),
      launch: async target => { actions.push(["launch", target]); }, waitForCdp: async () => null,
    });
    assert.deepEqual(actions, exe === normal.exe ? [["close", exe], ["launch", exe]] : []);
  }
});
