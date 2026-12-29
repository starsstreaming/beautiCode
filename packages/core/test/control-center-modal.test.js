import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildControlCenterModalScript,
  CONTROL_CENTER_BINDING,
  createControlCenterBackend,
  resolveControlCenterPreviewFile,
} from "../dist/index.js";

// Valid 1x1 PNG bytes (>128 bytes padded via tEXt chunk so preview checks pass).
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "61".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

test("buildControlCenterModalScript produces valid idempotent scripts for all 6 hosts", () => {
  for (const host of ["codex", "workbuddy", "cursor", "doubao", "doubaowork", "dsh"]) {
    const transport = host === "dsh" ? "fetch" : "binding";
    const script = buildControlCenterModalScript({ host, transport });
    // Syntax check via Function constructor (never executes the IIFE)
    assert.doesNotThrow(() => new Function(script), `${host} script must parse cleanly`);
    assert.match(script, /window\.BeauticodeControlCenter\s*=/);
    assert.match(script, /data-bc-ui/);
    assert.match(script, /外部皮肤站/);
    assert.match(script, /我的主题库/);
    assert.match(script, /诊断与修复/);
    assert.match(script, /该宿主在用/);
    assert.match(script, /CLIENT_CDP_DISABLED/);
    assert.ok(script.includes(CONTROL_CENTER_BINDING));
    if (transport === "fetch") {
      assert.match(script, /__beauticodeTransport\.headers/);
      assert.match(script, /credentials:\s*"same-origin"/);
      assert.match(script, /mode:\s*"same-origin"/);
    }
  }
});

test("reject malformed theme fields without coercion or partial edits", async () => {
  const calls = [];
  const backend = createControlCenterBackend({
    host: "cursor",
    editCurrentHostTheme: async (_id, patch) => { calls.push(patch); return { ok: true }; },
  });
  const edit = patch => backend.handle({ action: "edit", payload: { themeId: "item", ...patch } });
  for (const patch of [{ name: null }, { name: 2 }, { name: ["name"] }, { favorite: "false" },
    { favorite: 1 }, { favorite: null }, { favorite: [], tags: ["new"] }]) {
    assert.equal((await edit(patch)).ok, false);
  }
  assert.deepEqual(calls, []);
  assert.equal((await edit({ name: "renamed", favorite: false })).ok, true);
  assert.deepEqual(calls, [{ name: "renamed", favorite: false }]);
});

test("invalid tag edits preserve the whole draft and only an explicit empty list clears tags", async () => {
  const saved = { name: "unchanged", tags: ["Before"] };
  const backend = createControlCenterBackend({
    host: "workbuddy",
    editCurrentHostTheme: async (_id, patch) => { Object.assign(saved, patch); return { ok: true }; },
  });
  const edit = tags => backend.handle({
    action: "edit", payload: { themeId: "stored", name: "changed", tags },
  });
  for (const tags of [["abc/def"], ["a".repeat(25)], ["good", " "], [42], [null], "tag"]) {
    assert.equal((await edit(tags)).ok, false);
    assert.deepEqual(saved, { name: "unchanged", tags: ["Before"] });
  }
  assert.equal((await edit([])).ok, true);
  assert.deepEqual(saved.tags, []);
});

test("createControlCenterBackend supports local library, pick->import, preview, edit, delete, clear, and isolated online fallback", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bc-cc-backend-"));
  const imgPath = path.join(dir, "sample-wall.png");
  await fs.writeFile(imgPath, TINY_PNG);

  const liveThemes = [
    {
      id: "wb-1",
      name: "晴空壁纸",
      type: "image",
      path: imgPath,
      current: true,
      favorite: false,
      tags: ["风景"],
      savedAt: "2026-12-24T00:00:00.000Z",
    },
  ];
  let cleared = false;
  let appliedCalls = [];
  let importedCalls = [];

  const backend = createControlCenterBackend({
    host: "workbuddy",
    listCurrentHostThemes: async () => liveThemes,
    applyCurrentHostTheme: async (input) => {
      appliedCalls.push(input);
      return { ok: true, message: "applied" };
    },
    clearBackground: async () => {
      cleared = true;
      return { ok: true, message: "cleared" };
    },
    pickMedia: async () => ({ cancelled: false, path: imgPath, name: "sample-wall.png" }),
    importLocalMedia: async (input) => {
      importedCalls.push(input);
      return { ok: true, message: `imported:${input.themeName}` };
    },
    editCurrentHostTheme: async (id, patch) => {
      const target = liveThemes.find((t) => t.id === id);
      if (!target) return { ok: false, error: "not found" };
      Object.assign(target, patch);
      return { ok: true, message: "updated" };
    },
    deleteCurrentHostTheme: async (id) => {
      const idx = liveThemes.findIndex((t) => t.id === id);
      if (idx < 0) return { ok: false, error: "not found" };
      liveThemes.splice(idx, 1);
      return { ok: true, message: "deleted" };
    },
    onlineCatalog: async () => {
      throw new Error("ECONNRESET");
    },
  });

  try {
    const lib = await backend.handle({ action: "library", payload: { scope: "current" } });
    assert.equal(lib.ok, true);
    assert.equal(lib.themes.length, 1);
    assert.equal(lib.themes[0].name, "晴空壁纸");
    assert.equal(lib.themes[0].hasPreview, true);
    // Must never leak raw absolute path into renderer payload
    assert.equal(JSON.stringify(lib).includes(dir), false);

    const preview = await backend.handle({
      action: "preview",
      payload: { host: "workbuddy", themeId: "wb-1" },
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.mode, "data-url");
    assert.match(preview.dataUrl, /^data:image\/png;base64,/);

    const picked = await backend.handle({ action: "pick", payload: { kind: "image" } });
    assert.equal(picked.ok, true);
    assert.ok(picked.selectionId);
    assert.equal(picked.suggestedName, "sample-wall");

    for (const themeName of ["sunset: blue", "a".repeat(81), "bad/name"]) {
      const invalid = await backend.handle({
        action: "import-selected", payload: { selectionId: picked.selectionId, themeName },
      });
      assert.equal(invalid.ok, false);
      assert.match(invalid.error, /名称无效/);
    }
    assert.equal(importedCalls.length, 0);

    const imported = await backend.handle({
      action: "import-selected",
      payload: { selectionId: picked.selectionId, themeName: "新导入皮肤" },
    });
    assert.equal(imported.ok, true);
    assert.equal(importedCalls.length, 1);
    assert.equal(importedCalls[0].themeName, "新导入皮肤");
    const replay = await backend.handle({
      action: "import-selected", payload: { selectionId: picked.selectionId, themeName: "Second" },
    });
    assert.equal(replay.ok, false);
    assert.equal(importedCalls.length, 1);

    const edited = await backend.handle({
      action: "edit",
      payload: { host: "workbuddy", themeId: "wb-1", name: "新名字", favorite: true, tags: ["夜景", "护眼"] },
    });
    assert.equal(edited.ok, true);
    assert.equal(liveThemes[0].name, "新名字");
    assert.equal(liveThemes[0].favorite, true);
    assert.deepEqual(liveThemes[0].tags, ["夜景", "护眼"]);

    const applied = await backend.handle({
      action: "apply",
      payload: { host: "workbuddy", themeId: "wb-1" },
    });
    assert.equal(applied.ok, true);
    assert.deepEqual(appliedCalls[0], { themeId: "wb-1" });

    const online = await backend.handle({ action: "online-catalog", payload: {} });
    assert.equal(online.ok, false);
    assert.match(online.error, /不影响本地/);

    const clr = await backend.handle({ action: "clear" });
    assert.equal(clr.ok, true);
    assert.equal(cleared, true);

    const del = await backend.handle({
      action: "delete",
      payload: { host: "workbuddy", themeId: "wb-1" },
    });
    assert.equal(del.ok, true);
    assert.equal(liveThemes.length, 0);

    // Security & validation checks: invalid host traversal and invalid online skin IDs must be rejected.
    assert.equal(await resolveControlCenterPreviewFile("../evil", "wb-1"), null);
    const badOnline = await backend.handle({
      action: "online-install",
      payload: { id: "../bad-skin" },
    });
    assert.equal(badOnline.ok, false);
    assert.match(badOnline.error, /无效/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
