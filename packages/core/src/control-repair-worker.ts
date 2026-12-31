// Detached so replacing the guardian cannot interrupt the post-install diagnosis.
// fd 3 belongs to this request. A newer repair publishes a different file.
import fs from "node:fs";
import path from "node:path";
import { acquireFileLock } from "./file-lock.js";

const [, , actionsUrl, target, repairFile] = process.argv;
const hosts = ["codex", "dsh", "cursor", "workbuddy", "doubao", "doubaowork"];
const outcomes = ["ready", "partial-failed", "failed", "installed-pending-verify",
  "guardian-not-ready", "client-blocked", "all-skipped"];

async function run() {
  if (!actionsUrl || !target || (target !== "all" && !hosts.includes(target))) throw new Error();
  const { executeRepairAction } = await import(actionsUrl);
  const result = await executeRepairAction(target === "all"
    ? { action: "install-all" } : { action: "install-host", host: target });
  const rows: {host: string; code: string}[] = [];
  for (const row of result.diagnosis?.hosts ?? []) {
    if (!hosts.includes(row.host) || (target !== "all" && row.host !== target)) continue;
    if (typeof row.code === "string" && /^[A-Z_]{1,48}$/.test(row.code)) {
      rows.push({ host: row.host, code: row.code });
    }
  }
  return { state: outcomes.includes(result.status) ? result.status : "failed", hosts: rows.slice(0, hosts.length) };
}

async function executeReserved() {
  if (!repairFile) throw new Error("Missing repair receipt");
  const lease = await acquireFileLock(path.join(path.dirname(repairFile), "worker.lock"));
  try {
    const current = fs.lstatSync(repairFile, {bigint:true});
    const inherited = fs.fstatSync(3, {bigint:true});
    if (!current.isFile() || current.dev !== inherited.dev || current.ino !== inherited.ino ||
        Date.now() - Number(current.mtimeMs) > 600_000) throw new Error("Superseded repair");
    return await run();
  } finally {
    await lease.release();
  }
}

const receipt = await executeReserved().catch(() => ({ state: "failed", hosts: [] }));
fs.writeSync(3, JSON.stringify(receipt) + "\n");
fs.fsyncSync(3);
fs.closeSync(3);
