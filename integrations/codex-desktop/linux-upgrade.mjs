import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { configuredNodeExecutables, extractExecutedEntrypoint } from "./guardian-command.mjs";
import { handoffCodexGuardian } from "./guardian-handoff.mjs";

async function snapshot(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error("拒绝替换非普通文件：" + path.basename(file));
    return { text: await fs.readFile(file, "utf8"), mode: stat.mode & 0o777 };
  } catch (error) {
    if (error.code === "ENOENT") return { text: null };
    throw error;
  }
}

async function identity(file) {
  const stat = await fs.lstat(file, { bigint: true });
  if (!stat.isFile()) throw new Error("无法核实旧版守护入口");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");
}

function launch(launcher) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn("/bin/sh", [launcher], { detached: true, stdio: "ignore" });
    } catch {
      resolve(false);
      return;
    }
    child.once("error", () => resolve(false));
    child.once("spawn", () => { child.unref(); resolve(true); });
  });
}

export async function installLinuxRuntime({ runtime, portable, autostart, nodePath, ...options }) {
  const { host, hostRoot, version, entrypoint, launcher, pointerPath } = runtime;
  const xdg = portable.renderXdgDesktopEntry({
    name: "beautiCode Codex background guardian",
    comment: "Re-applies beautiCode backgrounds to Codex through loopback CDP",
    launcher,
  });
  const files = [
    { file: launcher, next: portable.renderRuntimeLauncherSh({ host, nodePath }) },
    { file: pointerPath, next: JSON.stringify({
      schema: portable.RUNTIME_SCHEMA, host: host.toLowerCase(), version, entrypoint,
    }, null, 2) + "\n" },
  ];
  let previousXdg, previousEntry, previousIdentity;
  let stoppedPrevious = false, attempted = false, writingXdg = false;
  const published = new Set();
  const beforeStop = async () => {
    await snapshot(autostart.file);
    previousXdg = autostart.assertAbsentOrOwned();
    for (const item of files) item.before = await snapshot(item.file);
    if (files[1].before.text === null) return;
    const old = JSON.parse(files[1].before.text);
    if (old.schema !== portable.RUNTIME_SCHEMA || old.host !== host.toLowerCase() ||
        old.entrypoint !== entrypoint || !/^v-[a-z0-9.-]+$/i.test(old.version)) {
      throw new Error("无法核实原运行版本，已取消升级");
    }
    const dir = path.join(hostRoot, "versions", old.version);
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error("旧版守护目录无效");
    const marker = JSON.parse((await snapshot(path.join(dir, ".beauticode-owned-runtime.json"))).text);
    if (marker?.schema !== old.schema || marker.host !== host || marker.version !== old.version) {
      throw new Error("无法核实旧版守护归属");
    }
    previousEntry = path.join(dir, entrypoint);
    previousIdentity = await identity(previousEntry);
  };
  const verifyPrevious = async () => {
    for (const item of files) {
      if ((await snapshot(item.file)).text !== item.before.text) throw new Error("原启动文件已改变");
    }
    if (autostart.assertAbsentOrOwned() !== previousXdg) throw new Error("原自启动项已改变");
    if (previousEntry && await identity(previousEntry) !== previousIdentity) throw new Error("旧版守护入口已改变");
  };
  const rollbackRuntime = async () => {
    const errors = [];
    for (const { file, before, next } of [...files].reverse()) {
      try {
        const current = await snapshot(file);
        if (current.text === before.text) continue;
        if (!published.has(file) || current.text !== next) throw new Error("保留外部修改：" + path.basename(file));
        if (before.text === null) await fs.unlink(file);
        else {
          await portable.writeTextAtomic(file, before.text);
          await fs.chmod(file, before.mode);
        }
      } catch (error) { errors.push(error); }
    }
    if (writingXdg && autostart.read() === xdg) autostart.restore(previousXdg);
    if (errors.length) throw new AggregateError(errors, errors.map(e => e.message).join(", "));
    await verifyPrevious();
    return stoppedPrevious && Boolean(files[0].before.text);
  };
  try {
    const result = await handoffCodexGuardian({
      ...options, beforeStop, verifyPrevious, rollbackRuntime,
      startGuardian: options.startGuardian ?? (() => launch(launcher)),
      onStopped: row => {
        const platform = options.platform ?? process.platform;
        const entry = extractExecutedEntrypoint(row.commandLine, row.executablePath, {
          argv: row.argv, platform,
          extraNodes: configuredNodeExecutables([hostRoot, ...(options.extraRoots ?? [])], options.env, platform),
        });
        if (previousEntry && entry?.kind === "node" && entry.script === previousEntry) stoppedPrevious = true;
      },
      activateRuntime: async () => {
        await verifyPrevious();
        attempted = true;
        await portable.activateStableRuntime(runtime, { nodePath, onPublished: file => published.add(file) });
        if (autostart.assertAbsentOrOwned() !== previousXdg) throw new Error("自启动项已改变");
        writingXdg = previousXdg !== xdg;
        autostart.write(xdg);
        if (autostart.read() !== xdg) throw new Error("自启动项写入未确认");
      },
    });
    if (!result.started) throw new Error("Codex 升级未完成：" + result.reason);
    return result;
  } catch (error) {
    if (!attempted) {
      const pointer = await snapshot(pointerPath).catch(() => null);
      if (pointer && (pointer.text === null || !pointer.text.includes(version))) {
        await portable.discardStableRuntime(runtime);
      }
    }
    throw error;
  }
}
