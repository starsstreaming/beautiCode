import { parseArgs } from "node:util";
import path from "node:path";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { changeLibrary, inspectLibrary, openLibrary, relink } from "./theme-library.mjs";
import { isPathInsideRoot } from "./theme-core.mjs";

const help = [
  "beauticode-desktop themes <命令> --host codex|dsh|workbuddy|cursor|doubao|doubaowork [--root 独立宿主目录]",
  "  manage | list                       打开本地管理服务或查看清单",
  "  edit --id ID [--name 名称] [--favorite yes|no] [--tags a,b] --confirm",
  "  apply | delete --id ID --confirm     启用或移除保存项，重开宿主生效",
  "  relink --id ID --file 文件 | --from 原目录 --to 新目录 [--confirm]",
  "  export --directory 新目录 [--id ID] [--media]    默认仅配置",
  "  import --directory 目录 [--id ID] [--mode keep|copy|replace] [--confirm]",
  "  copy --to codex|dsh --id ID --media [--confirm]   复制到另一宿主",
  "  recover [--snapshot 快照名] [--id ID] [--confirm]   列出备份或找回删除项",
  "  --id 可重复，导入和修复默认仅预览。仅配置恢复需 --mode replace。",
  "  管理前请退出相应宿主。目录备份包含本机主题信息，请妥善保管。",
  "beauticode-desktop ui [--host 宿主] [--no-open]  打开本机控制中心（总览诊断、一键修复与多宿主主题库）",
  "beauticode-desktop doctor --ui [--host 宿主] [--root 独立宿主目录]  本机只读诊断页（始终诊断全部六宿主；--host 仅选择主题库，默认 codex）",
].join("\n");

const doctorHelp = [
  "beauticode-desktop doctor --ui [--host codex|dsh|workbuddy|cursor|doubao|doubaowork] [--root 独立宿主目录]",
  "  打开本机只读诊断页面；上方图形报告始终诊断全部六宿主。",
  "  --host 仅选择下方展示的主题库（默认 codex）；--root 指定独立宿主目录。",
  "  如需仅诊断单个宿主并输出文本或 JSON，请运行：",
  "  beauticode-desktop doctor --host <宿主> [--json|--markdown]",
].join("\n");

const uiHelp = [
  "beauticode-desktop ui [--host codex|dsh|workbuddy|cursor|doubao|doubaowork] [--root 独立宿主目录] [--no-open]",
  "  打开本机 beautiCode 控制中心：实时诊断全部六宿主、自由切换主题库，并提供一键配置、修复与恢复。",
  "  如果本机已有控制中心在运行，将直接复用并在浏览器中打开，不重复启动后台进程。",
].join("\n");

export async function runThemes([command, ...args]) {
  if (!command || command === "--help" || command === "-h") return console.log(help);
  if (command === "doctor" && args.some(arg => arg === "--help" || arg === "-h")) return console.log(doctorHelp);
  if (command === "ui" && args.some(arg => arg === "--help" || arg === "-h")) return console.log(uiHelp);
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    ...Object.fromEntries(["host","root","file","from","to","name","favorite","tags","directory","mode","snapshot"]
      .map(key => [key, { type: "string" }])),
    id: { type: "string", multiple: true }, media: { type: "boolean" }, confirm: { type: "boolean" },
    "no-open": { type: "boolean" },
  } });
  const flags = {
    list: [], manage: [], doctor: [], ui: ["no-open"],
    edit: ["id","name","favorite","tags","confirm"], delete: ["id","confirm"], apply: ["id","confirm"],
    export: ["directory","id","media"], import: ["directory","id","mode","confirm"],
    copy: ["id","to","media","confirm"], recover: ["id","snapshot","confirm"],
    relink: ["id","file","from","to","confirm"],
  };
  if (!Object.hasOwn(flags, command)) throw new Error(help);
  const allowed = new Set(["host","root",...flags[command]]);
  for (const token of tokens) {
    if (token.kind !== "option" || !allowed.has(token.name)) throw new Error("命令选项无效或重复。");
    if (token.name !== "id") allowed.delete(token.name);
  }
  if (v.root && (!path.isAbsolute(v.root) || /^[\\/]{2}/.test(v.root))) throw new Error("请指定本地绝对目录。");
  if (Object.values(v).some(value =>
    (typeof value === "string" && !value.trim()) ||
    (Array.isArray(value) && value.some(item => !item.trim()))
  )) throw new Error("参数不能为空。");
  const host = v.host ?? "codex";
  const store = openLibrary(host, v.root);
  const ids = v.id;
  const print = result => console.log(JSON.stringify(result, null, 2));
  if (command === "manage" || command === "doctor" || command === "ui") {
    if (command === "ui" && !v.root) {
      const { openUrlInBrowser, readLiveControlCenter } = await import("./control-actions.mjs");
      const existing = await readLiveControlCenter();
      if (existing?.url) {
        const targetUrl = `${existing.url}#host=${encodeURIComponent(host)}`;
        if (!v["no-open"]) {
          try { openUrlInBrowser(targetUrl); } catch { /* fall back to printing URL */ }
        }
        return console.log("已复用本机运行中的控制中心：\n" + targetUrl);
      }
    }
    if (!store.stateFile && (command === "manage" || command === "ui") && await fs.lstat(path.join(store.paths.root, ".library-pending")).catch(() => false)) await store.init();
    const { serveManager } = await import("./theme-server.mjs");
    const { server, url } = await serveManager(store, host, { readOnly: command === "doctor", customRoot: !!v.root });
    if (command === "ui") {
      const { clearControlCenterState, openUrlInBrowser, writeControlCenterState } = await import("./control-actions.mjs");
      const targetUrl = `${url}#host=${encodeURIComponent(host)}`;
      if (!v.root) {
        await writeControlCenterState(url).catch(() => {});
        const cleanup = () => { void clearControlCenterState(url).finally(() => process.exit(0)); };
        process.once("SIGINT", cleanup);
        process.once("SIGTERM", cleanup);
        server.once("close", () => { void clearControlCenterState(url); });
      }
      if (!v["no-open"]) {
        try { openUrlInBrowser(targetUrl); } catch { /* fall back to printing URL */ }
      }
      return console.log("已在本机打开 beautiCode 控制中心，按 Ctrl+C 停止。请勿分享地址。\n" + targetUrl);
    }
    return console.log("在本机浏览器打开以下私有地址，按 Ctrl+C 停止。请勿分享地址。\n" + url);
  }
  if (command === "list") return print((await inspectLibrary(store, host)).view);
  if (command === "recover") {
    const { recoverDeleted } = await import("./theme-recovery.mjs");
    return print(await recoverDeleted(store, { ...v, ids }));
  }
  if (command === "relink") return print(await relink(store, host, { ...v, ids }));
  if (["delete", "edit", "apply"].includes(command)) {
    if (!v.confirm || !ids?.length) throw new Error("需要 --id 和 --confirm。");
    const patch = {};
    if (v.name) patch.name = v.name;
    if (v.tags) patch.tags = v.tags.split(",");
    if (v.favorite) {
      if (!["yes","no"].includes(v.favorite)) throw new Error("--favorite yes|no");
      patch.favorite = v.favorite === "yes";
    }
    const { view } = await inspectLibrary(store, host);
    return print(await changeLibrary(store, host, { ids, action: command, patch, revision: view.revision }));
  }
  if (!["export","import","copy"].includes(command)) throw new Error(help);
  if (store.stateFile) throw new Error("跨库归档仅适用于 Codex 和 DSH。其他宿主请保留原生配置及媒体。");
  const { exportThemes, importThemes } = await import("./theme-archive.mjs");
  const { exportConfig, importConfig } = await import("./theme-config.mjs");
  if (command === "copy") {
    if (!v.media || !v.to || v.to === host || !ids?.length || v.root) throw new Error(help);
    const target = openLibrary(v.to);
    if (target.stateFile) throw new Error("不兼容的目标客户端。");
    const directory = await fs.mkdtemp(path.join(tmpdir(), "bc-copy-"));
    try {
      await exportThemes(store, { directory, ids, media: true });
      return print(await importThemes(target, { directory, confirm: v.confirm, mode: "keep" }));
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
  if (!v.directory || isPathInsideRoot(store.paths.root, v.directory) ||
      isPathInsideRoot(v.directory, store.paths.root) || /^[\\/]{2}/.test(v.directory)) throw new Error("请使用主题库外的独立本地目录。");
  const directory = path.resolve(v.directory);
  if (command === "export") {
    return print(v.media ? await exportThemes(store, { directory, ids, media: true }) :
      await store.withExclusiveMutation(async () => exportConfig(await inspectLibrary(store, host), directory, ids)));
  }
  if (await fs.lstat(path.join(directory, "config.json")).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  })) {
    if (v.mode && v.mode !== "replace") throw new Error("仅配置恢复仅支持 --mode replace。");
    if (v.confirm && v.mode !== "replace") throw new Error("仅配置恢复需 --mode replace --confirm。");
    return print(await importConfig(store, directory, ids, v.confirm));
  }
  print(await importThemes(store, { directory, ids, mode: v.mode, confirm: v.confirm }));
}
