import { prepareSave } from "./session-save.js";
import { needsBackgroundRestore } from "./watch-probe.js";
import { SessionDisplay } from "./session-display.js";
import { restoreBackground } from "./session-restore.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApplyTransaction,
  BackgroundStore,
  MediaServerController,
  createSerialTaskQueue,
  defaultDataRoot,
  hostDataRoot,
  migrateLegacyDataRoot,
  resolveSessionBundledThemes,
  type ApplyInput,
  type ApplyResult,
  type BackgroundTone,
  type HostSession,
  type HostSessionStatus,
  type SavedThemeInfo,
} from "@beauticode/core";
import { DshHostApplier, dshTrustedOrigins, normalizeDshBaseUrl } from "./bridge.js";
import { DSH_HOST_DESCRIPTOR } from "./host-descriptor.js";
import { acquireDshInjectorLock } from "./injector-lock.js";
import { ensureBridgeToken } from "./token.js";
import { trayHandoffRequested } from "./tray-handoff.js";

export interface DshSessionOptions {
  baseUrl?: string;
  dataRoot?: string;
  verifyDeadlineMs?: number;
  pollMs?: number;
  onError?: (err: Error) => void;
  onStatus?: (msg: string) => void;
  /**
   * When true (plugin in-process session), stop if the tray claims the data
   * root. The tray session-host must leave this false — it writes the claim.
   */
  honorTrayHandoff?: boolean;
  /** Pin the shipped 画窗 theme in 已保存主题. Default true. */
  bundledGallery?: boolean;
  bundledGalleryImagePath?: string;
}

export type ApplyAndSaveThemeResult =
  | (Extract<ApplyResult, { ok: true }> & { theme: SavedThemeInfo })
  | Extract<ApplyResult, { ok: false }>;

type ApplyExecutionResult =
  | (Extract<ApplyResult, { ok: true }> & { theme?: SavedThemeInfo })
  | Extract<ApplyResult, { ok: false }>;

export class DshSession implements HostSession {
  readonly descriptor = DSH_HOST_DESCRIPTOR;
  readonly cdpPort = null;
  readonly dataRoot: string;
  readonly verifyDeadlineMs: number;
  readonly pollMs: number;
  readonly honorTrayHandoff: boolean;
  readonly baseUrl: URL;

  private store: BackgroundStore;
  private media: MediaServerController;
  private host: DshHostApplier | null = null;
  private releaseLock: (() => Promise<void>) | null = null;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private handoffTimer: ReturnType<typeof setInterval> | null = null;
  private watchTask: Promise<void> | null = null;
  private stopTask: Promise<void> | null = null;
  private activeOperations = new Set<Promise<unknown>>();
  private closed = false;
  private userBusy = false;
  private onError: ((err: Error) => void) | null;
  private onStatus: ((msg: string) => void) | null;
  private lastWatchError = "";
  private readonly display: SessionDisplay;
  private activeTheme: (Pick<SavedThemeInfo, "id" | "type"> & { generation: number }) | null = null;
  private readonly enqueueSwitch = createSerialTaskQueue();
  private lastProgressWriteAt = 0;
  private lastProgressWriteSec = -1;
  private progressWriteInFlight = false;
  private readonly legacyDataRoot: string | null;

  constructor(opts: DshSessionOptions = {}) {
    this.legacyDataRoot = opts.dataRoot == null ? defaultDataRoot() : null;
    this.dataRoot = opts.dataRoot ?? hostDataRoot("dsh");
    this.verifyDeadlineMs = opts.verifyDeadlineMs ?? 30_000;
    this.pollMs = opts.pollMs ?? 2_000;
    this.honorTrayHandoff = opts.honorTrayHandoff !== false;
    this.baseUrl = normalizeDshBaseUrl(opts.baseUrl ?? "http://127.0.0.1:3080");
    this.store = new BackgroundStore({
      root: this.dataRoot,
      bundledThemes: resolveSessionBundledThemes({
        enabled: opts.bundledGallery,
        imagePath: opts.bundledGalleryImagePath,
        searchRoots: [
          path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."),
          process.cwd(),
        ],
      }),
    });
    this.display = new SessionDisplay(this.store, () => this.releaseLock && !this.closed ? this.host : null);
    this.media = new MediaServerController({
      enabled: true,
      trustedOrigins: dshTrustedOrigins(this.baseUrl),
    });
    this.onError = opts.onError ?? null;
    this.onStatus = opts.onStatus ?? null;
  }

  get isBusy(): boolean {
    return this.userBusy;
  }

  get isOpen(): boolean {
    return !this.closed && this.releaseLock != null;
  }

  get isHostReady(): boolean {
    return (this.host?.activeSessionCount ?? 0) > 0;
  }

  start(): Promise<{ port: number | null }> {
    return this.trackOperation(this.startSession());
  }

  private async startSession(): Promise<{ port: number | null }> {
    if (this.closed) throw new Error("Session already stopped");
    if (this.releaseLock) throw new Error("Session already started");
    if (this.legacyDataRoot) await migrateLegacyDataRoot(this.legacyDataRoot, this.dataRoot);
    await this.store.init();
    if (this.closed) throw new Error("Session already stopped");
    this.releaseLock = await acquireDshInjectorLock(this.dataRoot);
    try {
      if (this.closed) throw new Error("Session already stopped");
      const token = await ensureBridgeToken(this.dataRoot);
      if (this.closed) throw new Error("Session already stopped");
      this.host = new DshHostApplier({
        baseUrl: this.baseUrl.href,
        token,
        pollMs: Math.min(250, Math.max(50, Math.floor(this.pollMs / 4))),
      });
    } catch (error) {
      await this.releaseLock().catch(() => {});
      this.releaseLock = null;
      throw error;
    }
    this.startWatchLoop();
    if (this.honorTrayHandoff) {
      this.startHandoffLoop();
      void this.yieldToTrayIfRequested();
    }
    void this.watchOnce();
    return { port: this.bridgePort() };
  }

  async apply(input: ApplyInput): Promise<ApplyResult> {
    return this.trackOperation(this.enqueueSwitch(() => this.applyInternal(input)));
  }

  async applyAndSaveTheme(
    input: ApplyInput,
    name: string,
  ): Promise<ApplyAndSaveThemeResult> {
    const result = await this.trackOperation(this.enqueueSwitch(() => this.applyInternal(input, name)));
    if (!result.ok) return result;
    if (!result.theme) {
      return {
        ok: false,
        error: "Theme apply completed without a saved theme.",
        rolledBack: false,
      };
    }
    return { ...result, theme: result.theme };
  }

  // Rollback creates a new generation. Only inherit it if the snapshot was
  // ours and the theme is still bound (not replaced, relinked, or deleted),
  // checked under the same re-entrant lease as the transaction.
  private async runTransaction(
    run: (snapshotThemeId?: string | null) => Promise<ApplyResult>,
  ): Promise<ApplyResult> {
    const theme = this.activeTheme;
    if (!theme) return run();
    try {
      return await this.store.withExclusiveMutation(async () => {
        const before = await this.store.readActiveManifest();
        const stillBound =
          before.generation === theme.generation &&
          (await this.store.isSavedThemeBoundToActive(theme.id, before));
        // A different window may now own a newer save of the same generation.
        const result = await run(stillBound ? theme.id : undefined);
        if (!result.ok && result.rolledBack && this.activeTheme === theme) {
          const restored = await this.store.readActiveManifest();
          const restoredBound =
            stillBound &&
            (await this.store.isSavedThemeBoundToActive(theme.id, restored));
          this.bindTheme(restoredBound ? { ...theme, generation: restored.generation } : null);
        }
        return result;
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), rolledBack: false };
    }
  }

  private async applyInternal(
    input: ApplyInput,
    themeName?: string,
    restoredId?: string,
  ): Promise<ApplyExecutionResult> {
    if (!this.releaseLock || this.closed || !this.host) {
      throw new Error("Session is not started");
    }
    if (this.userBusy) {
      return {
        ok: false,
        error: "Another background apply is already in progress.",
        rolledBack: false,
      };
    }
    this.userBusy = true;
    try {
      // Drain the active manifest read before the Windows directory rename.
      // userBusy prevents later ticks from opening the directory again.
      const inFlightWatch = this.watchTask;
      if (inFlightWatch) await inFlightWatch;
      const tx = new ApplyTransaction({
        store: this.store,
        media: this.media,
        host: this.host,
        includeImageDataUrl: false,
        verifyDeadlineMs: this.verifyDeadlineMs,
        offline: false,
        reportBackgroundSwitch: true,
      });
      const { saved, run } = prepareSave(tx, input, this.store, this.host, themeName);
      const result = await this.runTransaction(run);
      if (result.ok) {
        const id = saved.theme?.id ?? restoredId;
        this.bindTheme(id && input.type !== "clear" ? { id, type: input.type, generation: result.generation } : null);
        if (input.type === "clear") {
          this.display.fishMode = false;
        } else if (this.display.fishMode) {
          await this.host.setFishMode(true).catch(() => null);
        }
        if (!this.display.videoMuted || input.type === "video") {
          await this.host.setMuted(this.display.videoMuted).catch(() => null);
        }
        if (input.type === "image" && input.effects?.preset === "infernal") {
          this.display.backgroundTone = "dark";
        } else if (input.type === "image" && input.effects?.preset === "internal") {
          this.display.backgroundTone = "light";
        }
        await this.host.setBackgroundTone(this.display.backgroundTone).catch(() => null);
        if (result.backgroundChanged) {
          await this.host.signalStarInvitation(result.generation).catch((error: Error) => {
            this.onError?.(error);
          });
        }
      }
      return result.ok && saved.theme ? { ...result, theme: saved.theme } : result;
    } finally {
      this.userBusy = false;
    }
  }

  async reapply(): Promise<ApplyResult> {
    return this.trackOperation(this.reapplyInternal());
  }

  private async reapplyInternal(): Promise<ApplyResult> {
    if (!this.releaseLock || this.closed || !this.host) {
      throw new Error("Session is not started");
    }
    if (this.userBusy) {
      return {
        ok: false,
        error: "Another background apply is already in progress.",
        rolledBack: false,
      };
    }
    this.userBusy = true;
    try {
      return await restoreBackground({
        store: this.store, host: this.host, media: this.media, display: this.display,
        activeTheme: this.activeTheme, verifyDeadlineMs: this.verifyDeadlineMs,
        unbind: () => this.bindTheme(null),
      });
    } finally {
      this.userBusy = false;
    }
  }

  async status(): Promise<HostSessionStatus> {
    const manifest = await this.store.readActiveManifest();
    if (this.host) await this.host.status().catch(() => null);
    return {
      host: this.descriptor,
      port: this.bridgePort(),
      sessions: this.host?.activeSessionCount ?? 0,
      manifest,
      mediaServer: this.media.activeImage?.url ?? this.media.activeVideo?.url ?? null,
      fish: this.display.fishMode,
      muted: this.display.videoMuted,
      tone: this.display.backgroundTone,
      themeId: this.activeTheme?.id ?? null,
    };
  }

  private bindTheme(theme: DshSession["activeTheme"]): void {
    this.activeTheme = theme;
    this.lastProgressWriteAt = 0;
    this.lastProgressWriteSec = -1;
  }

  async saveCurrentTheme(name: string): Promise<SavedThemeInfo> {
    return this.trackOperation(this.enqueueSwitch(() =>
      this.store.withExclusiveMutation(() => this.saveCurrentThemeInternal(name)),
    ));
  }

  private async saveCurrentThemeInternal(name: string): Promise<SavedThemeInfo> {
    const { generation, background } = await this.store.readActiveManifest();
    let published = background?.type !== "video";
    let videoPositionSec: number | null = null;
    if (this.host && background?.type === "video") {
      try {
        const { current, playback: position } = await this.host.status();
        published = current?.generation === generation;
        if (published && position?.hasVideo && Number.isFinite(position.currentTime)) {
          videoPositionSec = position.currentTime;
        }
      } catch {
        /* Save without a resume position when no browser client is available. */
      }
    }
    const theme = await this.store.saveCurrentTheme(name, { videoPositionSec });
    this.bindTheme(published ? { id: theme.id, type: theme.type, generation } : null);
    return theme;
  }

  async listSavedThemes(): Promise<SavedThemeInfo[]> {
    return this.store.listSavedThemes();
  }

  async deleteSavedTheme(themeId: string): Promise<boolean> {
    return this.trackOperation(this.enqueueSwitch(async () => {
      const id = themeId.trim();
      const deleted = await this.store.deleteSavedTheme(id);
      if (deleted && this.activeTheme?.id === id) this.bindTheme(null);
      return deleted;
    }));
  }

  async useSavedTheme(themeId: string): Promise<ApplyResult> {
    // Queue the load as well as the commit: a slow first lookup must not win.
    return this.trackOperation(this.enqueueSwitch(() => this.useSavedThemeInternal(themeId)));
  }

  private async useSavedThemeInternal(themeId: string): Promise<ApplyResult> {
    try {
      const saved = await this.store.loadSavedTheme(themeId);
      return await this.applyInternal(saved.input, undefined, saved.themeId);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        rolledBack: false,
      };
    }
  }

  setFishMode(enabled: boolean) { return this.trackOperation(this.display.setFishMode(enabled)); }
  setMuted(muted: boolean) { return this.trackOperation(this.display.setMuted(muted)); }
  setBackgroundTone(tone: BackgroundTone) { return this.trackOperation(this.display.setBackgroundTone(tone)); }

  async stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.stopTask = this.stopExclusive();
    return this.stopTask;
  }

  private async stopExclusive(): Promise<void> {
    this.closed = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    if (this.handoffTimer) clearInterval(this.handoffTimer);
    this.handoffTimer = null;
    await Promise.allSettled(
      [this.watchTask, ...this.activeOperations].filter(
        (value): value is Promise<unknown> => Boolean(value),
      ),
    );
    if (this.display.fishMode && this.host) {
      await this.host.setFishMode(false).catch(() => null);
      this.display.fishMode = false;
    }
    await this.media.close().catch(() => {});
    if (this.releaseLock) await this.releaseLock().catch(() => {});
    this.releaseLock = null;
    this.host = null;
  }

  private trackOperation<T>(operation: Promise<T>): Promise<T> {
    this.activeOperations.add(operation);
    void operation.finally(() => this.activeOperations.delete(operation)).catch(() => {});
    return operation;
  }

  private bridgePort(): number { return Number(this.baseUrl.port || 80); }

  private startWatchLoop(): void {
    this.watchTimer = setInterval(() => void this.watchOnce(), this.pollMs);
    this.watchTimer.unref?.();
  }

  private startHandoffLoop(): void {
    this.handoffTimer = setInterval(() => void this.yieldToTrayIfRequested(), 250);
    this.handoffTimer.unref?.();
  }

  private async yieldToTrayIfRequested(): Promise<void> {
    if (this.closed || this.stopTask) return;
    if (!(await trayHandoffRequested(this.dataRoot))) return;
    this.onStatus?.("beautiCode 托盘正在接管，正在释放本机会话。");
    await this.stop();
  }

  private async watchOnce(): Promise<void> {
    // readActiveManifest can initialize activeDir. A tick during promotion must not recreate that rename target.
    if (this.closed || !this.host || this.watchTask || this.userBusy) return;
    const task = (async () => {
      try {
        const stale = await needsBackgroundRestore(this.host!, this.store, this.media);
        if (this.closed) return;
        this.lastWatchError = "";
        if (stale && !this.userBusy) {
          this.onStatus?.("DeepSeek Harness 已连接，正在恢复当前背景。");
          const result = await this.reapply();
          if (!result.ok) throw new Error(result.error);
        }
        await this.persistBoundThemeProgress();
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (err.message !== this.lastWatchError) {
          this.lastWatchError = err.message;
          this.onError?.(err);
        }
      }
    })();
    this.watchTask = task;
    await task.finally(() => {
      if (this.watchTask === task) this.watchTask = null;
    });
  }

  private async persistBoundThemeProgress(): Promise<void> {
    const theme = this.activeTheme;
    if (this.closed || theme?.type !== "video" || !this.host || this.progressWriteInFlight || this.userBusy) {
      return;
    }
    const now = Date.now();
    if (now - this.lastProgressWriteAt < 2_000) return;
    this.progressWriteInFlight = true;
    try {
      const position = await this.host.getPlaybackPosition();
      if (this.closed || this.activeTheme !== theme || this.userBusy || !position.ok || !position.hasVideo) return;
      let seconds = Number(position.currentTime);
      if (!Number.isFinite(seconds) || seconds < 0) return;
      if (position.duration > 0 && seconds >= position.duration - 0.25) seconds = 0;
      if (
        this.lastProgressWriteSec >= 0 &&
        Math.abs(seconds - this.lastProgressWriteSec) < 0.5 &&
        !(seconds === 0 && this.lastProgressWriteSec !== 0)
      ) {
        this.lastProgressWriteAt = now;
        return;
      }
      const result = await this.store.updateSavedThemeVideoPosition(
        theme.id,
        seconds,
        { expectedGeneration: theme.generation, sampledAt: now },
      );
      if (this.activeTheme !== theme) return;
      if (result.ok) {
        this.lastProgressWriteAt = now;
        this.lastProgressWriteSec = result.positionSec ?? seconds;
      } else if (result.stale === "generation" || result.error === "Saved theme not found.") {
        this.bindTheme(null);
      }
    } finally {
      this.progressWriteInFlight = false;
    }
  }
}
