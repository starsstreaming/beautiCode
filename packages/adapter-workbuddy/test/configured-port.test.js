import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_WORKBUDDY_CDP_PORT,
  WORKBUDDY_CDP_ENV_KEY,
  ensureWorkBuddyCdp,
} from "../dist/index.js";

async function fixture(t, livePort) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-wb-port-"));
  const env = { APPDATA: root, HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, [WORKBUDDY_CDP_ENV_KEY]: "9361" };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const dir = path.join(root, ...(process.platform === "darwin" ? ["Library", "Application Support"] : []), "beauticode");
  await fs.mkdir(dir, { recursive: true });
  const seen = new Set();
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    seen.add(Number(url.port));
    if (livePort && Number(url.port) !== livePort) return new Response(null, {status:404});
    const page = { id: "test", type: "page", url: "file:///opt/WorkBuddy/resources/app.asar/renderer/index.html" };
    return Response.json(url.pathname === "/json/list" ? [page] : { Browser: "WorkBuddy" });
  });
  return {
    seen,
    write: text => fs.writeFile(path.join(dir, "workbuddy-port.json"), text),
    connect: async preferredPort => (await ensureWorkBuddyCdp({ launch: false, restartIfBlind: false, preferredPort })).port,
  };
}

test("WorkBuddy quick launch prefers the saved port outside the fallback list unless explicitly overridden", async t => {
  const { write, connect, seen } = await fixture(t);
  await write('{"port":9360}');
  assert.equal(await connect(), 9360);
  assert.ok(seen.has(9360));
  seen.clear();
  assert.equal(await connect(9399), 9399);
  assert.ok(!seen.has(9360));
  await write('{"port":"9362"}');
  assert.equal(await connect(), 9362);
});

test("a stale record cannot mask a connected WorkBuddy on the environment port", async t => {
  const { write, connect, seen } = await fixture(t, 9361);
  await write('{"port":9360}');
  assert.equal(await connect(), 9361);
  assert.ok(seen.has(9360));
  assert.ok(seen.has(9361));
  seen.clear();
  await assert.rejects(connect(9399), /CDP/);
  assert.ok(!seen.has(9360) && !seen.has(9361));
});

test("WorkBuddy uses a valid environment port when the record is absent or invalid", async t => {
  const { write, connect } = await fixture(t);
  assert.equal(await connect(), 9361);
  for (const text of ["{", "null", '{"port":true}', '{"port":-1}', '{"port":65536}', '{"port":1.5}', '{"port":"0x10"}']) {
    await write(text);
    assert.equal(await connect(), 9361, text);
  }
  for (const value of ["", "1e3", "0", "65536", "9360/x"]) {
    process.env[WORKBUDDY_CDP_ENV_KEY] = value;
    assert.equal(await connect(), DEFAULT_WORKBUDDY_CDP_PORT);
  }
});
