import path from "node:path";
import { acquireFileLock } from "@beauticode/core";

/** Shares injector.lock with the Codex adapter to prevent cross-host writes. */
export async function acquireDshInjectorLock(
  dataRoot: string,
): Promise<() => Promise<void>> {
  const file = path.join(dataRoot, "injector.lock");
  const lease = await acquireFileLock(file, {
    purpose: "beautiCode injector",
    metadata: { port: 0, host: "dsh" },
  });
  return () => lease.release();
}
