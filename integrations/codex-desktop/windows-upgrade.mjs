import fs from "node:fs/promises";
import path from "node:path";
import { handoffCodexGuardian } from "./guardian-handoff.mjs";

async function readText(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new Error("非普通文件：" + path.basename(file));
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function installWindowsRuntime({ runtime, starter, runKey, portable, ...handoff }) {
  const { launcher, pointerPath, version, host, entrypoint } = runtime;
  const files = [
    { file: launcher, next: portable.renderRuntimeLauncherPs1({ host }) },
    { file: pointerPath, next: JSON.stringify({
      schema: portable.RUNTIME_SCHEMA, host: host.toLowerCase(), version, entrypoint,
    }, null, 2) + "\n" },
    { file: starter, next: portable.renderCodexStarter({ launcher }) },
  ];
  const command = `powershell.exe -NoProfile -WindowStyle Hidden -File "${starter}"`;
  let previousRun;
  let previous;
  let attempted = false;
  const published = new Set();
  let writingRunKey = false;
  const verifyPrevious = async () => {
    for (const entry of files) {
      if (await readText(entry.file) !== entry.before) throw new Error("升级期间启动文件已改变");
    }
    if (await runKey.read() !== previousRun) throw new Error("升级期间登录项已改变");
  };
  const beforeStop = async () => {
    previousRun = await runKey.read();
    for (const entry of files) entry.before = await readText(entry.file);
    if (files[1].before !== null) {
      previous = JSON.parse(files[1].before);
      if (previous.schema !== portable.RUNTIME_SCHEMA || previous.host !== host.toLowerCase() ||
          previous.entrypoint !== entrypoint || !/^v-[a-z0-9.-]+$/i.test(previous.version)) {
        throw new Error("无法核实原运行版本，已取消升级");
      }
    }
  };
  const rollbackRuntime = async () => {
    const errors = [];
    for (const entry of [...files].reverse()) {
      try {
        const current = await readText(entry.file);
        if (current === entry.before) continue;
        if (!published.has(entry.file) || current !== entry.next) throw new Error("保留外部修改：" + path.basename(entry.file));
        if (entry.before === null) await fs.unlink(entry.file);
        else await portable.writeTextAtomic(entry.file, entry.before);
      } catch (error) { errors.push(error); }
    }
    const currentRun = await runKey.read();
    if (currentRun !== previousRun) {
      if (!writingRunKey || currentRun !== command) throw new Error("保留外部登录项");
      await runKey.restore(previousRun);
    }
    if (errors.length) throw new AggregateError(errors, errors.map(e => e.message).join(", "));
    await verifyPrevious();
    if (!previous || !files[0].before || !files[2].before) return false;
    const old = path.join(runtime.hostRoot, "versions", previous.version, entrypoint);
    return (await fs.lstat(old)).isFile();
  };
  try {
    const result = await handoffCodexGuardian({
      ...handoff, beforeStop, verifyPrevious, rollbackRuntime,
      async startGuardian() {
        try { return await handoff.startGuardian(); }
        catch (error) {
          // A matching CIM receipt proves refusal. An exit status alone could
          // also be a transport failure after the child was already created.
          const code = error?.status;
          if (Number.isInteger(code) && code > 0 && !error.signal &&
              String(error.stdout ?? "").trim() === "guardian-create:" + code) return false;
          throw error;
        }
      },
      activateRuntime: async () => {
        await verifyPrevious();
        attempted = true;
        await portable.activateStableRuntime(runtime, { onPublished: file => published.add(file) });
        if (await readText(starter) !== files[2].before) throw new Error("启动脚本已改变");
        await portable.writeTextAtomic(starter, files[2].next);
        published.add(starter);
        if (await runKey.read() !== previousRun) throw new Error("登录项已改变");
        writingRunKey = true;
        await runKey.restore(command);
        if (await runKey.read() !== command) throw new Error("登录项写入未确认");
        for (const entry of files) {
          if (await readText(entry.file) !== entry.next) throw new Error("启动文件写入未确认");
        }
      },
    });
    if (!result.started) throw new Error("Codex 升级未完成：" + result.reason);
    return result;
  } catch (error) {
    // Once activation was attempted the candidate may be live. Retain it
    // for the normal version collector, even on an ambiguous launch error.
    if (!attempted) {
      const pointer = await readText(pointerPath).catch(() => undefined);
      let safe = pointer === null;
      if (pointer) {
        try { safe = JSON.parse(pointer).version !== version; }
        catch { /* An unreadable pointer cannot authorize cleanup. */ }
      }
      if (safe) {
        await portable.discardStableRuntime(runtime);
      }
    }
    throw error;
  }
}
