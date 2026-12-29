import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { acquireDshInjectorLock } from "../dist/injector-lock.js";

async function abandoned(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-dsh-restart-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const entry = new URL("../dist/injector-lock.js", import.meta.url).href;
  const child = [
    "const { acquireDshInjectorLock } = await import(process.argv[1]);",
    "await acquireDshInjectorLock(process.argv[2]);",
    "process.exit(0);",  // Simulate abrupt host shutdown before disposal.
  ].join("\n");
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", child, entry, root],
    { windowsHide: true, timeout: 10000 });
  const file = path.join(root, "injector.lock");
  const record = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(record.host, "dsh");
  return { root, file, record };
}

test("an immediate DSH restart recovers the exited host's complete injector record", async t => {
  const { root, file, record } = await abandoned(t);
  const release = await acquireDshInjectorLock(root);
  try {
    const next = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(next.host, "dsh");
    assert.equal(next.pid, process.pid);
    assert.notEqual(next.nonce, record.nonce);
    await assert.rejects(acquireDshInjectorLock(root), /Another/);
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).nonce, next.nonce);
  } finally { await release(); }
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
});

test("DSH keeps the normal grace period for incomplete, foreign or unverifiable owners", async t => {
  const { root, file, record } = await abandoned(t);
  const past = new Date(Date.now() - 10000);
  const previous = { ...record, startedAt: past.toISOString() };
  for (const fields of [{ pid: process.pid }, { host: "codex" }, { port: 9335 }, { nonce: "x" }, { startedAt: "broken" }]) {
    const saved = JSON.stringify({ ...previous, ...fields });
    await fs.writeFile(file, saved);
    await fs.utimes(file, past, past);
    await assert.rejects(acquireDshInjectorLock(root), /Another/);
    assert.equal(await fs.readFile(file, "utf8"), saved);
  }
  await fs.writeFile(file, JSON.stringify(previous));
  await fs.utimes(file, past, past);
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === previous.pid && signal === 0) throw Object.assign(new Error("denied"), {code:"EPERM"});
    return kill(pid, signal);
  });
  await assert.rejects(acquireDshInjectorLock(root), /Another/);
  assert.equal(await fs.readFile(file, "utf8"), JSON.stringify(previous));
});

test("a different lock observed by exclusive open cannot inherit the DSH restart grace", async t => {
  const { root, file, record } = await abandoned(t);
  const past = new Date(Date.now() - 10000);
  await fs.writeFile(file, JSON.stringify({ ...record, startedAt: past.toISOString() }));
  await fs.utimes(file, past, past);
  const replacement = JSON.stringify({ ...record, host: "codex", startedAt: past.toISOString() });
  const open = fs.open.bind(fs);
  let exchanged = false;
  t.mock.method(fs, "open", async (...args) => {
    if (!exchanged && args[0] === file && args[1] === "wx") {
      exchanged = true;
      await fs.writeFile(file, replacement);
      await fs.utimes(file, past, past);
    }
    return open(...args);
  });
  let release;
  try {
    await assert.rejects(async () => { release = await acquireDshInjectorLock(root); }, /Another/);
    assert.equal(exchanged, true);
    assert.equal(await fs.readFile(file, "utf8"), replacement);
  } finally { await release?.(); }
});

test("DSH refuses to read linked or oversized injector records during restart", async t => {
  const { file, root, record } = await abandoned(t);
  const alias = path.join(root, "alias");
  const read = fs.readFile.bind(fs);
  let attempts = 0;
  t.mock.method(fs, "readFile", (...args) => {
    if (args[0] === file) attempts++;
    return read(...args);
  });
  await fs.link(file, alias);
  await assert.rejects(acquireDshInjectorLock(root));
  assert.equal(attempts, 0);
  await fs.unlink(alias);
  await fs.writeFile(file, JSON.stringify({ ...record, padding: "x".repeat(5000) }));
  await assert.rejects(acquireDshInjectorLock(root));
  assert.equal(attempts, 0);
});
