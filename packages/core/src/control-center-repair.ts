import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ControlCenterHostId } from "./control-center-modal.js";
import { ALL_HOSTS, type ControlCenterHostAdapter, isHostId, stateFileForHost, type DesktopModules } from "./control-center-contract.js";
import { resolveDesktopCliBin, resolveDesktopPackageSrcDir } from "./control-center-desktop.js";

function awaitDetachedChildSpawn(
  child: { pid?: number | undefined; once?: (event: string, listener: (...args: unknown[]) => void) => unknown; on?: (event: string, listener: (...args: unknown[]) => void) => unknown; unref?: () => void },
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) child.unref?.();
      resolve(ok);
    };
    const bindOnce = typeof child.once === "function" ? child.once.bind(child) : child.on?.bind(child);
    if (!bindOnce) {
      finish(Number.isInteger(child.pid) && (child.pid ?? 0) > 0);
      return;
    }
    bindOnce("error", () => finish(false));
    bindOnce("spawn", () => finish(true));
    // Fallback for real/mock children that already assigned a pid without emitting spawn immediately.
    timer = setTimeout(() => {
      finish(Number.isInteger(child.pid) && (child.pid ?? 0) > 0);
    }, 300);
  });
}

export function createRepairHandler(adapter: ControlCenterHostAdapter,
  getDesktopModules: () => Promise<DesktopModules | null>,
  profileDependencies: (desktop: DesktopModules, targetHost?: ControlCenterHostId) => Record<string, unknown>) {
  const repairFile = path.join(adapter.dataRoot ?? path.dirname(stateFileForHost(adapter.host)),
    ".control-repair-" + adapter.host + ".jsonl");

  async function readRepairReceipt() {
    const stat = await fsp.lstat(repairFile).catch(() => null);
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return null;
    const [start, final] = (await fsp.readFile(repairFile, "utf8")).split("\n");
    const { at, target } = JSON.parse(start || "{}");
    if (!Number.isSafeInteger(at) || (target !== "all" && target !== adapter.host)) return null;
    const result = JSON.parse(final || "{}");
    const state = ["ready", "partial-failed", "failed", "installed-pending-verify", "guardian-not-ready",
      "client-blocked", "all-skipped"].includes(result.state) ? result.state
      : Date.now() - at > 600_000 ? "unverified" : "pending";
    const hosts = [];
    if (Array.isArray(result.hosts)) {
      for (const row of result.hosts.slice(0, ALL_HOSTS.length)) {
        if (isHostId(row?.host) && typeof row.code === "string" && /^[A-Z_]{1,48}$/.test(row.code)) {
          hosts.push({ host: row.host, code: row.code });
        }
      }
    }
    return { at, target, state, hosts };
  }


  return async (action: string, payload: Record<string, unknown>) => {
    if (action === "repair-status") {
      return { ok: true, receipt: adapter.host === "dsh" ? null : await readRepairReceipt() };
    }
    if (action === "repair") {
      const repairAct = String(payload.action || "");
      if (!["install-all", "install-host", "quick-launch", "backup", "backup-config"].includes(repairAct)) {
        return { ok: false, error: "不支持的修复动作。" };
      }
      const normalizedAct = repairAct === "backup" ? "backup-config" : repairAct;
      const targetHost = isHostId(payload.host) ? payload.host : undefined;
      // Repairing the currently running host (or install-all) restarts our own guardian process.
      // Spawn the CLI detached so the install finishes cleanly without hanging this RPC.
      const restartsSelf =
        normalizedAct === "install-all" ||
        (normalizedAct === "install-host" && targetHost === adapter.host && adapter.host !== "dsh");
      if (restartsSelf) {
        const srcDir = resolveDesktopPackageSrcDir(adapter.desktopSrcDir);
        const cliPath = resolveDesktopCliBin(srcDir);
        if (!cliPath) {
          const pkgName = process.platform === "linux" ? "beauticode-linux" : "beauticode-desktop";
          return { ok: false, error: `未检测到 ${pkgName} 命令行入口。` };
        }
        if ((await readRepairReceipt())?.state === "pending") {
          return { ok: false, reconnecting: true, error: "后台修复仍在执行，请先等待体检结果。" };
        }
        const target = normalizedAct === "install-all" ? "all" : adapter.host;
        const worker = fileURLToPath(new URL("./control-repair-worker.js", import.meta.url));
        const actions = pathToFileURL(path.join(srcDir!, "control-actions.mjs")).href;
        const spawnFn = adapter.spawnDetached ?? spawn;
        const temp = repairFile + "." + crypto.randomUUID();
        let receipt;
        let published = false;
        try {
          await fsp.mkdir(path.dirname(repairFile), { recursive: true });
          receipt = await fsp.open(temp, "ax", 0o600);
          await receipt.writeFile(JSON.stringify({ at: Date.now(), target }) + "\n");
          await receipt.sync();
          // Windows can briefly deny replacement while a just-finished child
          // releases its inherited handle. Never delete the previous receipt.
          for (let attempt = 0; ; attempt++) {
            try {
              await fsp.rename(temp, repairFile);
              break;
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY")) throw error;
              await new Promise(resolve => setTimeout(resolve, 40));
            }
          }
          published = true;
          const child = spawnFn(process.execPath, [worker, actions, target], {
            cwd: path.dirname(cliPath),
            env: { ...process.env, BEAUTICODE_PACKAGED_RUNTIME: "1" },
            detached: true,
            stdio: ["ignore", "ignore", "ignore", receipt.fd],
            windowsHide: true,
          });
          if (!await awaitDetachedChildSpawn(child)) throw new Error();
          return {
            ok: true, reconnecting: true,
            message: "已启动后台修复，重连后可在体检页查看执行结果。",
          };
        } catch {
          if (published) await receipt?.writeFile('{"state":"failed"}\n').catch(() => {});
          return { ok: false, error: "无法启动后台修复进程，请检查本机环境与权限后重试。" };
        } finally {
          await receipt?.close().catch(() => {});
          if (receipt && !published) await fsp.unlink(temp).catch(() => {});
        }
      }
      const desktop = await getDesktopModules();
      if (!desktop) {
        return { ok: false, error: "未检测到 beauticode-desktop 修复组件。" };
      }
      return await desktop.executeRepairAction({
        action: normalizedAct,
        ...(targetHost ? { host: targetHost } : {}),
      }, profileDependencies(desktop, targetHost));
    }
    return {ok:false, error:"未知修复操作。"};
  };
}
