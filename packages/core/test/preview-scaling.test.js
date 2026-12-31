import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackgroundStore, resolveControlCenterPreviewFile } from "../dist/index.js";
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "61".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

test("B08: resolveControlCenterPreviewFile scales linearly across 12, 100, and 200 themes without O(N^2) full-library scan", async (t) => {
  // A Windows runner can expose TEMP as an 8.3 alias. Resolve only the
  // fixture root before counting calls so validation need not walk the
  // same ancestor chain for each preview. Keep the per-preview bound.
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b08-scale-")));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  async function measure(count) {
    const storeRoot = path.join(dir, `store-${count}`);
    const savedDir = path.join(storeRoot, "saved");
    await fsp.mkdir(savedDir, { recursive: true });
    const ids = [];
    for (let i = 0; i < count; i++) {
      const id = `theme-${String(i).padStart(4, "0")}`;
      const tDir = path.join(savedDir, id);
      await fsp.mkdir(tDir, { recursive: true });
      await fsp.writeFile(path.join(tDir, "bg.png"), TINY_PNG);
      await fsp.writeFile(
        path.join(tDir, "background.json"),
        JSON.stringify({
          schema: "beauticode.background/v1",
          generation: i + 1,
          updatedAt: "2026-12-24T00:00:00.000Z",
          background: { type: "image", image: "bg.png", source: { kind: "managed", file: "bg.png" } },
        }),
      );
      await fsp.writeFile(
        path.join(tDir, "theme.json"),
        JSON.stringify({ id, name: `Theme ${i}`, savedAt: "2026-12-24T00:00:00.000Z" }),
      );
      ids.push(id);
    }

    const origLstat = fsp.lstat;
    let lstatCalls = 0;
    fsp.lstat = async (...args) => {
      lstatCalls += 1;
      return origLstat(...args);
    };
    try {
      for (const id of ids) {
        const res = await resolveControlCenterPreviewFile("codex", id, null, { root: storeRoot });
        assert.ok(res, `preview must resolve for ${id}`);
      }
      // Single-item media validation still rejects deleted/missing media!
      await fsp.rm(path.join(savedDir, ids[0], "bg.png"));
      const missingRes = await resolveControlCenterPreviewFile("codex", ids[0], null, { root: storeRoot });
      assert.equal(missingRes, null, "deleted single-item media must fail validation");
    } finally {
      fsp.lstat = origLstat;
    }
    return lstatCalls;
  }

  const c12 = await measure(12);
  const c100 = await measure(100);
  const c200 = await measure(200);

  // Per-preview lstat must remain constant (~1-3 per preview), proving O(N) linear scaling (NOT O(N^2)!)
  const per12 = c12 / 12;
  const per100 = c100 / 100;
  const per200 = c200 / 200;
  assert.ok(per12 <= 5, `expected <=5 lstats/preview at N=12, got ${per12.toFixed(2)} (total ${c12})`);
  assert.ok(per100 <= 5, `expected <=5 lstats/preview at N=100, got ${per100.toFixed(2)} (total ${c100})`);
  assert.ok(per200 <= 5, `expected <=5 lstats/preview at N=200, got ${per200.toFixed(2)} (total ${c200})`);
  // At N=200, old O(N^2) would be >40,000 lstats; linear O(N) is < 1,000!
  assert.ok(c200 < 1000, `expected linear total lstats <1000 at N=200, got ${c200}`);
});
