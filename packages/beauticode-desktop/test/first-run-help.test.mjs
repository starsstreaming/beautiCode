import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { helpText } from "../src/index.mjs";

const cli = fileURLToPath(new URL("../bin/beauticode-desktop.mjs", import.meta.url));

test("desktop help includes setup and verification when npm suppresses the reminder", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc-help-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { USERPROFILE: home, HOME: home, LOCALAPPDATA: home, APPDATA: home, XDG_DATA_HOME: home };
  for (const args of [[], ["--help"]]) {
    const p = spawnSync(process.execPath, [cli, ...args], {
      cwd: home, windowsHide: true, encoding: "utf8",
      env: { ...process.env, ...env, npm_config_ignore_scripts: "true" },
    });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /beauticode-desktop all install/);
    assert.match(p.stdout, /npm exec -- beauticode-desktop all install/);
    assert.match(p.stdout, /启动项/);
    assert.match(p.stdout, /beauticode-desktop all status/);
  }
  assert.deepEqual(fs.readdirSync(home), []);
});

test("the Linux CLI keeps its own command name", () => {
  const text = helpText("beauticode-linux", "linux");
  assert.match(text, /beauticode-linux all/);
  assert.doesNotMatch(text, /beauticode-desktop all install/);
});
