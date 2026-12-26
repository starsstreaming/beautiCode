// Detached so replacing the guardian cannot interrupt the post-install diagnosis.
// fd 3 belongs to this request. A newer repair publishes a different file.
import fs from "node:fs";

const [, , actionsUrl, target] = process.argv;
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

const receipt = await run().catch(() => ({ state: "failed", hosts: [] }));
fs.writeSync(3, JSON.stringify(receipt) + "\n");
fs.fsyncSync(3);
fs.closeSync(3);
