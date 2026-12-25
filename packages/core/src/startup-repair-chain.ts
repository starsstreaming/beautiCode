/**
 * One repair budget for one observed client-launch chain. The host adapter
 * validates executable identity and process count before calling claim().
 * A child of our controlled relaunch is never repaired again, even if the
 * upstream launcher drops its CDP flags. Only verified CDP for the current
 * attempt or a sustained observed user close releases that budget; transient
 * empty snapshots, verification failures, and stale async callbacks cannot
 * start another repair round. A launch that produced no process expires after
 * a bounded settling window.
 */
export interface StartupRepairChainOptions {
  minCloseEmptySnapshots?: number;
  closeConfirmMs?: number;
}

export class StartupRepairChain {
  private readonly handled = new Map<string, number>();
  private readonly minCloseEmptySnapshots: number;
  private readonly closeConfirmMs: number;
  private nextToken = 0;
  private active: {
    token: number;
    original: string;
    startedAt: number;
    launched: boolean;
    failed: boolean;
    verificationFailed: boolean;
    replacementSeen: boolean;
    emptyCount: number;
    emptySince: number | null;
  } | null = null;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly freshWindowMs = 10_000,
    private readonly launchSettleMs = 30_000,
    options: StartupRepairChainOptions = {},
  ) {
    this.minCloseEmptySnapshots = Math.max(
      1,
      Math.trunc(options.minCloseEmptySnapshots ?? 2),
    );
    this.closeConfirmMs = Math.max(
      0,
      Math.trunc(options.closeConfirmMs ?? 2_000),
    );
  }

  currentToken(): number | null {
    return this.active?.token ?? null;
  }

  claim(processInfo: { pid: number; createdAtMs: number | null }): boolean {
    const now = this.now();
    const created = processInfo.createdAtMs;
    if (
      !Number.isInteger(processInfo.pid) || processInfo.pid < 1 ||
      created == null || !Number.isFinite(created) ||
      now < created || now - created >= this.freshWindowMs
    ) return false;
    if (this.active) {
      if (this.active.failed) {
        // Keep the same launch window locked after a failed repair so sibling
        // or handoff PIDs cannot spin, while allowing a later launch generation.
        if (now - this.active.startedAt < this.freshWindowMs) {
          return false;
        }
        this.active = null;
      } else if (this.active.replacementSeen || now - this.active.startedAt < this.launchSettleMs) {
        return false;
      } else {
        this.active = null;
      }
    }
    const key = `${processInfo.pid}:${created}`;
    if (this.handled.has(key)) return false;
    this.handled.set(key, now);
    for (const [older, claimedAt] of this.handled) {
      if (now - claimedAt > 300_000) this.handled.delete(older);
    }
    this.active = {
      token: ++this.nextToken,
      original: key,
      startedAt: now,
      launched: false,
      failed: false,
      verificationFailed: false,
      replacementSeen: false,
      emptyCount: 0,
      emptySince: null,
    };
    return true;
  }

  markLaunched(token?: number): boolean {
    if (!this.active) return false;
    if (token != null && this.active.token !== token) return false;
    this.active.launched = true;
    this.active.failed = false;
    return true;
  }

  markVerified(token?: number): boolean {
    if (!this.active) return false;
    if (token != null && this.active.token !== token) return false;
    this.active = null;
    return true;
  }

  markVerificationFailed(token?: number): boolean {
    if (!this.active) return false;
    if (token != null && this.active.token !== token) return false;
    // Verification timeout or failure must NOT release the budget for this
    // launch chain; the client may have dropped CDP flags and kept running.
    this.active.verificationFailed = true;
    return true;
  }

  markFailed(token?: number): boolean {
    if (!this.active) return false;
    if (token != null && this.active.token !== token) return false;
    this.active.failed = true;
    return true;
  }

  observeSnapshot(processes: readonly { pid: number; createdAtMs: number | null }[]): void {
    if (!this.active) return;
    if (!this.active.launched && !this.active.failed) return;
    const now = this.now();
    if (processes.length > 0) {
      this.active.emptyCount = 0;
      this.active.emptySince = null;
      if (
        this.active.launched &&
        processes.some((row) =>
          row.createdAtMs != null && `${row.pid}:${row.createdAtMs}` !== this.active?.original,
        )
      ) {
        this.active.replacementSeen = true;
      }
      return;
    }
    if (!this.active.replacementSeen && !this.active.failed) return;
    this.active.emptyCount += 1;
    if (this.active.emptySince == null) {
      this.active.emptySince = now;
    }
    if (
      this.active.emptyCount >= this.minCloseEmptySnapshots &&
      now - this.active.emptySince >= this.closeConfirmMs
    ) {
      this.active = null;
    }
  }
}
