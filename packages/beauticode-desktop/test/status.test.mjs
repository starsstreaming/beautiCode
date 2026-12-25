import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HOSTS, detectHostAvailability, getHostStatus, resolveRegisteredExecutable, statusText } from "../src/index.mjs";
import { isWorkBuddyMainProcess } from "../../adapter-workbuddy/dist/index.js";

test("status is read-only and reports missing package runtime without touching user state", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "beauticode-desktop-status-"));
  try {
    const before = await fs.readdir(root);
    const result = getHostStatus("cursor", {
      runtimeRoot: root,
      home: path.join(root, "fake-home"),
      env: {},
      platform: "win32",
    });
    assert.equal(result.host, "cursor");
    assert.equal(result.runtimeReady, false);
    assert.ok(result.missingRuntime.length > 0);
    assert.equal(result.installed, false);
    assert.deepEqual(await fs.readdir(root), before);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("status has an explicit read-only result for every supported host", () => {
  for (const host of HOSTS) {
    const result = getHostStatus(host, {
      runtimeRoot: "C:/package/runtime",
      home: "C:/Users/test",
      env: {},
      platform: "win32",
      exists: () => false,
    });
    assert.equal(result.host, host);
    assert.equal(result.installed, false);
    assert.equal(result.runtimeReady, false);
    assert.match(statusText(result), new RegExp(host));
  }
});

test("status uses the Windows Startup folder as the canonical runner marker", () => {
  const appData = "C:/Users/test/AppData/Roaming";
  const startup = path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  for (const host of ["workbuddy", "cursor", "doubao", "doubaowork"]) {
    const marker = path.join(startup, `beauticode-${host === "workbuddy" ? "wb" : host}-runner.vbs`).replaceAll("\\", "/");
    const result = getHostStatus(host, {
      runtimeRoot: "C:/package/runtime",
      home: "C:/Users/test",
      env: { APPDATA: appData },
      platform: "win32",
      exists: (candidate) => candidate.replaceAll("\\", "/") === marker,
    });
    assert.equal(result.installed, true, host);
  }
});

test("status does not mistake the retired APPDATA-root marker for an install", () => {
  const appData = "C:/Users/test/AppData/Roaming";
  for (const host of ["workbuddy", "cursor", "doubao", "doubaowork"]) {
    const legacy = path.join(appData, `beauticode-${host === "workbuddy" ? "wb" : host}-runner.vbs`).replaceAll("\\", "/");
    const result = getHostStatus(host, {
      runtimeRoot: "C:/package/runtime",
      home: "C:/Users/test",
      env: { APPDATA: appData },
      platform: "win32",
      exists: (candidate) => candidate.replaceAll("\\", "/") === legacy,
    });
    assert.equal(result.installed, false, host);
  }
});

test("A07: WorkBuddy pre-detection resolves custom-drive registry installs, default paths, conflicts and launcher vs main roles", () => {
  const baseEnv = {
    LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
    APPDATA: "C:\\Users\\demo\\AppData\\Roaming",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
  };

  // 1. Custom drive E: registered install is detected by detectHostAvailability in PR A.
  const eExe = "E:\\Apps\\WorkBuddy\\WorkBuddy.exe";
  const customDrive = detectHostAvailability("workbuddy", {
    platform: "win32",
    home: "C:\\Users\\demo",
    env: baseEnv,
    exists: (p) => String(p).toLowerCase() === eExe.toLowerCase(),
    realpath: (p) => p,
    queryRegistered: () => [{ DisplayName: "WorkBuddy", InstallLocation: "E:\\Apps\\WorkBuddy" }],
  });
  assert.deepEqual(customDrive, { host: "workbuddy", available: true, reason: "detected" });

  // 2. Default install path still works without registry records.
  const defaultExe = "C:\\Users\\demo\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe";
  const defaultPath = detectHostAvailability("workbuddy", {
    platform: "win32",
    home: "C:\\Users\\demo",
    env: baseEnv,
    exists: (p) => String(p).toLowerCase() === defaultExe.toLowerCase(),
    realpath: (p) => p,
    queryRegistered: () => [],
  });
  assert.deepEqual(defaultPath, { host: "workbuddy", available: true, reason: "detected" });

  // 3. Multiple conflicting registry records fail closed (do not guess).
  const conflictA = "D:\\WB1\\WorkBuddy.exe";
  const conflictB = "E:\\WB2\\WorkBuddy.exe";
  assert.equal(
    resolveRegisteredExecutable("workbuddy", {
      query: () => [
        { DisplayName: "WorkBuddy", InstallLocation: "D:\\WB1" },
        { DisplayName: "WorkBuddy 5.13", InstallLocation: "E:\\WB2" },
      ],
      exists: (p) => [conflictA.toLowerCase(), conflictB.toLowerCase()].includes(String(p).toLowerCase()),
      realpath: (p) => p,
    }),
    null,
  );
  assert.deepEqual(
    detectHostAvailability("workbuddy", {
      platform: "win32",
      home: "C:\\Users\\demo",
      env: baseEnv,
      exists: (p) => [conflictA.toLowerCase(), conflictB.toLowerCase()].includes(String(p).toLowerCase()),
      realpath: (p) => p,
      queryRegistered: () => [
        { DisplayName: "WorkBuddy", InstallLocation: "D:\\WB1" },
        { DisplayName: "WorkBuddy 5.13", InstallLocation: "E:\\WB2" },
      ],
    }),
    { host: "workbuddy", available: false, reason: "host-not-found" },
  );

  // 4. Launcher (WorkBuddy.exe) vs 5.13+ main process (WorkBuddy-app.exe) roles stay distinct & valid.
  assert.equal(isWorkBuddyMainProcess(`"${eExe}"`, "WorkBuddy.exe", eExe, "win32"), true);
  assert.equal(
    isWorkBuddyMainProcess(`"E:\\Apps\\WorkBuddy\\WorkBuddy-app.exe"`, "WorkBuddy-app.exe", "E:\\Apps\\WorkBuddy\\WorkBuddy-app.exe", "win32"),
    true,
  );
  assert.equal(
    isWorkBuddyMainProcess(`"${eExe}" --stdio`, "WorkBuddy.exe", eExe, "win32"),
    false,
  );
});
