import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runCli } from "../../../integrations/deepseek-harness/cli.js";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bc host-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { USERPROFILE: home, HOME: home, LOCALAPPDATA: home, APPDATA: home,
    DSH_HOME: path.join(home, ".dsh"), XDG_DATA_HOME: home, XDG_CONFIG_HOME: home };
  return {home, env};
}

test("a later DSH plugin cannot be replaced by an older package during repair", async t => {
  const { home, env } = fixture(t);
  const dest = path.join(home, "newer");
  const argv = ["--dsh-home", env.DSH_HOME, "--plugin-home", dest];
  fs.mkdirSync(dest);
  const manifest = path.join(dest, "package.json");
  const body = JSON.stringify({ name: "beauticode-dsh", version: "1.10.0-beta.2" });
  fs.writeFileSync(manifest, body);
  fs.writeFileSync(path.join(dest, "index.mjs"), "newer");
  fs.writeFileSync(path.join(dest, "cordis.patch.yml"), "- insert:\n    - id: beauticode-bridge\n");
  await assert.rejects(runCli(argv), /1\.10\.0-beta\.2/);
  assert.equal(fs.readFileSync(manifest, "utf8"), body);
  assert.deepEqual(fs.readdirSync(home), ["newer"]);
});

test("migration must not retire a newer legacy DSH installation", t => {
  const { env, home } = fixture(t);
  const legacy = path.join(home, "beautiCode", "plugin");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "package.json"), JSON.stringify({name: "beauticode-dsh", version: "2.0.0"}));
  fs.writeFileSync(path.join(legacy, "index.mjs"), "sentinel");
  fs.writeFileSync(path.join(legacy, "cordis.patch.yml"), "- insert:\n    - id: beauticode-bridge\n");
  const file = fileURLToPath(new URL("../../../integrations/deepseek-harness/bin/beauticode-dsh", import.meta.url));
  const p = spawnSync(process.execPath, [file], {
    cwd: home, windowsHide: true, env: { ...process.env, ...env, BEAUTICODE_DATA_ROOT: path.dirname(legacy) }, encoding: "utf8",
  });
  assert.equal(p.status, 1);
  assert.match(p.stderr, /2\.0\.0/);
  assert.equal(fs.readFileSync(path.join(legacy, "index.mjs"), "utf8"), "sentinel");
  assert.equal(fs.existsSync(env.DSH_HOME), false);
});
