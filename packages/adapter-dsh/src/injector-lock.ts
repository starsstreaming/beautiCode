import path from "node:path";
import { acquireFileLock } from "@beauticode/core";

/** Shares injector.lock with the Codex adapter to prevent cross-host writes. */
export async function acquireDshInjectorLock(
  dataRoot: string,
): Promise<() => Promise<void>> {
  const file = path.join(dataRoot, "injector.lock");
  const lease = await acquireFileLock(file, {
    recoverExitedOwner: owner =>
      "host" in owner && owner.host === "dsh" && "port" in owner && owner.port === 0 &&
      owner.pid <= 0x7fffffff && Number.isFinite(Date.parse(owner.startedAt)) &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(owner.nonce),
    purpose: "beautiCode injector",
    metadata: { port: 0, host: "dsh" },
  });
  return () => lease.release();
}
