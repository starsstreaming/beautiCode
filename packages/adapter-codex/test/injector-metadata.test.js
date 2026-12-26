import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireInjectorLock } from "../dist/injector-lock.js";

test("metadata sync failure releases the injector reservation", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"bc-injector-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const file = path.join(root,"injector.lock");
  const open = fs.open.bind(fs);
  const mock = t.mock.method(fs,"open",async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if ("port" in JSON.parse(await fs.readFile(file,"utf8"))) throw Error("metadata sync");
        return sync();
      };
    }
    return handle;
  });
  const acquire = () => acquireInjectorLock(root,9335);
  await assert.rejects(acquire, /metadata sync/);
  mock.mock.restore();
  const release = await acquire();
  try {
    const record = JSON.parse(await fs.readFile(file,"utf8"));
    assert.equal(record.port,9335);
    assert.equal(record.pid,process.pid);
    assert.ok(record.nonce);
  } finally { await release(); }
});
