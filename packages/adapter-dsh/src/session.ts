import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApplyTransaction,
  BackgroundStore,
  MediaServerController,
  createSerialTaskQueue,
  buildHostApplyPayload,
  defaultDataRoot,
  hostDataRoot,
  migrateLegacyDataRoot,
  isLocalBackgroundSource,
  resolveSessionBundledThemes,
  resolveBackgroundImagePath,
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
  private fishMode = false;
  private videoMuted = true;
  private backgroundTone: BackgroundTone = "auto";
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

  async start(): Promise<{ port: number | null }> {
    if (this.closed) throw new Error("Session already stopped");
    if (this.releaseLock) throw new Error("Session already started");
    if (this.legacyDataRoot) {
      await migrateLegacyDataRoot(this.legacyDataRoot, this.dataRoot);
    }
    await this.store.init();
    this.releaseLock = await acquireDshInjectorLock(this.dataRoot);
    try {
      const token = await ensureBridgeToken(this.dataRoot);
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
      // The startup/watch probe may already have opened active/background.json
      // before userBusy became true. On Windows that read can overlap the
      // transaction's atomic active-directory rename and cause EPERM. Drain
      // that one read before beginning any apply mutation; later watch ticks
      // observe userBusy and do not reapply.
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
      const saved = { theme: null as SavedThemeInfo | null };
      const result = await this.runTransaction((snapshotThemeId) => tx.run(
        input,
        themeName
          ? {
              snapshotThemeId,
              beforeFinalize: async () => {
                // Persist the initial seek so a restore before the periodic
                // progress writer runs still resumes at the requested position.
                let videoPositionSec: number | null = null;
                if (input.type === "video") {
                  if (this.host) {
                    try {
                      const position = await this.host.getPlaybackPosition();
                      if (
                        position.ok &&
                        position.hasVideo &&
                        Number.isFinite(position.currentTime)
                      ) {
                        videoPositionSec = position.currentTime;
                      }
                    } catch {
                      /* fall back to input.startAt below */
                    }
                  }
                  const startAt =
                    typeof input.startAt === "number" && Number.isFinite(input.startAt)
                      ? input.startAt
                      : null;
                  if (videoPositionSec == null && startAt != null) {
                    videoPositionSec = Math.max(0, startAt);
                  }
                }
                saved.theme = await this.store.saveCurrentTheme(themeName, {
                  ...(videoPositionSec != null ? { videoPositionSec } : {}),
                });
              },
              onRollback: async () => {
                if (saved.theme) {
                  await this.store.deleteSavedTheme(saved.theme.id);
                }
              },
            }
          : { snapshotThemeId },
      ));
      if (result.ok) {
        const id = saved.theme?.id ?? restoredId;
        this.bindTheme(id && input.type !== "clear" ? { id, type: input.type, generation: result.generation } : null);
        if (input.type === "clear") {
          this.fishMode = false;
        } else if (this.fishMode) {
          await this.host.setFishMode(true).catch(() => null);
        }
        if (!this.videoMuted || input.type === "video") {
          await this.host.setMuted(this.videoMuted).catch(() => null);
        }
        if (input.type === "image" && input.effects?.preset === "infernal") {
          this.backgroundTone = "dark";
        } else if (input.type === "image" && input.effects?.preset === "internal") {
          this.backgroundTone = "light";
        }
        await this.host.setBackgroundTone(this.backgroundTone).catch(() => null);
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
    let stagedImage = null;
    let stagedVideo = null;
    try {
      const manifest = await this.store.readActiveManifest();
      let resumeAt: number | null = null;
      if (manifest.background?.type === "video") {
        try {
          const position = await this.host.getPlaybackPosition();
          if (position.ok && position.hasVideo && Number.isFinite(position.currentTime)) {
            resumeAt = Math.max(0, position.currentTime);
          }
        } catch {
          /* Fall back to the bound saved theme below. */
        }
        if (resumeAt == null && this.activeTheme?.generation === manifest.generation) {
          resumeAt = await this.store.getSavedThemeVideoPosition(this.activeTheme.id);
        }
      }
      if (manifest.background) {
        const imagePath = resolveBackgroundImagePath(
          this.store.paths.activeDir,
          manifest.background,
        );
        if (!imagePath) throw new Error("Background has no image source.");
        stagedImage = await this.media.stage(imagePath, {
          validation:
            manifest.background.type === "image" && isLocalBackgroundSource(manifest.background)
              ? "fast"
              : "full",
        });
        if (manifest.background.type === "video") {
          const runtimeVideoPath = await this.store.prepareRuntimeVideo(manifest);
          if (!runtimeVideoPath) {
            throw new Error("DSH video reapply requires a detached runtime copy.");
          }
          stagedVideo = await this.media.stage(runtimeVideoPath, {
            validation: isLocalBackgroundSource(manifest.background) ? "fast" : "full",
          });
        }
      }
      const staged = { image: stagedImage, video: stagedVideo };
      const payload = await buildHostApplyPayload(
        this.store,
        manifest,
        staged,
        "",
        undefined,
        { includeImageDataUrl: false },
      );
      if (payload.video && resumeAt != null) payload.video.startAt = resumeAt;
      await this.host.apply(payload);
      const verify = await this.host.verify(
        {
          generation: manifest.generation,
          media: manifest.background?.type ?? "clear",
        },
        { deadlineMs: this.verifyDeadlineMs },
      );
      if (verify.status !== "pass") {
        await this.media.abort(stagedVideo);
        await this.media.abort(stagedImage);
        stagedVideo = null;
        stagedImage = null;
        return {
          ok: false,
          error: `Live verify did not pass (${verify.status}): ${verify.reason}`,
          rolledBack: false,
        };
      }
      await this.media.commit(staged);
      stagedVideo = null;
      stagedImage = null;
      if (!manifest.background) {
        this.fishMode = false;
        this.bindTheme(null);
      } else if (this.fishMode) {
        await this.host.setFishMode(true).catch(() => null);
      }
      await this.host.setMuted(this.videoMuted).catch(() => null);
      await this.host.setBackgroundTone(this.backgroundTone).catch(() => null);
      return {
        ok: true,
        generation: manifest.generation,
        mode: manifest.background?.type ?? "clear",
      };
    } catch (error) {
      await this.media.abort(stagedVideo);
      await this.media.abort(stagedImage);
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        rolledBack: false,
      };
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
      fish: this.fishMode,
      muted: this.videoMuted,
      tone: this.backgroundTone,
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

  async setFishMode(enabled: boolean): Promise<{
    ok: boolean;
    fish: boolean;
    sessions: number;
    error?: string;
  }> {
    if (!this.releaseLock || this.closed || !this.host) {
      return { ok: false, fish: this.fishMode, sessions: 0, error: "Session is not started" };
    }
    const want = Boolean(enabled);
    if (want) {
      const manifest = await this.store.readActiveManifest();
      if (!manifest.background) {
        this.fishMode = false;
        return {
          ok: false,
          fish: false,
          sessions: 0,
          error: "No active background. Apply an image or video first.",
        };
      }
    }
    this.fishMode = want;
    try {
      const result = await this.host.setFishMode(want);
      if (result.ok) this.fishMode = result.fish;
      else if (!want) this.fishMode = false;
      return result;
    } catch (error) {
      return {
        ok: false,
        fish: this.fishMode,
        sessions: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async setMuted(muted: boolean): Promise<{
    ok: boolean;
    muted: boolean;
    blocked: boolean;
    sessions: number;
    error?: string;
  }> {
    if (!this.releaseLock || this.closed || !this.host) {
      return {
        ok: false,
        muted: this.videoMuted,
        blocked: false,
        sessions: 0,
        error: "Session is not started",
      };
    }
    this.videoMuted = Boolean(muted);
    try {
      const result = await this.host.setMuted(this.videoMuted);
      if (result.ok) this.videoMuted = result.muted;
      return result;
    } catch (error) {
      return {
        ok: false,
        muted: this.videoMuted,
        blocked: false,
        sessions: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async setBackgroundTone(tone: BackgroundTone): Promise<{
    ok: boolean;
    tone: BackgroundTone;
    sessions: number;
    error?: string;
  }> {
    if (!this.releaseLock || this.closed || !this.host) {
      return { ok: false, tone: this.backgroundTone, sessions: 0, error: "Session is not started" };
    }
    this.backgroundTone = tone === "light" || tone === "auto" ? tone : "dark";
    try {
      const result = await this.host.setBackgroundTone(this.backgroundTone);
      if (result.ok) this.backgroundTone = result.tone;
      return result;
    } catch (error) {
      return {
        ok: false,
        tone: this.backgroundTone,
        sessions: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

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
    if (this.fishMode && this.host) {
      await this.host.setFishMode(false).catch(() => null);
      this.fishMode = false;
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

  private bridgePort(): number {
    if (this.baseUrl.port) return Number(this.baseUrl.port);
    return 80;
  }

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
        // Reading an absent manifest can initialize active/background.json.
        // Keep both operations inside watchTask even if one rejects, so stop
        // and user transactions cannot release the lock ahead of a late write.
        const [statusResult, manifestResult] = await Promise.allSettled([
          this.host!.status(),
          this.store.readActiveManifest(),
        ]);
        if (statusResult.status === "rejected") throw statusResult.reason;
        if (manifestResult.status === "rejected") throw manifestResult.reason;
        const status = statusResult.value;
        const manifest = manifestResult.value;
        this.lastWatchError = "";
        const media = manifest.background?.type ?? "clear";
        // Media URLs are process-local. After the tray/session host restarts,
        // the DSH page may still report the same generation while pointing at
        // a dead loopback server, so force one reapply when local handles are
        // absent.
        const localMediaMissing =
          media === "image"
            ? this.media.activeImage == null
            : media === "video"
              ? this.media.activeImage == null || this.media.activeVideo == null
              : false;
        const stale =
          status.connectedClients > 0 &&
          (status.current?.generation !== manifest.generation ||
            status.current.media !== media ||
            localMediaMissing);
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
    if (theme?.type !== "video" || !this.host || this.progressWriteInFlight || this.userBusy) {
      return;
    }
    const now = Date.now();
    if (now - this.lastProgressWriteAt < 2_000) return;
    this.progressWriteInFlight = true;
    try {
      const position = await this.host.getPlaybackPosition();
      if (this.activeTheme !== theme || this.userBusy || !position.ok || !position.hasVideo) return;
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
