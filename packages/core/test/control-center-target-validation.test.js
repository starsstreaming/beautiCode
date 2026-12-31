import test from "node:test";
import assert from "node:assert/strict";
import { createControlCenterBackend } from "../dist/index.js";

test("explicit invalid target is never silently redirected to current host for mutations", async () => {
  const calls = [];
  for (const host of ["codex","dsh","workbuddy","cursor","doubao","doubaowork"]) {
    const backend = createControlCenterBackend({
      host,
      deleteCurrentHostTheme: async id => { calls.push([host,id]); return { ok:true }; },
      applyCurrentHostTheme: async () => ({ok:true}), clearBackground: async () => ({ok:true}),
    });
    const payload = { themeId:"shared-name" };
    for (const value of ["obsolete-host", null, "", 123]) {
      const r = await backend.handle({ action:"delete", payload:{...payload,host:value} });
      assert.equal(r.ok,false, `${host}: ${String(value)} must not be treated as self`);
    }
    assert.equal((await backend.handle({ action:"delete", payload })).ok,true);
    assert.equal((await backend.handle({ action:"delete", payload:{...payload,host} })).ok,true);
  }
  assert.equal(calls.length, 12);
});

import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { executeRepairAction } from "../../beauticode-desktop/src/control-actions.mjs";

for (const action of ["relink", "backup"]) {
  test(`${action} uses the profile selected by Codex/DSH, not the default profile`, async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(),"bc-cc-profiles-"));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const defaultRoot = path.join(tmp, "default");
    const customRoot = path.join(tmp, "secondary");
    const seen = [];
    for (const host of ["codex","dsh"]) {
      const backend = createControlCenterBackend({host,dataRoot: customRoot,
        pickMedia: async () => ({cancelled:false,path:"chosen-by-current-host.png"}),
        loadDesktopModules: async () => {
          const openLibrary = (_h,root=defaultRoot) => ({ root });
          return { openLibrary, executeRepairAction: (request,deps) => executeRepairAction(request, {
            // Isolate the host OS, dialogs, default root and Doctor (only test the routing).
            openStore: h => openLibrary(h), pickMedia: async () => ({cancelled:false,path:"fallback.png"}),
            relinkTheme: async (store, _host, options) => {seen.push([store.root,options.file]);},
            backupConfig: async (_h, {store}) => {seen.push([store.root]); return {ok:true};},
            diagnose: async () => ({hosts:[]}), ...deps,
          }) };
        }
      });
      const r = await backend.handle(action === "relink"
        ? {action, payload:{host, themeId:"a"}} : {action:"repair",payload:{action, host}});
      assert.equal(r.ok,true, r.error);
    }
    const expected = action === "relink" ? [customRoot, "chosen-by-current-host.png"] : [customRoot];
    assert.deepEqual(seen, [expected,expected]);
  });
}

import { openLibrary } from "../../beauticode-desktop/src/theme-library.mjs";
const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");
for (const action of ["relink", "backup"]) {
  test(`${action} operates on real secondary-profile files`, async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(),"bc-cc-real-profiles-"));
    t.after(() => fs.rm(tmp, {recursive:true,force:true}));
    const defaultRoot = path.join(tmp,"primary"), dataRoot = path.join(tmp,"secondary");
    const host = "codex", src = path.join(tmp,"first.png"), fresh = path.join(tmp,"next.png");
    const def = openLibrary(host,defaultRoot), other = openLibrary(host,dataRoot);
    await fs.writeFile(src,png);
    let target;
    for (const [store,name] of [[def,"PrimaryOnly"],[other,"SecondaryOnly"]]) {
      await store.commitImport({type:"image",imagePath:src,source:"local"});
      target = (await store.saveCurrentTheme(name)).id;
    }
    await fs.rename(src, fresh);
    const backend = createControlCenterBackend({ host, dataRoot,
      applyCurrentHostTheme: async ({themeId}) => { assert.equal(themeId, target); return {ok:true}; },
      pickMedia: async () => ({cancelled:false,path:fresh}),
      loadDesktopModules: async () => ({
        openLibrary,
        executeRepairAction: (req,deps) => executeRepairAction(req, {
          env:{ XDG_DATA_HOME:tmp },platform:"linux",home:tmp,
          openStore:h=>openLibrary(h, defaultRoot), pickMedia:async()=>({cancelled:false,path:fresh}),
          diagnose: async () => ({hosts:[]}), ...deps,
        })
      }) });
    if (action === "relink") {
      const r = await backend.handle({action, payload:{host,themeId:target}});
      assert.equal(r.ok,true,r.error);
      assert.equal((await other.loadSavedTheme(target)).input.imagePath,fresh);
    } else {
      const r=await backend.handle({action:"repair",payload:{host,action:"backup"}});
      assert.equal(r.ok,true,r.error);
      const dest = path.join(tmp,"beautiCode","backups");
      const [entry]=await fs.readdir(dest);
      const backed=await fs.readdir(path.join(dest,entry,"saved"));
      assert.deepEqual(backed,[target]);
      const meta = JSON.parse(await fs.readFile(path.join(dest,entry,"saved",target,"theme.json"),"utf8"));
      assert.equal(meta.name,"SecondaryOnly");
    }
  });
}
