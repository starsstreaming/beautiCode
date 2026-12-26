import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { localBeautiCodeRoot, type DesktopModules } from "./control-center-contract.js";

export function resolveDesktopCliBin(
  srcDir: string | null,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!srcDir) return null;
  const pkgRoot = path.resolve(srcDir, "..");
  const candidates = platform === "linux"
    ? [
        path.join(pkgRoot, "bin", "beauticode-linux.mjs"),
        path.resolve(pkgRoot, "..", "beauticode-linux", "bin", "beauticode-linux.mjs"),
        path.join(pkgRoot, "bin", "beauticode-desktop.mjs"),
      ]
    : [
        path.join(pkgRoot, "bin", "beauticode-desktop.mjs"),
        path.join(pkgRoot, "bin", "beauticode-linux.mjs"),
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveDesktopPackageSrcDir(explicit?: string): string | null {
  const candidates: string[] = [];
  if (explicit && path.isAbsolute(explicit) && !/^[\\/]{2}/.test(explicit)) candidates.push(explicit);

  // Prefer the current package / workspace tree ahead of any persisted pointer
  // so staged packages and fresh versions never accidentally load an older build.
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    candidates.push(path.join(dir, "src"));
    candidates.push(path.join(dir, "packages", "beauticode-desktop", "src"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const envRoot = process.env.BEAUTICODE_DESKTOP_PACKAGE_ROOT;
  if (envRoot && path.isAbsolute(envRoot) && !/^[\\/]{2}/.test(envRoot)) {
    candidates.push(path.join(envRoot, "src"));
    candidates.push(envRoot);
  }

  try {
    const rootDir = localBeautiCodeRoot();
    const ccDir = path.join(rootDir, "control-center");
    const pointerPath = path.join(ccDir, "package.json");
    const rootStat = fs.lstatSync(rootDir);
    const dirStat = fs.lstatSync(ccDir);
    const st = fs.lstatSync(pointerPath);
    if (
      rootStat.isDirectory() &&
      !rootStat.isSymbolicLink() &&
      dirStat.isDirectory() &&
      !dirStat.isSymbolicLink() &&
      st.isFile() &&
      !st.isSymbolicLink() &&
      st.size > 0 &&
      st.size <= 65_536
    ) {
      const parsed = JSON.parse(fs.readFileSync(pointerPath, "utf8")) as { schema?: unknown; srcDir?: unknown };
      if (
        parsed.schema === "beauticode.control-center-package/v1" &&
        typeof parsed.srcDir === "string" &&
        path.isAbsolute(parsed.srcDir) &&
        !/^[\\/]{2}/.test(parsed.srcDir)
      ) {
        candidates.push(parsed.srcDir);
      }
    }
  } catch { /* ignore */ }

  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, "index.mjs")) &&
      fs.existsSync(path.join(candidate, "control-actions.mjs"))
    ) {
      return candidate;
    }
  }
  return null;
}

export async function loadDesktopModules(explicitSrcDir?: string): Promise<DesktopModules | null> {
  const srcDir = resolveDesktopPackageSrcDir(explicitSrcDir);
  if (!srcDir) return null;
  const [indexMod, actionsMod, libMod, recoveryMod] = await Promise.all([
    import(pathToFileURL(path.join(srcDir, "index.mjs")).href),
    import(pathToFileURL(path.join(srcDir, "control-actions.mjs")).href),
    import(pathToFileURL(path.join(srcDir, "theme-library.mjs")).href),
    import(pathToFileURL(path.join(srcDir, "theme-recovery.mjs")).href),
  ]);
  return {
    runDoctor: indexMod.runDoctor,
    formatDoctor: indexMod.formatDoctor,
    executeRepairAction: actionsMod.executeRepairAction,
    openLibrary: libMod.openLibrary,
    relink: libMod.relink,
    recoverDeleted: recoveryMod.recoverDeleted,
    listRecoverySnapshots: typeof recoveryMod.listRecoverySnapshots === "function"
      ? recoveryMod.listRecoverySnapshots
      : undefined,
  };
}

export function runDoctorCliAsync(cliPath: string, timeoutMs = 45_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, "doctor", "--json"], {
      cwd: path.dirname(cliPath),
      env: { ...process.env, BEAUTICODE_PACKAGED_RUNTIME: "1" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (ok: boolean, value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve(value as Record<string, unknown>);
      else reject(value);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      done(false, new Error("诊断子进程执行超时，请点击「重新体检」重试。"));
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 512 * 1024) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 32 * 1024) stderr += chunk;
    });
    child.once("error", () => done(false, new Error("无法启动诊断进程，请检查本机 Node 环境。")));
    child.once("close", () => {
      // doctor exits with code 1 when any host is NOT_RUNNING / UNVERIFIED; JSON stdout is still authoritative.
      const trimmed = stdout.trim();
      if (!trimmed) {
        done(false, new Error("诊断进程未返回有效报告。"));
        return;
      }
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.hosts)) {
          done(false, new Error("诊断报告格式异常。"));
          return;
        }
        done(true, parsed);
      } catch {
        done(false, new Error("诊断报告解析失败。"));
      }
    });
  });
}

export function formatDoctorMarkdownFallback(report: Record<string, unknown>): string {
  const hosts = Array.isArray(report.hosts) ? (report.hosts as Array<Record<string, unknown>>) : [];
  const lines = [
    `# beautiCode Doctor ${String(report.version || "")} · ${String(report.platform || "")} · Node ${String(report.node || "")}`,
  ];
  for (const row of hosts) {
    const ev = row.evidence && typeof row.evidence === "object"
      ? Object.entries(row.evidence as Record<string, unknown>)
          .filter(([, v]) => v !== null && v !== "unknown")
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(" ")
      : "";
    lines.push(
      "",
      `## ${String(row.host || "")} [${String(row.code || "")}]`,
      String(row.reason || ""),
      `建议 ${String(row.advice || "")}`,
      `证据 ${ev}`,
    );
  }
  return lines.join("  \n");
}
