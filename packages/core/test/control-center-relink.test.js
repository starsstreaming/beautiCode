import test from "node:test";
import assert from "node:assert/strict";
import { createControlCenterBackend } from "../dist/index.js";

import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { executeRepairAction } from "../../beauticode-desktop/src/control-actions.mjs";

import { openLibrary } from "../../beauticode-desktop/src/theme-library.mjs";
const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");

for (const host of ["codex", "dsh"]) {
  for (const mode of ["current", "retry", "inactive", "switched", "diagnosis-error"]) {
    test(host + " relink through the control center: " + mode, async t => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-relink-"));
      t.after(() => fs.rm(tmp, { recursive: true, force: true }));
      const dataRoot = path.join(tmp, "store");
      const store = openLibrary(host, dataRoot);
      const old = path.join(tmp, "first.png");
      const fresh = path.join(tmp, "next.png");
      const active = path.join(tmp, "active.png");
      await fs.writeFile(old, png);
      await store.commitImport({ type: "image", imagePath: old, source: "local" });
      const { id: themeId } = await store.saveCurrentTheme("To relink");
      if (mode === "inactive") {
        await fs.writeFile(active, png);
        await store.commitImport({ type: "image", imagePath: active, source: "local" });
        await store.saveCurrentTheme("Other");
      }
      await fs.rename(old, fresh);
      let calls = 0;
      const backend = createControlCenterBackend({
        host, dataRoot, store, pickMedia: async () => ({ cancelled: false, path: fresh }),
        loadDesktopModules: async () => ({
          openLibrary, executeRepairAction: (req, deps) => executeRepairAction(req, {
            ...deps, diagnose: async () => {
              if (mode === "diagnosis-error") throw new Error("diagnostic unavailable");
              if (mode === "switched") {
                await fs.writeFile(active, png);
                await store.commitImport({ type: "image", imagePath: active, source: "local" });
              }
              return { hosts: [] };
            },
          }),
        }),
        applyCurrentHostTheme: async input => {
          assert.deepEqual(input, { themeId });
          if (++calls === 1 && mode === "retry") return { ok: false, error: "decode failed" };
          await store.commitImport((await store.loadSavedTheme(themeId)).input);
          return { ok: true };
        },
      });
      const payload = { host, themeId };
      const result = await backend.handle({ action: "relink", payload });
      const current = async () => (await store.readActiveManifest()).background.source.path;
      assert.equal((await store.loadSavedTheme(themeId)).input.imagePath, fresh);
      if (mode === "switched") {
        assert.equal(calls, 0, "a newer selection wins while diagnosis is pending");
        assert.equal(await current(), active);
        assert.notEqual(result.reapplyRequired, true);
        return;
      }
      if (mode === "retry") {
        assert.equal(result.ok, false);
        assert.match(result.error, /重新应用/);
        assert.equal(await current(), old);
        assert.equal((await backend.handle({ action: "apply", payload })).ok, true);
      } else assert.equal(result.ok, true, result.error);
      assert.equal(calls, mode === "inactive" ? 0 : mode === "retry" ? 2 : 1);
      assert.equal(await current(), mode === "inactive" ? active : fresh);
    });
  }
}
