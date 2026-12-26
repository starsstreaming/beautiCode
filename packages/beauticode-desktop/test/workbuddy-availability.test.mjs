import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { detectHostAvailability, resolveRegisteredExecutable } from "../src/index.mjs";
import { isWorkBuddyMainProcess } from "../../adapter-workbuddy/dist/index.js";

test("WorkBuddy pre-detection resolves custom-drive registry installs, default paths, conflicts and launcher vs main roles", () => {
  const baseEnv = {
    LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
    APPDATA: "C:\\Users\\demo\\AppData\\Roaming",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
  };

  // 1. Custom drive E: registered install is detected by detectHostAvailability.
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
    exists: (p) => path.win32.normalize(String(p)).toLowerCase() === defaultExe.toLowerCase(),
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
