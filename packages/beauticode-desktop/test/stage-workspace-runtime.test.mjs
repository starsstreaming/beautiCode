import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stageWorkspaceRuntime } from "../../../scripts/stage-workspace-runtime.mjs";

test("stage current inputs without deleting outputs that other builds may still read", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bc-stage-inputs-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = async (rel, body) => { const f = path.join(root, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, body); };
  const text = rel => fs.readFile(path.join(root, rel), "utf8");
  await file("src/nested/example.ts", "export const a = 1");
  await file("src/types.d.ts", "declare const name: string");
  await file("dist/nested/example.js", "export const a = 1;");
  await file("dist/renamed-away.js", "old");
  await file("src/renderer/current.css", "body {}");
  await file("dist/renderer/retired.css", "old CSS");
  await stageWorkspaceRuntime(path.join(root,"dist"), path.join(root,"stage"), {codexRenderer:true});
  assert.equal(await text("stage/nested/example.js"), "export const a = 1;");
  assert.equal(await text("stage/renderer/current.css"), "body {}");
  for (const rel of ["stage/renamed-away.js","stage/renderer/retired.css","stage/types.d.js"]) {
    await assert.rejects(text(rel), {code:"ENOENT"});
  }
  assert.equal(await text("dist/renamed-away.js"),"old");
  assert.equal(await text("dist/renderer/retired.css"),"old CSS");
  await file("src/unbuilt.ts","export {}");
  await assert.rejects(stageWorkspaceRuntime(path.join(root,"dist"),path.join(root,"stage2")), {code:"ENOENT"});
});
