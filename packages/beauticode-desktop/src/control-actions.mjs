import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beauticodeLocalRoot, resolveDesktopCliBin } from "./control-center-pointer.mjs";
import { stableQuickLauncher } from "./quick-shortcuts.mjs";
import { openLibrary, relink } from "./theme-library.mjs";
import { recoverDeleted } from "./theme-recovery.mjs";
import { HOSTS, resolveRoute, runDoctor } from "./index.mjs";
import { classifyHostInstallOutcome, classifyAllInstallOutcome } from "./install-outcome.mjs";

export { beauticodeLocalRoot, resolveDesktopCliBin };

const here = path.dirname(fileURLToPath(import.meta.url));
const QUICK_LAUNCH_HOSTS = new Set(["codex", "workbuddy", "cursor", "doubao", "doubaowork"]);
const PICKER_TIMEOUT_MS = 5 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 120_000;

function buildWindowsPickerScript(kind) {
  const filter = kind === "video"
    ? "Video (*.mp4;*.mov)|*.mp4;*.mov"
    : "Image Files (*.jpg;*.jpeg;*.png;*.webp;*.avif)|*.jpg;*.jpeg;*.png;*.webp;*.avif";
  return [
    "$ErrorActionPreference = 'Stop'",
    "$OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "[Console]::OutputEncoding = $OutputEncoding",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "[System.Windows.Forms.Application]::EnableVisualStyles()",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.ShowInTaskbar = $false",
    "$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen",
    "$owner.Size = [System.Drawing.Size]::new(1, 1)",
    "$owner.Opacity = 0.01",
    "$owner.TopMost = $true",
    "$dialog = New-Object System.Windows.Forms.OpenFileDialog",
    `$dialog.Filter = '${filter}'`,
    "$dialog.Multiselect = $false",
    "$dialog.CheckFileExists = $true",
    "$dialog.RestoreDirectory = $true",
    "$dialog.Title = '选择新的 beautiCode 壁纸文件'",
    "try { [void]$owner.Show(); [void]$owner.Hide(); [void]$owner.Show(); [void]$owner.Activate(); [void]$owner.BringToFront(); [System.Windows.Forms.Application]::DoEvents(); $result = $dialog.ShowDialog($owner); if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($dialog.FileName) } } finally { $dialog.Dispose(); $owner.Close(); $owner.Dispose() }",
  ].join("; ");
}

export async function pickLocalMediaFile(kind, { platform = process.platform, spawnFn = spawn } = {}) {
  const mediaKind = kind === "video" ? "video" : "image";
  if (platform === "linux") {
    const patterns = mediaKind === "video" ? "*.mp4 *.mov" : "*.jpg *.jpeg *.png *.webp *.avif";
    const title = "选择新的 beautiCode 壁纸文件";
    for (const [cmd, args] of [
      ["zenity", ["--file-selection", `--title=${title}`, `--file-filter=${mediaKind === "video" ? "Video" : "Image"} | ${patterns}`]],
      ["kdialog", ["--title", title, "--getopenfilename", ".", patterns]],
    ]) {
      const result = await new Promise((resolve) => {
        const child = spawnFn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), PICKER_TIMEOUT_MS);
        child.stdout?.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
        child.once("error", error => { clearTimeout(timer); resolve({ missing: error?.code === "ENOENT", code: null, stdout }); });
        child.once("close", code => { clearTimeout(timer); resolve({ missing: false, code, stdout }); });
      });
      if (result.missing) continue;
      const picked = result.stdout.trim();
      if (result.code === 0 && picked) return { cancelled: false, path: path.resolve(picked) };
      if (result.code === 1 && !picked) return { cancelled: true };
      throw new Error("文件选择器退出异常，请重试。");
    }
    throw new Error("未找到系统文件选择器，请手动填写路径或安装 zenity。");
  }
  if (platform !== "win32") throw new Error("当前系统暂不支持内置文件选择器。");
  const encoded = Buffer.from(buildWindowsPickerScript(mediaKind), "utf16le").toString("base64");
  return await new Promise((resolve, reject) => {
    const child = spawnFn("powershell.exe", [
      "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-EncodedCommand", encoded,
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let settled = false;
    const finish = (ok, value, kill = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (kill && !child.killed) child.kill("SIGKILL");
      if (ok) resolve(value);
      else reject(value);
    };
    const timer = setTimeout(() => finish(false, new Error("文件选择已超时。"), true), PICKER_TIMEOUT_MS);
    child.stdout?.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.once("error", () => finish(false, new Error("无法启动系统文件选择器。")));
    child.once("close", code => {
      if (code !== 0) return finish(false, new Error("无法打开系统文件选择器。"));
      const selected = stdout.trim();
      if (!selected) return finish(true, { cancelled: true });
      finish(true, { cancelled: false, path: path.resolve(selected) });
    });
  });
}

function runNodeChild(script, args, { cwd, env, timeoutMs = INSTALL_TIMEOUT_MS, spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const aggregate = args[0] === "all" && args[1] === "install";
    const deadline = Date.now() + timeoutMs;
    const childEnv = { ...process.env, ...(env || {}), BEAUTICODE_PACKAGED_RUNTIME: "1" };
    if (aggregate) childEnv.BEAUTICODE_REPAIR_DEADLINE_MS = String(deadline);
    const child = spawnFn(process.execPath, [script, ...args], {
      cwd,
      env: childEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (ok, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve(value);
      else reject(value);
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // An aggregate CLI owns the synchronous setup child. Let it enforce
      // the shared deadline and reap that writer before releasing worker.lock.
      if (!aggregate) {
        try { child.kill("SIGKILL"); } catch { /* keep the lease until close */ }
      }
    }, Math.max(0, deadline - Date.now()));
    child.stdout?.setEncoding("utf8").on("data", chunk => { if (stdout.length < 32768) stdout += chunk; });
    child.stderr?.setEncoding("utf8").on("data", chunk => { if (stderr.length < 32768) stderr += chunk; });
    child.once("error", () => {
      if (!timedOut) done(false, new Error("无法启动修复进程，请检查本机环境。"));
    });
    child.once("close", code => {
      if (timedOut || Date.now() >= deadline) {
        done(false, new Error("安装或修复操作超时，请检查客户端状态后重试。"));
      } else done(true, { code, stdout, stderr });
    });
  });
}

function awaitDetachedSpawn(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) child.unref?.();
      resolve(ok);
    };
    const bindOnce = typeof child?.once === "function" ? child.once.bind(child) : child?.on?.bind(child);
    if (!bindOnce) {
      finish(Number.isInteger(child?.pid) && child.pid > 0);
      return;
    }
    bindOnce("error", () => finish(false));
    bindOnce("spawn", () => finish(true));
    const timer = setTimeout(() => {
      finish(Number.isInteger(child?.pid) && child.pid > 0);
    }, 300);
  });
}

export async function launchHostInBackgroundMode(host, options = {}) {
  if (!QUICK_LAUNCH_HOSTS.has(host)) throw new Error("该宿主不支持快捷背景版启动。");
  const platform = options.platform || process.platform;
  const launcher = options.launcher || stableQuickLauncher(host, options);
  if (!fs.existsSync(launcher)) {
    throw new Error("未找到背景版启动脚本，请先点击一键安装配置。");
  }
  const spawnFn = options.spawnFn || spawn;
  if (platform === "win32") {
    const ps = path.join(process.env.WINDIR || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawnFn(ps, [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", launcher, "--quick-launch",
    ], { cwd: path.dirname(launcher), detached: true, stdio: "ignore", windowsHide: true });
    if (!(await awaitDetachedSpawn(child))) {
      throw new Error("无法启动快捷背景版进程，请检查脚本与本机环境后重试。");
    }
    return {
      ok: true,
      host,
      status: "triggered",
      guardianReady: false,
      message: "已触发背景版启动，请等待客户端主窗口加载完成后重新体检。",
    };
  }
  if (platform === "linux") {
    const child = spawnFn("/bin/sh", [launcher, "--quick-launch"], {
      cwd: path.dirname(launcher), detached: true, stdio: "ignore",
    });
    if (!(await awaitDetachedSpawn(child))) {
      throw new Error("无法启动快捷背景版进程，请检查脚本与本机环境后重试。");
    }
    return {
      ok: true,
      host,
      status: "triggered",
      guardianReady: false,
      message: "已触发背景版启动，请等待客户端主窗口加载完成后重新体检。",
    };
  }
  throw new Error("当前系统暂不支持快捷启动。");
}

async function copyIfRegularFile(src, dest) {
  const info = await fsp.lstat(src).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024) return false;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.copyFile(src, dest);
  return true;
}

export async function createEmergencyBackup(host, options = {}) {
  if (!HOSTS.includes(host)) throw new Error("未知客户端。");
  const root = beauticodeLocalRoot(options);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const destDir = path.join(root, "backups", `emergency-${host}-${stamp}`);
  let copied = 0;
  const store = options.store || openLibrary(host);
  if (store.stateFile) {
    if (await copyIfRegularFile(store.stateFile, path.join(destDir, "state.json"))) copied += 1;
  } else if (store.paths?.root) {
    if (await copyIfRegularFile(path.join(store.paths.activeDir, "background.json"), path.join(destDir, "active", "background.json"))) copied += 1;
    const saved = await fsp.readdir(store.paths.savedDir).catch(() => []);
    for (const id of saved.slice(0, 200)) {
      const srcDir = path.join(store.paths.savedDir, id);
      const info = await fsp.lstat(srcDir).catch(() => null);
      if (!info?.isDirectory() || info.isSymbolicLink()) continue;
      if (await copyIfRegularFile(path.join(srcDir, "theme.json"), path.join(destDir, "saved", id, "theme.json"))) copied += 1;
      if (await copyIfRegularFile(path.join(srcDir, "background.json"), path.join(destDir, "saved", id, "background.json"))) copied += 1;
    }
  }
  if (copied === 0) throw new Error("未找到可备份的本地配置文件。");
  return { ok: true, host, backupFiles: copied, message: `已创建离线配置文件备份（共 ${copied} 个文件），原配置未被修改。` };
}
// Exit 2 also covers CLI errors. Only accept a complete no-op receipt.
function skippedInstall(result) {
  if (result.code !== 2) return false;
  try {
    const report = JSON.parse(result.stdout);
    return report.command === "install" && report.ok === false &&
      Array.isArray(report.results) && report.results.length === HOSTS.length &&
      HOSTS.every(host => report.results.some(row => row?.host === host && row.outcome === "skipped"));
  } catch {
    return false;
  }
}

export async function executeRepairAction(request, deps = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new Error("无效的修复请求。");
  }
  const action = String(request.action || "");
  const diagnose = deps.diagnose || (() => runDoctor());
  const openStore = deps.openStore || ((targetHost) => openLibrary(targetHost));

  if (action === "install-all") {
    const runAll = deps.runAllInstallAsync || (() => {
      const cliPath = resolveDesktopCliBin(here, deps.platform || process.platform);
      if (!cliPath) throw new Error("未检测到 beautiCode 命令行入口。");
      return runNodeChild(cliPath, ["all", "install"], {
        cwd: path.dirname(cliPath),
        timeoutMs: deps.installTimeoutMs,
        env: deps.env,
        spawnFn: deps.spawnFn,
      });
    });
    const result = await runAll();
    const diagnosis = await diagnose();
    const outcome = classifyAllInstallOutcome(diagnosis);
    if (result.code !== 0 && !(outcome.status === "all-skipped" && skippedInstall(result))) {
      const msg = "部分客户端配置或守护拉起未完全成功，请查看下方各宿主诊断结果。";
      return {
        ok: false,
        action,
        status: "failed",
        guardianReady: false,
        error: msg,
        message: msg,
        diagnosis,
      };
    }
    return { ...outcome, action, diagnosis };
  }

  const host = String(request.host || "");
  if (!HOSTS.includes(host)) throw new Error("未知客户端。");

  if (action === "install-host") {
    const runtimeRoot = deps.runtimeRoot || path.resolve(here, "..", "runtime");
    const route = resolveRoute(host, "install", { runtimeRoot });
    const result = await (deps.runHostInstallAsync || (() => runNodeChild(route.script, route.args, {
      cwd: runtimeRoot,
      timeoutMs: deps.installTimeoutMs,
      env: deps.env,
      spawnFn: deps.spawnFn,
    })))();
    const diagnosis = await diagnose();
    if (result.code !== 0) {
      const msg = "安装或修复未能完成，请确认客户端未被占用且权限正常后重试。";
      return {
        ok: false,
        action,
        host,
        status: "failed",
        guardianReady: false,
        error: msg,
        message: msg,
        diagnosis,
      };
    }
    const outcome = classifyHostInstallOutcome(host, diagnosis);
    return { ...outcome, action, host, diagnosis };
  }

  if (action === "quick-launch") {
    const launched = await (deps.launchHost || launchHostInBackgroundMode)(host, deps);
    const diagnosis = await diagnose();
    return { ...launched, action, diagnosis };
  }

  if (action === "pick-relink") {
    const id = typeof request.id === "string" ? request.id.trim() : "";
    if (!id) throw new Error("缺少需要修复的主题标识。");
    const kind = request.kind === "video" ? "video" : "image";
    const picked = await (deps.pickMedia || pickLocalMediaFile)(kind, deps);
    if (picked.cancelled) {
      return { ok: true, action, host, cancelled: true, message: "已取消选择壁纸文件。" };
    }
    const store = openStore(host);
    const before = await store.readActiveManifest?.();
    const result = await (deps.relinkTheme || relink)(store, host, { ids: [id], file: picked.path, confirm: true });
    // Diagnosis is advisory. The library change is already committed and
    // a slow probe must not switch the user back to an older wallpaper.
    let diagnosis;
    try { diagnosis = await diagnose(); } catch { /* still finish the relink */ }
    let reapplyRequired = result?.changes?.some(item => item.id === id && item.reapplyRequired) === true;
    if (reapplyRequired && before) {
      const current = await store.readActiveManifest();
      reapplyRequired = current.generation === before.generation && current.updatedAt === before.updatedAt;
    }
    return { ok: true, action, host, relinked: true, reapplyRequired, diagnosis,
      message: reapplyRequired ? "已更新主题文件，请在对应客户端重新应用。" : "已重新关联壁纸文件。" };
  }

  if (action === "recover") {
    const snapshot = typeof request.snapshot === "string" ? request.snapshot.trim() : "";
    const ids = Array.isArray(request.ids) ? request.ids.filter(v => typeof v === "string" && v.trim()) : undefined;
    if (!snapshot) throw new Error("缺少恢复快照名称。");
    const store = openStore(host);
    const recovered = await (deps.recoverTheme || recoverDeleted)(store, { snapshot, ids, confirm: true });
    const diagnosis = await diagnose();
    const items = Array.isArray(recovered?.items) ? recovered.items : [];
    const restoredItems = items.filter(item => item?.action === "restore");
    const keptItems = items.filter(item => item?.action === "keep");
    const failedItems = items.filter(item => item?.action === "error" || item?.action === "failed");
    const recoveredCount = restoredItems.length;
    const keptCount = keptItems.length;
    const failedCount = failedItems.length;
    if (failedCount > 0) {
      return {
        ok: false,
        partial: recoveredCount > 0,
        action,
        host,
        recoveredCount,
        keptCount,
        failedCount,
        items,
        error: `部分主题恢复失败：已恢复 ${recoveredCount} 项，跳过保留 ${keptCount} 项，失败 ${failedCount} 项。`,
        message: `部分主题恢复失败：已恢复 ${recoveredCount} 项，跳过保留 ${keptCount} 项，失败 ${failedCount} 项。`,
        diagnosis,
      };
    }
    const noChange = recoveredCount === 0;
    const message = recoveredCount > 0
      ? (keptCount > 0
          ? `已从备份快照恢复 ${recoveredCount} 个已删除主题，另有 ${keptCount} 个现有主题保持未覆盖。`
          : `已从备份快照恢复 ${recoveredCount} 个已删除主题。`)
      : (keptCount > 0
          ? `快照中的 ${keptCount} 个主题当前均已存在，未覆盖现有主题（无变化）。`
          : "该快照中没有可恢复的已删除主题（无变化）。");
    return {
      ok: true,
      action,
      host,
      recoveredCount,
      keptCount,
      failedCount: 0,
      noChange,
      items,
      message,
      diagnosis,
    };
  }

  if (action === "backup-config" || action === "backup") {
    const result = await (deps.backupConfig || createEmergencyBackup)(host, { ...deps, store: openStore(host) });
    return { ...result, action: "backup-config" };
  }

  throw new Error("不支持的修复操作。");
}
