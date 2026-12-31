import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pageForProfile } from "../../adapter-codex/test/headless-page.js";

function findHeadlessBrowser() {
  const candidates = [
    process.env.BEAUTICODE_TEST_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

export async function controlCenterPage(t, windowArgs = []) {
  const browser = findHeadlessBrowser();
  if (!browser) {
    t.skip("No headless Edge/Chromium binary found");
    return null;
  }
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-control-edge-"));
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      ...(process.platform === "linux"
        ? [
            // Only isolated Linux CI fixtures need the runner-specific Chrome flags.
            ...(process.env.GITHUB_ACTIONS === "true"
              ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-crash-reporter",
            "--no-pings",
            "--mute-audio",
          ]
        : []),
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-address=127.0.0.1",
      ...windowArgs,
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  child.stderr?.resume();
  t.after(async () => {
    try { child.kill(); } catch {}
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });

  return pageForProfile(profile, child);
}
