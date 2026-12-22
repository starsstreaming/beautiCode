import path from "node:path";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { assertSafeBasename, mutateLibrary } from "./theme-core.mjs";

const idPattern = /^library-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hash = async file => {
  const data = createHash("sha256");
  const handle = await fs.open(file, "r");
  try {
    for await (const bytes of handle.createReadStream({ autoClose: false })) data.update(bytes);
    return data.digest("hex");
  } finally { await handle.close(); }
};

// This is an undo operation for a local deletion. It never imports external
// directories, replaces a live id, or follows a path from a manifest.
export async function recoverDeleted(store, { snapshot, ids, confirm }) {
  const root = store.paths.snapshotsDir;
  if (!root) throw new Error("请从该宿主的配置备份中恢复。");
  if (!(await fs.lstat(root)).isDirectory()) throw new Error("无效的备份目录。");
  const list = (await fs.readdir(root)).filter(name => idPattern.test(name));
  if (!snapshot && !confirm) {
    const backups = [];
    for (const name of list) {
      const info = await fs.lstat(path.join(root, name));
      if (info.isDirectory()) backups.push({ snapshot: name, created: info.ctime.toISOString() });
    }
    return backups.sort((a,b) => b.created.localeCompare(a.created));
  }
  if (!list.includes(snapshot)) throw new Error("请选择本机快照。");
  const source = path.join(root, snapshot);
  if (!(await fs.lstat(source)).isDirectory()) throw new Error("快照已变化。");
  const available = await fs.readdir(source);
  const selected = ids ?? available;
  if (selected.length > store.maxSavedThemes || new Set(selected).size !== selected.length) throw new Error("选择无效。");
  async function restore(saved) {
    const existing = new Set((await fs.readdir(saved)).map(name => name.toLowerCase()));
    const items = [];
    let bytes = 0;
    for (const id of selected) {
      assertSafeBasename(id, "id");
      if (!available.includes(id) || id === "builtin-gallery") throw new Error("快照没有此用户主题。");
      const dir = path.join(source, id);
      if (!(await fs.lstat(dir)).isDirectory()) throw new Error("无效的主题目录。");
      const keep = existing.has(id.toLowerCase());
      items.push({ id, action: keep ? "keep" : "restore" });
      if (keep) continue;
      const files = await fs.readdir(dir);
      if (!files.includes("theme.json") || !files.includes("background.json") || files.length > 32) throw new Error("快照不完整。");
      const dest = path.join(saved, id);
      if (confirm) await fs.mkdir(dest);
      for (const name of files) {
        assertSafeBasename(name, "file");
        const file = path.join(dir, name);
        const info = await fs.lstat(file);
        if (!info.isFile() || (bytes += info.size) > store.maxSavedBytes) throw new Error("无效的快照文件。");
        if (confirm) {
          const target = path.join(dest, name);
          await fs.copyFile(file, target, fs.constants.COPYFILE_EXCL);
          if (await hash(file) !== await hash(target)) throw new Error("恢复校验失败。");
        }
      }
    }
    return { preview: !confirm, items };
  }
  return confirm ? mutateLibrary(store, restore) : restore(store.paths.savedDir);
}
