import path from "node:path";
import { acquireFileLock } from "@beauticode/core";
import { CdpError } from "./cdp.js";

export interface InjectorLock {
  pid: number;
  port: number;
  startedAt: string;
  nonce: string;
}

function lockPath(dataRoot: string): string {
  return path.join(dataRoot, "injector.lock");
}

/** Single-owner, nonce-bound injector lease. */
export async function acquireInjectorLock(
  dataRoot: string,
  port: number,
): Promise<() => Promise<void>> {
  const file = lockPath(dataRoot);
  try {
    const lease = await acquireFileLock(file, {
      purpose: "beautiCode injector",
      metadata: { port },
    });
    return () => lease.release();
  } catch (error) {
    throw new CdpError(
      error instanceof Error ? error.message : String(error),
    );
  }
}
