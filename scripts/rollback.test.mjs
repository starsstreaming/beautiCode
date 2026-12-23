import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rollback, sha256 } from "./rollback.mjs";

function fixture(t) {
  const temp = fs.realpathSync(process.env.TEMP);
  const dir = fs.mkdtempSync(path.join(temp, "rollback-test-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), temp);
    fs.rmSync(dir, { recursive: true });
  });
  const root = path.join(dir, "store");
  const backup = path.join(dir, "backup");
  const to = path.join(dir, "copy");
  const data = path.join(root, "saved", "主题");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(root, "settings.json"), '{"position":12}');
  fs.writeFileSync(path.join(root, ".unknown"), Buffer.from([0, 255]));
  const args = ["--root", root, "--backup", backup];
  const run = (...argv) => {
    const events = [];
    rollback(argv, event => events.push(event));
    return events;
  };
  return { dir, root, data, backup, to, args, run };
}

test("CLI defaults to a read-only plan and rejects ambiguous flags", t => {
  const { args, backup } = fixture(t);
  const cli = fileURLToPath(new URL("./rollback.mjs", import.meta.url));
  for (const flags of [[], ["--apply=false"], ["--apply", "--apply"], ["--force"], ["--root", "."]]) {
    const result = spawnSync(process.execPath, [cli, "backup", ...args, ...flags],
      { windowsHide: true, encoding: "utf8" });
    assert.equal(result.status, flags.length ? 1 : 0);
    if (!flags.length) assert.equal(JSON.parse(result.stdout).dryRun, true);
    assert(!fs.existsSync(backup));
  }
});

test("verified restore preserves empty directories, unknown files and an identical original", t => {
  const { root, backup, to, args, run } = fixture(t);
  const [, receipt] = run("backup", ...args, "--apply");
  const pin = ["--sha256", receipt.sha256];
  assert(run("verify", "--backup", backup, ...pin)[0].verified);
  assert.equal(run("restore", ...args, "--apply")[0].action, "already identical");
  assert.throws(() => run("backup", ...args, "--apply"), /already exists/);
  run("restore", ...args, "--to", to);
  assert(!fs.existsSync(to));
  assert(run("restore", ...args, ...pin, "--to", to, "--apply")[1].verified);
  assert.deepEqual(fs.readdirSync(path.join(to, "saved", "主题")), []);
  assert.equal(sha256(path.join(root, ".unknown")), sha256(path.join(to, ".unknown")));
  assert.throws(() => run("restore", ...args, "--to", to, "--apply"), /already exists/);
});

for (const [kind, change] of [
  ["modified", root => fs.writeFileSync(path.join(root, "settings.json"), '{"position":99}')],
  ["added", root => fs.writeFileSync(path.join(root, "saved", "主题", ".extra"), "new")],
  ["deleted", root => fs.unlinkSync(path.join(root, ".unknown"))],
  ["modified", root => { fs.unlinkSync(path.join(root, ".unknown")); fs.mkdirSync(path.join(root, ".unknown")); }],
]) {
  test("never overwrite a post-backup change: " + kind, t => {
    const { root, args, to, run } = fixture(t);
    run("backup", ...args, "--apply");
    change(root);
    const events = [];
    assert.throws(() => rollback(["restore", ...args, "--apply"], e => events.push(e)), /Original changed/);
    assert.equal(events[0].conflicts[0][0], kind);
    run("restore", ...args, "--to", to, "--apply");
    assert.equal(fs.readFileSync(path.join(to, "settings.json"), "utf8"), '{"position":12}');
    assert.deepEqual(run("restore", ...args, "--to", to + "2")[0].conflicts, events[0].conflicts);
    if (kind === "modified") {
      const file = path.join(root, "settings.json");
      if (events[0].conflicts[0][1] === "settings.json") assert.equal(JSON.parse(fs.readFileSync(file)).position, 99);
    }
  });
}

test("reject changed payload, bad receipt and path injection before writing", t => {
  const { backup, args, to, run } = fixture(t);
  run("backup", ...args, "--apply");
  const restore = () => run("restore", ...args, "--to", to, "--apply");
  assert.throws(() => run("verify", "--backup", backup, "--sha256", "bad"), /mismatch/);
  const extra = path.join(backup, "data", "extra");
  fs.writeFileSync(extra, "unexpected");
  assert.throws(restore, /verification failed/);
  fs.unlinkSync(extra);
  const manifest = path.join(backup, "manifest.json");
  const saved = JSON.parse(fs.readFileSync(manifest));
  saved.entries[0][0] = "../escape";
  fs.writeFileSync(manifest, JSON.stringify(saved));
  assert.throws(restore, /verification failed/);
  assert(!fs.existsSync(to));
});

test("reject nested paths, active writers, root substitution and links", t => {
  const { root, backup, args, to, run } = fixture(t);
  assert.throws(() => run("backup", "--root", root, "--backup", path.join(root, "nested")), /Overlapping/);
  const marker = path.join(root, ".beauticode-commit-in-progress");
  fs.writeFileSync(marker, "");
  assert.throws(() => run("backup", ...args, "--apply"), /in progress/);
  fs.unlinkSync(marker);
  run("backup", ...args, "--apply");
  assert.throws(() => run("restore", "--root", to, "--backup", backup), /root mismatch/);
  assert.throws(() => run("restore", ...args, "--to", path.join(backup, "nested")), /Overlapping/);
  fs.symlinkSync(root, to, "junction");
  assert.throws(() => run("restore", ...args, "--to", path.join(to, "nested"), "--apply"), /linked/);
  fs.symlinkSync(root, path.join(backup, "data", "linked"), "junction");
  assert.throws(() => run("verify", "--backup", backup), /Link/);
});

test("fail closed on a missing original and a non-official tarball", t => {
  const { root, args, to, run } = fixture(t);
  assert.throws(() => run("package", "--tarball", path.join(root, ".unknown"), "--to", to, "--apply"), /SHA-256/);
  run("backup", ...args, "--apply");
  fs.renameSync(root, root + "-moved");
  assert.throws(() => run("restore", ...args, "--apply"), /Original changed/);
  run("restore", ...args, "--to", to, "--apply");
  assert(!fs.existsSync(root));
  assert(fs.existsSync(path.join(to, ".unknown")));
});

test("a leftover active-promotion journal without a live marker blocks backup", t => {
  const { root, backup, args, run } = fixture(t);
  const journal = path.join(root, ".beauticode-commit.json");
  fs.writeFileSync(journal, JSON.stringify({
    version: 1, phase: "old-moved", nextDir: "tx-next", backupDir: "active-backup-prev",
  }));
  for (const flags of [[], ["--apply"]]) {
    assert.throws(() => run("backup", ...args, ...flags), /in progress/);
    assert(!fs.existsSync(backup));
  }
  fs.unlinkSync(journal);
  assert.equal(run("backup", ...args, "--apply")[1].verified, true);
});
