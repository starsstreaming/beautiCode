import fs from "node:fs/promises";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import {
  COMMIT_MARKER_NAME,
  COMMIT_MARKER_STALE_MS,
  DEFAULT_VIDEO_BASENAME,
  MANIFEST_NAME,
  SAVED_META_NAME,
  SCHEMA_ID,
} from "./constants.js";
import {
  assertSafeBasename,
  MediaValidationError,
  validateImageFile,
  validateVideoFile,
  warmVideoFileReads,
} from "./media-validation.js";
import {
  copyFileAtomic,
  emptyDir,
  ensureDataLayout,
  isPathInsideRoot,
  resolveDataPaths,
  rmrf,
  type DataPaths,
} from "./paths.js";
import type {
  ApplyInput,
  BackgroundManifest,
  BackgroundMedia,
  ThemeProvenance,
} from "./types.js";
import { normalizeBackgroundEffects } from "./types.js";
import {
  isLocalBackgroundSource,
  managedPrimaryFile,
  resolveBackgroundImagePath,
  resolveBackgroundVideoPath,
} from "./media-source.js";
import {
  BUNDLED_GALLERY_THEME_ID,
  type BundledThemeSpec,
} from "./bundled-gallery.js";
import { acquireFileLock } from "./file-lock.js";
import { pendingLibrary } from "./library-transaction.js";

export interface BackgroundSnapshot {
  id: string;
  dir: string;
  manifest: BackgroundManifest;
  readonly missingManagedFiles?: readonly string[];
}

export interface BackgroundStoreOptions {
  root?: string;
  commitMarkerStaleMs?: number;
  maxSavedThemes?: number;
  maxSavedBytes?: number;
  /** Always-visible built-in themes (plugin-shipped 画窗, etc.). */
  bundledThemes?: BundledThemeSpec[];
}

/** 1×1 transparent PNG — poster when video apply has no prior image. */
const SYNTHETIC_POSTER_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const COMMIT_JOURNAL_NAME = ".beauticode-commit.json";

interface CommitJournal {
  version: 1;
  phase: "prepared" | "old-moved" | "new-active";
  nextDir: string;
  backupDir: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function emptyManifest(generation = 0): BackgroundManifest {
  return {
    schema: SCHEMA_ID,
    generation,
    background: null,
    updatedAt: nowIso(),
  };
}

export function isManifest(value: unknown): value is BackgroundManifest {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.schema !== SCHEMA_ID) return false;
  if (typeof v.generation !== "number" || !Number.isInteger(v.generation) || v.generation < 0) {
    return false;
  }
  if (typeof v.updatedAt !== "string") return false;
  if (v.background === null) return true;
  if (!v.background || typeof v.background !== "object") return false;
  const b = v.background as Record<string, unknown>;
  if (b.type !== "image" && b.type !== "video") return false;
  if (b.image != null && typeof b.image !== "string") return false;
  if (b.video != null && typeof b.video !== "string") return false;
  if (b.source != null) {
    if (!b.source || typeof b.source !== "object") return false;
    const source = b.source as Record<string, unknown>;
    if (source.kind === "local") {
      if (typeof source.path !== "string" || !path.isAbsolute(source.path)) return false;
    } else if (source.kind === "managed") {
      if (typeof source.file !== "string") return false;
    } else {
      return false;
    }
  }
  // Legacy v1 manifests have no source field. New local image manifests do
  // not need an active copy; video manifests still retain a managed poster.
  if (!b.source && b.type === "image" && typeof b.image !== "string") return false;
  if (!b.source && b.type === "video" && typeof b.video !== "string") return false;
  if (b.type === "video" && typeof b.image !== "string") return false;
  if (b.effects != null && !normalizeBackgroundEffects(b.effects)) return false;
  if (b.provenance != null) {
    const p = b.provenance as Record<string, unknown>;
    if (
      p.source !== "hnnulwh" ||
      typeof p.sourceSkinId !== "string" ||
      !/^skin-[a-z0-9]{8,40}$/.test(p.sourceSkinId) ||
      typeof p.sourceVersion !== "string" ||
      !p.sourceVersion.trim() ||
      (p.onlineAvailable != null && typeof p.onlineAvailable !== "boolean")
    ) {
      return false;
    }
  }
  return true;
}

export class BackgroundStore {
  readonly paths: DataPaths;
  readonly commitMarkerStaleMs: number;
  readonly maxSavedThemes: number;
  readonly maxSavedBytes: number;
  readonly bundledThemes: BundledThemeSpec[];
  readonly #runtimeSessionName = `session-${process.pid}-${crypto.randomUUID()}`;
  #runtimeVideoCache = new Map<number, string>();
  #writeChain: Promise<unknown> = Promise.resolve();
  #writeContext = new AsyncLocalStorage<{ active: boolean }>();

  constructor(opts: BackgroundStoreOptions = {}) {
    this.paths = resolveDataPaths(opts.root);
    this.commitMarkerStaleMs = opts.commitMarkerStaleMs ?? COMMIT_MARKER_STALE_MS;
    this.maxSavedThemes = opts.maxSavedThemes ?? 20;
    this.maxSavedBytes = opts.maxSavedBytes ?? 2 * 1024 * 1024 * 1024;
    this.bundledThemes = normalizeBundledThemes(opts.bundledThemes);
  }

  async init(): Promise<void> {
    const missing = async (file: string) => fs.lstat(file).then(() => false, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return true;
      throw error;
    });
    if (await missing(this.paths.savedDir) || await missing(path.join(this.paths.root, ".beauticode-root.json")) ||
        await pendingLibrary(this.paths)) {
      await this.#withWriteLock(() => ensureDataLayout(this.paths, true));
    } else {
      await ensureDataLayout(this.paths);
    }
    const markerFresh = await this.#isCommitMarkerFresh();
    // A fresh marker always belongs to a live transaction. Readers and
    // re-entrant writer calls must leave its journal/staging tree untouched;
    // recovery is only safe after the marker becomes stale or disappears.
    if (markerFresh) {
      return;
    }
    await this.#recoverInterruptedCommit();
    await fs.mkdir(this.paths.activeDir, { recursive: true });
    if (!(await fs.lstat(this.paths.activeDir)).isDirectory()) throw new Error("Unsafe active directory.");
    const manifestPath = path.join(this.paths.activeDir, MANIFEST_NAME);
    try {
      await fs.access(manifestPath);
    } catch {
      await this.#withWriteLock(async () => {
        if (await missing(manifestPath)) await this.#writeJsonAtomic(manifestPath, emptyManifest(0));
      });
    }
  }

  #markerPath(): string {
    return path.join(this.paths.root, COMMIT_MARKER_NAME);
  }

  #legacyMarkerPath(): string {
    return path.join(this.paths.activeDir, COMMIT_MARKER_NAME);
  }

  async #isCommitMarkerFresh(): Promise<boolean> {
    for (const marker of [this.#markerPath(), this.#legacyMarkerPath()]) {
      try {
        const st = await fs.stat(marker);
        if (Date.now() - st.mtimeMs <= this.commitMarkerStaleMs) return true;
      } catch {
        /* absent */
      }
    }
    return false;
  }

  async #assertNotCommitting(): Promise<void> {
    if (await this.#isCommitMarkerFresh()) {
      throw new MediaValidationError(
        "Background store commit in progress; refusing half-written tree.",
      );
    }
    await this.#recoverInterruptedCommit();
  }

  async #writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", flush: true });
      await fs.rename(tmp, filePath);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  #journalPath(): string {
    return path.join(this.paths.root, COMMIT_JOURNAL_NAME);
  }

  async #hasValidManifest(dir: string): Promise<boolean> {
    try {
      const raw = await fs.readFile(path.join(dir, MANIFEST_NAME), "utf8");
      return isManifest(JSON.parse(raw) as unknown);
    } catch {
      return false;
    }
  }

  async #recoverInterruptedCommit(): Promise<void> {
    let journal: CommitJournal | null = null;
    try {
      const raw = await fs.readFile(this.#journalPath(), "utf8");
      const value = JSON.parse(raw) as Partial<CommitJournal>;
      if (
        value.version === 1 &&
        (value.phase === "prepared" ||
          value.phase === "old-moved" ||
          value.phase === "new-active") &&
        typeof value.nextDir === "string" &&
        /^tx-[A-Za-z0-9._-]+$/.test(value.nextDir) &&
        typeof value.backupDir === "string" &&
        /^active-backup-[A-Za-z0-9._-]+$/.test(value.backupDir)
      ) {
        journal = value as CommitJournal;
      }
    } catch {
      /* no journal */
    }

    if (!journal) {
      await fs.rm(this.#journalPath(), { force: true }).catch(() => {});
      await fs.rm(this.#markerPath(), { force: true }).catch(() => {});
      await fs.rm(this.#legacyMarkerPath(), { force: true }).catch(() => {});
      return;
    }

    const nextDir = path.join(this.paths.stagingDir, journal.nextDir);
    const backupDir = path.join(this.paths.root, journal.backupDir);
    if (
      !isPathInsideRoot(this.paths.stagingDir, nextDir) ||
      !isPathInsideRoot(this.paths.root, backupDir)
    ) {
      throw new MediaValidationError("Commit recovery journal escaped data root.");
    }

    const activeValid = await this.#hasValidManifest(this.paths.activeDir);
    const nextValid = await this.#hasValidManifest(nextDir);
    const backupValid = await this.#hasValidManifest(backupDir);

    if (!activeValid) {
      await rmrf(this.paths.activeDir);
      if (nextValid) {
        await fs.rename(nextDir, this.paths.activeDir);
      } else if (backupValid) {
        await fs.rename(backupDir, this.paths.activeDir);
      } else {
        throw new MediaValidationError(
          "Interrupted commit could not recover either active generation.",
        );
      }
    }

    await rmrf(nextDir);
    await rmrf(backupDir);
    await fs.rm(this.#journalPath(), { force: true });
    await fs.rm(this.#markerPath(), { force: true });
    await fs.rm(this.#legacyMarkerPath(), { force: true }).catch(() => {});
  }

  async #createStagingDir(): Promise<string> {
    await fs.mkdir(this.paths.stagingDir, { recursive: true });
    return fs.mkdtemp(path.join(this.paths.stagingDir, "tx-"));
  }

  async readActiveManifest(): Promise<BackgroundManifest> {
    await this.init();
    await this.#assertNotCommitting();
    const manifestPath = path.join(this.paths.activeDir, MANIFEST_NAME);
    const raw = await fs.readFile(manifestPath, "utf8");
    // End-of-load marker check (race with writer).
    await this.#assertNotCommitting();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new MediaValidationError("Active background manifest is not valid JSON.");
    }
    if (!isManifest(parsed)) {
      throw new MediaValidationError("Active background manifest failed schema checks.");
    }
    if (parsed.background) {
      if (parsed.background.image) {
        assertSafeBasename(parsed.background.image, "background.image");
      }
      if (parsed.background.video) {
        assertSafeBasename(parsed.background.video, "background.video");
      }
      if (parsed.background.source?.kind === "managed") {
        assertSafeBasename(parsed.background.source.file, "background.source.file");
      }
    }
    return parsed;
  }

  async activeImagePath(): Promise<string | null> {
    const m = await this.readActiveManifest();
    if (!m.background) return null;
    return resolveBackgroundImagePath(this.paths.activeDir, m.background);
  }

  async activeVideoPath(): Promise<string | null> {
    const m = await this.readActiveManifest();
    if (!m.background || m.background.type !== "video") {
      return null;
    }
    return resolveBackgroundVideoPath(this.paths.activeDir, m.background);
  }

  /**
   * Serialize mutations. Prevents concurrent stage/commit interleaving
   * (upstream tray recursion / dueling writers lesson).
   */
  async #withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#writeContext.getStore()?.active) return fn();
    const guarded = async (): Promise<T> => {
      const lease = await acquireFileLock(
        path.join(this.paths.root, "store.lock"),
        { purpose: "beautiCode store mutation" },
      );
      const context = { active: true };
      try {
        return await this.#writeContext.run(context, fn);
      } finally {
        context.active = false;
        await lease.release();
      }
    };
    const run = this.#writeChain.then(guarded, guarded);
    this.#writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Resolve the renderer video path. Managed videos get a detached runtime
   * copy because Chromium can keep an active-directory handle open. Local
   * references already live outside active, so returning the source path avoids
   * both the active copy and the runtime copy.
   */
  async prepareRuntimeVideo(
    manifest: BackgroundManifest,
  ): Promise<string | null> {
    return this.#withWriteLock(async () => {
      if (manifest.background?.type !== "video") {
        return null;
      }
      await this.init();

      const source = resolveBackgroundVideoPath(
        this.paths.activeDir,
        manifest.background,
      );
      if (!source) return null;
      if (isLocalBackgroundSource(manifest.background)) {
        await validateVideoFile(source, { mode: "fast" });
        // Zero-copy local videos stream straight from the original path, so
        // the first range reads happen under the renderer verify deadline.
        // Warm the header and moov-tail before that clock starts.
        await warmVideoFileReads(source);
        return source;
      }

      const cached = this.#runtimeVideoCache.get(manifest.generation);
      if (cached) {
        try {
          await validateVideoFile(cached);
          return cached;
        } catch {
          this.#runtimeVideoCache.delete(manifest.generation);
        }
      }

      const validated = await validateVideoFile(source);
      const sessionDir = path.join(
        this.paths.runtimeMediaDir,
        this.#runtimeSessionName,
      );
      if (!isPathInsideRoot(this.paths.runtimeMediaDir, sessionDir)) {
        throw new MediaValidationError(
          "Runtime media path escaped runtime-media root.",
        );
      }
      const runtimeRootStat = await fs.lstat(this.paths.runtimeMediaDir);
      if (
        !runtimeRootStat.isDirectory() ||
        runtimeRootStat.isSymbolicLink()
      ) {
        throw new MediaValidationError(
          "Runtime media root must be a real directory.",
        );
      }
      await fs.mkdir(sessionDir, { recursive: true });
      const sessionStat = await fs.lstat(sessionDir);
      if (!sessionStat.isDirectory() || sessionStat.isSymbolicLink()) {
        throw new MediaValidationError(
          "Runtime media session must be a real directory.",
        );
      }
      const [realRuntimeRoot, realSessionDir] = await Promise.all([
        fs.realpath(this.paths.runtimeMediaDir),
        fs.realpath(sessionDir),
      ]);
      if (!isPathInsideRoot(realRuntimeRoot, realSessionDir)) {
        throw new MediaValidationError(
          "Runtime media session escaped runtime-media root.",
        );
      }

      const destination = path.join(
        sessionDir,
        `video-${manifest.generation}-${validated.identity.slice(0, 16)}.mp4`,
      );
      await copyFileAtomic(validated.filePath, destination);
      const copied = await validateVideoFile(destination);
      if (copied.identity !== validated.identity) {
        await fs.rm(destination, { force: true }).catch(() => {});
        throw new MediaValidationError(
          "Runtime video copy failed its identity check.",
        );
      }
      this.#runtimeVideoCache.set(manifest.generation, destination);
      await this.#pruneRuntimeMediaUnlocked(destination);
      return destination;
    });
  }

  /**
   * Best-effort cleanup. Locked stale files are retained and retried on the
   * next apply/start instead of turning successful theme switching into an
   * error.
   */
  async pruneRuntimeMedia(keepPath: string | null = null): Promise<void> {
    await this.#withWriteLock(async () => {
      await this.init();
      await this.#pruneRuntimeMediaUnlocked(keepPath);
    });
  }

  async #pruneRuntimeMediaUnlocked(
    keepPath: string | null,
  ): Promise<void> {
    const runtimeRoot = path.resolve(this.paths.runtimeMediaDir);
    const keep =
      keepPath && isPathInsideRoot(runtimeRoot, keepPath)
        ? path.resolve(keepPath)
        : null;
    let sessions: string[];
    try {
      sessions = await fs.readdir(runtimeRoot);
    } catch {
      return;
    }

    for (const name of sessions) {
      if (!/^session-[A-Za-z0-9._-]+$/.test(name)) continue;
      const sessionDir = path.join(runtimeRoot, name);
      if (!isPathInsideRoot(runtimeRoot, sessionDir)) continue;
      if (!keep || !isPathInsideRoot(sessionDir, keep)) {
        await rmrf(sessionDir).catch(() => {});
        continue;
      }
      let files: string[];
      try {
        files = await fs.readdir(sessionDir);
      } catch {
        continue;
      }
      for (const file of files) {
        const candidate = path.resolve(sessionDir, file);
        if (candidate === keep || !isPathInsideRoot(sessionDir, candidate)) {
          continue;
        }
        await fs.rm(candidate, { recursive: true, force: true }).catch(() => {});
      }
    }

    for (const [generation, cached] of this.#runtimeVideoCache) {
      if (path.resolve(cached) !== keep) {
        this.#runtimeVideoCache.delete(generation);
      }
    }
  }

  /**
   * Hold the store lease across a multi-step apply/verify/rollback sequence.
   * Nested store mutations in the same async context are re-entrant.
   */
  async withExclusiveMutation<T>(fn: () => Promise<T>): Promise<T> {
    return this.#withWriteLock(fn);
  }

  // A save-as can supersede the active manifest's id without changing its generation.
  // Pin the library selection observed under this lease before rollback advances it,
  // and drop any savedThemeId that has already been fenced or removed.
  async snapshot(selectedThemeId?: string | null): Promise<BackgroundSnapshot> {
    return this.#withWriteLock(async () => {
      await this.init();
      const manifest = await this.readActiveManifest();
      if (selectedThemeId === undefined) {
        const latest = await this.#latestSave(manifest);
        selectedThemeId = latest === null ? null : latest?.id;
      }
      if (selectedThemeId === null) delete manifest.savedThemeId;
      else if (selectedThemeId !== undefined) {
        if (!manifest.background || !isSafeThemeId(selectedThemeId)) {
          throw new MediaValidationError("Invalid saved theme id.");
        }
        manifest.savedThemeId = selectedThemeId;
      }
      if (
        manifest.savedThemeId &&
        !this.#isBundledThemeId(manifest.savedThemeId) &&
        await this.#isSavedThemeFencedOrMissing(manifest.savedThemeId, manifest.generation)
      ) {
        delete manifest.savedThemeId;
      }
      const id = `snap-${Date.now()}-${process.pid}-${crypto.randomUUID()}`;
      const dir = path.join(this.paths.snapshotsDir, id);
      if (!isPathInsideRoot(this.paths.root, dir)) {
        throw new MediaValidationError("Snapshot path escaped data root.");
      }
      await emptyDir(dir);
      try {
        await this.#writeJsonAtomic(path.join(dir, MANIFEST_NAME), manifest);
        const missing: string[] = [];
        if (manifest.background) {
          await this.#copyManagedBackgroundFiles(this.paths.activeDir, dir, manifest.background, { recordMissing: missing });
        }
        // These snapshots are temporary transaction handles. Keep the omission
        // list on the handle, never infer it from a damaged on-disk snapshot.
        return { id, dir, manifest, ...(missing.length ? { missingManagedFiles: Object.freeze(missing) } : {}) };
      } catch (error) {
        await rmrf(dir).catch(() => {});
        throw error;
      }
    });
  }

  async clearSnapshot(snapshot: BackgroundSnapshot): Promise<void> {
    await this.#assertSnapshotPath(snapshot);
    await rmrf(snapshot.dir);
  }

  async #assertSnapshotPath(snapshot: BackgroundSnapshot): Promise<void> {
    const dir = path.resolve(snapshot.dir);
    if (
      dir === path.resolve(this.paths.snapshotsDir) ||
      !isPathInsideRoot(this.paths.snapshotsDir, dir) ||
      !/^snap-[A-Za-z0-9._-]+$/.test(path.basename(dir))
    ) {
      throw new MediaValidationError(
        "Snapshot must be a generated child of the snapshots directory.",
      );
    }
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new MediaValidationError("Snapshot directory cannot be a link.");
    }
    const [realRoot, realDir] = await Promise.all([
      fs.realpath(this.paths.snapshotsDir),
      fs.realpath(dir),
    ]);
    if (
      realDir === realRoot ||
      !isPathInsideRoot(realRoot, realDir)
    ) {
      throw new MediaValidationError(
        "Snapshot real path escaped the snapshots directory.",
      );
    }
  }

  /**
   * Import user media into a fresh staging tree and atomically promote it to
   * active. Returns the new manifest.
   */
  async commitImport(input: ApplyInput): Promise<BackgroundManifest> {
    return this.#withWriteLock(async () => {
      await this.init();
      if (input.type !== "clear" && input.savedThemeId && input.savedThemeFingerprint) {
        const savedDir = await this.#resolveSavedThemeDir(input.savedThemeId);
        if (!savedDir) {
          throw new MediaValidationError("Saved theme was removed during apply.");
        }
        await this.#assertSafeSavedThemeDir(savedDir);
        const currentRaw = await fs.readFile(path.join(savedDir, MANIFEST_NAME), "utf8");
        const currentParsed = JSON.parse(currentRaw) as BackgroundManifest;
        if (!isManifest(currentParsed) || !currentParsed.background) {
          throw new MediaValidationError("Saved theme manifest is invalid.");
        }
        let currentMetaRaw: string | null = null;
        try {
          currentMetaRaw = await fs.readFile(path.join(savedDir, SAVED_META_NAME), "utf8");
        } catch {
          currentMetaRaw = null;
        }
        const currentFingerprint = await this.#savedThemeFingerprint(
          savedDir,
          currentRaw,
          currentParsed,
          currentMetaRaw,
        );
        if (currentFingerprint !== input.savedThemeFingerprint) {
          throw new MediaValidationError("Saved theme changed during apply.");
        }
      }
      const previous = await this.readActiveManifest();
      const generation = previous.generation + 1;

      const stagingDir = await this.#createStagingDir();
      try {
        let background: BackgroundMedia | null = null;

        if (input.type === "image") {
          const mode = input.source ?? "managed";
          if (mode !== "local" && mode !== "managed") {
            throw new MediaValidationError(`Unsupported image import mode: ${mode}`);
          }
          const image = await validateImageFile(input.imagePath, {
            mode: mode === "local" ? "fast" : "full",
          });
          if (mode === "local") {
            background = {
              type: "image",
              source: { kind: "local", path: image.filePath },
            };
            const effects = normalizeBackgroundEffects(input.effects);
            if (effects) background.effects = effects;
            if (input.provenance) background.provenance = input.provenance;
          } else {
            // Keep extension from source when it's an allowed one.
            const basename = `poster${image.extension === ".jpeg" ? ".jpg" : image.extension}`;
            assertSafeBasename(basename, "image");
            await copyFileAtomic(image.filePath, path.join(stagingDir, basename));
            background = { type: "image", image: basename };
            const effects = normalizeBackgroundEffects(input.effects);
            if (effects) background.effects = effects;
            if (input.provenance) background.provenance = input.provenance;
          }
        } else if (input.type === "video") {
          const mode = input.source ?? "managed";
          if (mode !== "local" && mode !== "managed") {
            throw new MediaValidationError(`Unsupported video import mode: ${mode}`);
          }
          const video = await validateVideoFile(input.videoPath, {
            mode: mode === "local" ? "fast" : "full",
          });
          if (mode === "managed") {
            assertSafeBasename(DEFAULT_VIDEO_BASENAME, "video");
            await copyFileAtomic(
              video.filePath,
              path.join(stagingDir, DEFAULT_VIDEO_BASENAME),
            );
          }
          // Poster: explicit path → reuse active image → synthetic 1x1 PNG.
          let imageBasename: string;
          if (input.imagePath) {
            const image = await validateImageFile(input.imagePath);
            imageBasename = `poster${image.extension === ".jpeg" ? ".jpg" : image.extension}`;
            assertSafeBasename(imageBasename, "image");
            await copyFileAtomic(
              image.filePath,
              path.join(stagingDir, imageBasename),
            );
          } else if (previous.background) {
            const prevImage = resolveBackgroundImagePath(
              this.paths.activeDir,
              previous.background,
            );
            if (!prevImage) {
              throw new MediaValidationError("Previous background has no poster image.");
            }
            const image = await validateImageFile(prevImage);
            imageBasename = `poster${image.extension === ".jpeg" ? ".jpg" : image.extension}`;
            assertSafeBasename(imageBasename, "image");
            await copyFileAtomic(
              image.filePath,
              path.join(stagingDir, imageBasename),
            );
          } else {
            imageBasename = "poster.png";
            assertSafeBasename(imageBasename, "image");
            await fs.writeFile(
              path.join(stagingDir, imageBasename),
              SYNTHETIC_POSTER_PNG,
            );
          }
          background = {
            type: "video",
            image: imageBasename,
            ...(mode === "local"
              ? { source: { kind: "local" as const, path: video.filePath } }
              : { video: DEFAULT_VIDEO_BASENAME }),
          };
          if (input.provenance) background.provenance = input.provenance;
        } else {
          background = null;
        }

        const manifest: BackgroundManifest = {
          schema: SCHEMA_ID,
          generation,
          background,
          ...(input.type !== "clear" && input.savedThemeId && isSafeThemeId(input.savedThemeId)
            ? { savedThemeId: input.savedThemeId } : {}),
          updatedAt: nowIso(),
        };
        await this.#writeJsonAtomic(
          path.join(stagingDir, MANIFEST_NAME),
          manifest,
        );

        // Validate staged tree as a whole before promote.
        await this.#validateTree(stagingDir, manifest);

        await this.#promoteStagingToActive(stagingDir);
        // Post-commit read must succeed.
        return this.readActiveManifest();
      } finally {
        await rmrf(stagingDir);
      }
    });
  }

  async restoreSnapshot(snapshot: BackgroundSnapshot): Promise<BackgroundManifest> {
    return this.#withWriteLock(async () => {
      await this.#assertSnapshotPath(snapshot);
      await this.init();
      const raw = await fs.readFile(path.join(snapshot.dir, MANIFEST_NAME), "utf8");
      const manifest = JSON.parse(raw) as BackgroundManifest;
      if (!isManifest(manifest)) {
        throw new MediaValidationError("Snapshot manifest is invalid.");
      }
      const allowedMissing = new Set(snapshot.missingManagedFiles);
      // Bump generation so host payloads cannot be confused with the failed attempt.
      const restored: BackgroundManifest = {
        ...manifest,
        generation: (await this.readActiveManifest()).generation + 1,
        updatedAt: nowIso(),
      };
      // Never let a rollback generation bump un-fence a saved theme that was
      // replaced, relinked, or deleted relative to the snapshotted generation.
      if (
        restored.savedThemeId &&
        !this.#isBundledThemeId(restored.savedThemeId) &&
        await this.#isSavedThemeFencedOrMissing(restored.savedThemeId, manifest.generation)
      ) {
        delete restored.savedThemeId;
      }

      const stagingDir = await this.#createStagingDir();
      try {
        await this.#writeJsonAtomic(
          path.join(stagingDir, MANIFEST_NAME),
          restored,
        );
        if (restored.background) {
          await this.#copyManagedBackgroundFiles(
            snapshot.dir,
            stagingDir,
            restored.background,
            { allowedMissing },
          );
        }
        await this.#validateTree(stagingDir, restored, allowedMissing);
        await this.#promoteStagingToActive(stagingDir);
        return this.readActiveManifest();
      } finally {
        await rmrf(stagingDir);
      }
    });
  }

  static async hasCompleteActiveTree(root: string): Promise<boolean> {
    const store = new BackgroundStore({ root });
    const dir = store.paths.activeDir;
    try {
      if (!(await fs.lstat(dir)).isDirectory()) return false;
      const file = path.join(dir, MANIFEST_NAME);
      if (!(await fs.lstat(file)).isFile()) return false;
      const active = JSON.parse(await fs.readFile(file, "utf8"));
      if (!isManifest(active)) return false;
      await store.#validateTree(dir, active);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        error instanceof MediaValidationError ||
        error instanceof SyntaxError ||
        code === "ENOENT" ||
        code === "ENOTDIR"
      ) {
        return false;
      }
      throw error;
    }
  }

  async #validateTree(
    dir: string,
    manifest: BackgroundManifest,
    allowedMissingManagedFiles?: ReadonlySet<string>,
  ) {
    if (!manifest.background) return;
    if (manifest.background.image) assertSafeBasename(manifest.background.image, "background.image");
    if (manifest.background.video) assertSafeBasename(manifest.background.video, "background.video");
    const imagePath = resolveBackgroundImagePath(dir, manifest.background);
    if (!imagePath) {
      throw new MediaValidationError("Background has no image source.");
    }
    const identities: string[] = [];
    const local = isLocalBackgroundSource(manifest.background);
    if (!(manifest.background.image && allowedMissingManagedFiles?.has(manifest.background.image) &&
          (manifest.background.type === "video" || !local))) {
      const image = await validateImageFile(imagePath, {
        mode: manifest.background.type === "image" && local ? "fast" : "full",
      });
      identities.push(image.identity);
    }
    const videoPath = resolveBackgroundVideoPath(dir, manifest.background);
    if (manifest.background.type === "video" && !videoPath) throw new MediaValidationError("Missing video.");
    const primary = managedPrimaryFile(manifest.background);
    if (videoPath && !(primary && allowedMissingManagedFiles?.has(primary))) {
      const video = await validateVideoFile(videoPath, { mode: local ? "fast" : "full" });
      identities.push(video.identity);
    }
    return identities;
  }

  async #copyManagedBackgroundFiles(
    sourceDir: string,
    destinationDir: string,
    background: BackgroundMedia,
    options: { recordMissing?: string[]; allowedMissing?: ReadonlySet<string> } = {},
  ): Promise<void> {
    for (const name of new Set([background.image, managedPrimaryFile(background)])) {
      if (!name) continue;
      assertSafeBasename(name, "managed media");
      if (options.allowedMissing?.has(name)) continue;
      const source = path.join(sourceDir, name);
      try {
        const st = await fs.lstat(source);
        if (!st.isFile()) throw new MediaValidationError("Managed media must be a regular file.");
      } catch (error) {
        // Only an absent source in the original active directory can be
        // omitted. Copy errors and subsequent snapshot damage are fatal.
        if (options.recordMissing && (error as NodeJS.ErrnoException).code === "ENOENT") {
          options.recordMissing.push(name);
          continue;
        }
        throw error;
      }
      await copyFileAtomic(source, path.join(destinationDir, name));
    }
  }

  async #promoteStagingToActive(stagingDir: string): Promise<void> {
    if (
      stagingDir === this.paths.stagingDir ||
      !isPathInsideRoot(this.paths.stagingDir, stagingDir)
    ) {
      throw new MediaValidationError("Staging transaction escaped staging root.");
    }
    const token = `${Date.now()}-${process.pid}-${crypto.randomUUID()}`;
    const backupDir = path.join(this.paths.root, `active-backup-${token}`);
    const journal: CommitJournal = {
      version: 1,
      phase: "prepared",
      nextDir: path.basename(stagingDir),
      backupDir: path.basename(backupDir),
    };

    await fs.writeFile(this.#markerPath(), token, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await this.#writeJsonAtomic(this.#journalPath(), journal);
    try {
      await fs.rename(this.paths.activeDir, backupDir);
      journal.phase = "old-moved";
      await this.#writeJsonAtomic(this.#journalPath(), journal);

      await fs.rename(stagingDir, this.paths.activeDir);
      journal.phase = "new-active";
      await this.#writeJsonAtomic(this.#journalPath(), journal);

      if (!(await this.#hasValidManifest(this.paths.activeDir))) {
        throw new MediaValidationError("Promoted active manifest is invalid.");
      }
      await rmrf(backupDir);
      await fs.rm(this.#journalPath(), { force: true });
      await fs.rm(this.#markerPath(), { force: true });
    } catch (error) {
      await this.#recoverInterruptedCommit().catch(() => {});
      throw error;
    }
  }

  /**
   * Snapshot the current active image/video into saved/<id>/ so the user can
   * restore it later ("保存当前主题"). No-op-safe: refuses when background is clear.
   * Optional videoPositionSec is stored on video themes for resume-on-restore.
   */
  async saveCurrentTheme(
    name: string,
    opts: { videoPositionSec?: number | null } = {},
  ): Promise<SavedThemeInfo> {
    return this.#withWriteLock(async () => {
      await this.init();
      const trimmed = String(name ?? "").trim();
      if (!trimmed || trimmed.length > 80) {
        throw new MediaValidationError("Theme name must be 1–80 characters.");
      }
      if (
        /[<>:"/\\|?*]/.test(trimmed) ||
        Array.from(trimmed).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
      ) {
        throw new MediaValidationError("Theme name contains illegal characters.");
      }
      const manifest = await this.readActiveManifest();
      if (!manifest.background) {
        throw new MediaValidationError("No active background to save.");
      }
      const usage = await this.#savedThemeUsage();
      if (usage.count >= this.maxSavedThemes) {
        throw new MediaValidationError(
          `Saved theme limit reached (${this.maxSavedThemes}). Delete one before saving.`,
        );
      }
      const imagePath = resolveBackgroundImagePath(
        this.paths.activeDir,
        manifest.background,
      );
      const primaryPath =
        manifest.background.type === "video"
          ? resolveBackgroundVideoPath(this.paths.activeDir, manifest.background)
          : imagePath;
      if (!imagePath || !primaryPath) {
        throw new MediaValidationError("Active background has no resolvable media source.");
      }
      let incomingBytes = 0;
      if (manifest.background.type === "video") {
        incomingBytes += (await fs.stat(imagePath)).size;
      }
      if (!isLocalBackgroundSource(manifest.background)) {
        incomingBytes += (await fs.stat(primaryPath)).size;
      }
      if (usage.bytes + incomingBytes > this.maxSavedBytes) {
        throw new MediaValidationError(
          `Saved theme storage limit exceeded (${this.maxSavedBytes} bytes). Delete a theme before saving.`,
        );
      }

      const id = slugThemeId(trimmed);
      const dir = path.join(this.paths.savedDir, id);
      if (!isPathInsideRoot(this.paths.savedDir, dir)) {
        throw new MediaValidationError("Saved theme path escaped saved root.");
      }
      const stagingDir = await this.#createStagingDir();
      try {
        await this.#copyManagedBackgroundFiles(
          this.paths.activeDir,
          stagingDir,
          manifest.background,
        );

        // Persist media only — generation is assigned on restore.
        const savedManifest: BackgroundManifest = {
          schema: SCHEMA_ID,
          generation: 0,
          background: { ...manifest.background },
          updatedAt: nowIso(),
        };
        await this.#writeJsonAtomic(
          path.join(stagingDir, MANIFEST_NAME),
          savedManifest,
        );
        const previousSave = await this.#latestSave(manifest);
        const savedAt = Math.max(Date.now(), (previousSave?.time ?? 0) + 1);
        const meta: SavedThemeMeta = {
          id,
          name: trimmed,
          type: manifest.background.type,
          savedAt: new Date(savedAt).toISOString(),
          savedGeneration: manifest.generation,
          activeUpdatedAt: manifest.updatedAt,
          ...(manifest.background.provenance
            ? { provenance: manifest.background.provenance }
            : {}),
        };
        if (manifest.background.type === "video") {
          const pos = normalizeVideoPositionSec(opts.videoPositionSec);
          if (pos != null) {
            meta.videoPositionSec = pos;
            meta.videoPositionUpdatedAt = nowIso();
          }
        }
        await this.#writeJsonAtomic(
          path.join(stagingDir, SAVED_META_NAME),
          meta,
        );
        await this.#validateTree(stagingDir, savedManifest);
        // Same-volume directory rename makes a saved theme appear all at once.
        await fs.rename(stagingDir, dir);

        const info: SavedThemeInfo = {
          id,
          name: trimmed,
          type: manifest.background.type,
          path: dir,
          savedAt: meta.savedAt,
          sourceMode: isLocalBackgroundSource(manifest.background) ? "local" : "managed",
          ...(meta.provenance ? { provenance: meta.provenance } : {}),
        };
        if (typeof meta.videoPositionSec === "number") {
          info.videoPositionSec = meta.videoPositionSec;
        }
        return info;
      } finally {
        await rmrf(stagingDir);
      }
    });
  }

  async listSavedThemes(): Promise<SavedThemeInfo[]> {
    await this.init();
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.paths.savedDir);
    } catch {
      return [];
    }
    const out: SavedThemeInfo[] = [];
    for (const entry of entries) {
      const dir = path.join(this.paths.savedDir, entry);
      if (!isPathInsideRoot(this.paths.savedDir, dir)) continue;
      try {
        await this.#assertSafeSavedThemeDir(dir);
        const metaRaw = await fs.readFile(path.join(dir, SAVED_META_NAME), "utf8");
        const meta = JSON.parse(metaRaw) as SavedThemeMeta;
        if (!meta || typeof meta.name !== "string") {
          continue;
        }
        // Ensure media still present.
        const mRaw = await fs.readFile(path.join(dir, MANIFEST_NAME), "utf8");
        const m = JSON.parse(mRaw) as BackgroundManifest;
        if (!isManifest(m) || !m.background) continue;
        // Directory basename is the authoritative id (filesystem truth).
        // Older builds stored non-ASCII meta.id that useSavedTheme rejected.
        const pos = normalizeVideoPositionSec(meta.videoPositionSec);
        out.push({
          id: entry,
          name: meta.name,
          type: m.background.type,
          path: dir,
          savedAt: typeof meta.savedAt === "string" ? meta.savedAt : "",
          sourceMode: isLocalBackgroundSource(m.background) ? "local" : "managed",
          ...(meta.provenance ? { provenance: meta.provenance } : {}),
          ...(pos != null && m.background.type === "video"
            ? { videoPositionSec: pos }
            : {}),
        });
      } catch {
        /* skip broken entries */
      }
    }
    const disk = out.filter((theme) => !this.#isBundledThemeId(theme.id));
    const bundled = await this.#bundledThemeInfos();
    const listed = [...bundled, ...disk];
    listed.sort((a, b) => {
      const bundledRank = Number(Boolean(b.bundled)) - Number(Boolean(a.bundled));
      if (bundledRank !== 0) return bundledRank;
      return a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : 0;
    });
    return listed;
  }

  async deleteSavedTheme(themeId: string): Promise<boolean> {
    return this.#withWriteLock(async () => {
      await this.init();
      const id = String(themeId ?? "").trim();
      if (!isSafeThemeId(id)) {
        throw new MediaValidationError("Invalid saved theme id.");
      }
      if (this.#isBundledThemeId(id)) {
        throw new MediaValidationError("Built-in theme cannot be deleted.");
      }
      const dir = await this.#resolveSavedThemeDir(id);
      if (!dir) return false;
      await this.#assertSafeSavedThemeDir(dir);
      await rmrf(dir);
      return true;
    });
  }

  /**
   * Read saved theme resume position (seconds). Image themes / missing → null.
   * Invalid values → null (caller seeks to 0).
   */
  async getSavedThemeVideoPosition(themeId: string): Promise<number | null> {
    await this.init();
    const id = String(themeId ?? "").trim();
    if (!isSafeThemeId(id)) return null;
    const dir = await this.#resolveSavedThemeDir(id);
    if (!dir) return null;
    try {
      const metaRaw = await fs.readFile(path.join(dir, SAVED_META_NAME), "utf8");
      const meta = JSON.parse(metaRaw) as SavedThemeMeta;
      if (!meta || meta.type !== "video") return null;
      return normalizeVideoPositionSec(meta.videoPositionSec);
    } catch {
      return null;
    }
  }

  /**
   * Continuously update a video theme's resume position on disk.
   * Bound to that theme only. No-op / refuse for image themes or missing ids.
   * Skips rewrite when the rounded position is unchanged (reduces disk churn).
   * Live writers pass the generation they applied and the sample start time
   * (epoch ms). Omit the guard for legacy, explicit theme edits.
   */
  async updateSavedThemeVideoPosition(
    themeId: string,
    positionSec: number,
    guard?: { expectedGeneration: number; sampledAt?: number },
  ): Promise<{ ok: boolean; positionSec: number | null; error?: string; stale?: "generation" | "sample" }> {
    return this.#withWriteLock(async () => {
      await this.init();
      const id = String(themeId ?? "").trim();
      if (!isSafeThemeId(id)) {
        return { ok: false, positionSec: null, error: "Invalid saved theme id." };
      }
      const dir = await this.#resolveSavedThemeDir(id);
      if (!dir) {
        return { ok: false, positionSec: null, error: "Saved theme not found." };
      }
      const pos = normalizeVideoPositionSec(positionSec);
      if (pos == null) {
        // Explicit invalid → write 0 so corrupt live values recover to start.
        // Callers that want "leave alone" should filter first.
        return { ok: false, positionSec: null, error: "Invalid video position." };
      }
      let meta: SavedThemeMeta;
      try {
        const metaRaw = await fs.readFile(path.join(dir, SAVED_META_NAME), "utf8");
        meta = JSON.parse(metaRaw) as SavedThemeMeta;
      } catch {
        return { ok: false, positionSec: null, error: "Theme meta unreadable." };
      }
      if (!meta || typeof meta.name !== "string") {
        return { ok: false, positionSec: null, error: "Theme meta invalid." };
      }
      if (meta.type !== "video") {
        return { ok: false, positionSec: null, error: "Not a video theme." };
      }
      // Compare under the shared store lease, including for identical positions.
      // A seek or loop can legitimately move the playhead backwards.
      if (guard) {
        const active = await this.readActiveManifest();
        if (active.generation !== guard.expectedGeneration || active.background?.type !== "video") {
          return { ok: false, positionSec: null, stale: "generation", error: "Background generation changed." };
        }
        if (
          typeof meta.minActiveGeneration === "number" &&
          Number.isSafeInteger(meta.minActiveGeneration) &&
          active.generation < meta.minActiveGeneration
        ) {
          return { ok: false, positionSec: null, stale: "generation", error: "Saved theme changed after active generation." };
        }
        if (!await this.#isMetaBoundToActive(id, path.basename(dir), meta, active)) {
          return { ok: false, positionSec: null, stale: "generation", error: "Saved theme is not bound to active generation." };
        }
        const updatedAt = Date.parse(meta.videoPositionUpdatedAt ?? "");
        if (guard.sampledAt !== undefined &&
            (!Number.isSafeInteger(guard.sampledAt) || guard.sampledAt < 0 ||
             guard.sampledAt > 8.64e15 || updatedAt > guard.sampledAt)) {
          return { ok: false, positionSec: null, stale: "sample", error: "Playback sample superseded." };
        }
      }
      const prev = normalizeVideoPositionSec(meta.videoPositionSec);
      // A guarded equal position can be a later seek or loop. Keep its
      // sample watermark so an earlier, different sample cannot undo it.
      if (prev != null && prev === pos && (guard?.sampledAt === undefined ||
          Date.parse(meta.videoPositionUpdatedAt ?? "") === guard.sampledAt)) {
        return { ok: true, positionSec: pos };
      }
      const next: SavedThemeMeta = {
        ...meta,
        id: typeof meta.id === "string" ? meta.id : id,
        type: "video",
        videoPositionSec: pos,
        videoPositionUpdatedAt: guard?.sampledAt === undefined ? nowIso() : new Date(guard.sampledAt).toISOString(),
      };
      await this.#writeJsonAtomic(path.join(dir, SAVED_META_NAME), next);
      return { ok: true, positionSec: pos };
    });
  }

  /**
   * Resolve a saved theme to ordinary import paths without mutating active.
   * The caller can feed this into ApplyTransaction so host verify and rollback
   * cover saved-theme switches too.
   */
  async loadSavedTheme(
    themeId: string,
  ): Promise<{
    input: ApplyInput;
    videoPositionSec: number | null;
    themeId: string;
  }> {
    await this.init();
    const id = String(themeId ?? "").trim();
    if (!isSafeThemeId(id)) {
      throw new MediaValidationError("Invalid saved theme id.");
    }
    const bundled = this.#bundledThemeSpec(id);
    if (bundled) {
      await validateImageFile(bundled.imagePath);
      const input: Extract<ApplyInput, { type: "image" }> = {
        type: "image",
        imagePath: bundled.imagePath,
        savedThemeId: id,
      };
      const effects = normalizeBackgroundEffects(bundled.effects);
      if (effects) input.effects = effects;
      return {
        input,
        videoPositionSec: null,
        themeId: id,
      };
    }
    const dir = await this.#resolveSavedThemeDir(id);
    if (!dir) {
      throw new MediaValidationError("Saved theme not found.");
    }
    await this.#assertSafeSavedThemeDir(dir);
    const raw = await fs.readFile(path.join(dir, MANIFEST_NAME), "utf8");
    const parsed = JSON.parse(raw) as BackgroundManifest;
    if (!isManifest(parsed) || !parsed.background) {
      throw new MediaValidationError("Saved theme manifest is invalid.");
    }
    const identities = await this.#validateTree(dir, parsed);

    const imagePath = resolveBackgroundImagePath(dir, parsed.background);
    if (!imagePath) {
      throw new MediaValidationError("Saved theme has no image source.");
    }
    const sourceMode = isLocalBackgroundSource(parsed.background)
      ? ("local" as const)
      : ("managed" as const);
    let metaRaw: string | null = null;
    try {
      metaRaw = await fs.readFile(path.join(dir, SAVED_META_NAME), "utf8");
    } catch {
      metaRaw = null;
    }
    const savedThemeFingerprint = await this.#savedThemeFingerprint(dir, raw, parsed, metaRaw, identities);
    if (parsed.background.type === "image") {
      const input: Extract<ApplyInput, { type: "image" }> = {
        type: "image",
        imagePath,
        source: sourceMode,
        savedThemeId: id,
        savedThemeFingerprint,
        ...(parsed.background.provenance ? { provenance: parsed.background.provenance } : {}),
      };
      const effects = normalizeBackgroundEffects(parsed.background.effects);
      if (effects) input.effects = effects;
      return {
        input,
        videoPositionSec: null,
        themeId: id,
      };
    }
    const videoPath = resolveBackgroundVideoPath(dir, parsed.background);
    if (!videoPath) {
      throw new MediaValidationError("Saved video theme has no video file.");
    }
    let videoPositionSec: number | null = null;
    if (metaRaw !== null) {
      try {
        const meta = JSON.parse(metaRaw) as SavedThemeMeta;
        videoPositionSec = normalizeVideoPositionSec(meta?.videoPositionSec);
      } catch {
        videoPositionSec = null;
      }
    }
    const input: Extract<ApplyInput, { type: "video" }> = {
      type: "video",
      imagePath,
      videoPath,
      source: sourceMode,
      savedThemeId: id,
      savedThemeFingerprint,
      ...(parsed.background.provenance ? { provenance: parsed.background.provenance } : {}),
    };
    if (videoPositionSec != null && videoPositionSec > 0) {
      input.startAt = videoPositionSec;
    }
    return { input, videoPositionSec, themeId: id };
  }

  /**
   * Promote a previously saved theme into active (bumps generation).
   * Returns the new active manifest plus the resume position from theme meta
   * (video only; invalid/missing → null → start at 0).
   */
  async useSavedTheme(
    themeId: string,
  ): Promise<{ manifest: BackgroundManifest; videoPositionSec: number | null }> {
    return this.#withWriteLock(async () => {
      await this.init();
      const id = String(themeId ?? "").trim();
      if (!isSafeThemeId(id)) {
        throw new MediaValidationError("Invalid saved theme id.");
      }
      const bundled = this.#bundledThemeSpec(id);
      if (bundled) {
        const input: Extract<ApplyInput, { type: "image" }> = {
          type: "image",
          imagePath: bundled.imagePath,
          savedThemeId: id,
        };
        const effects = normalizeBackgroundEffects(bundled.effects);
        if (effects) input.effects = effects;
        const manifest = await this.commitImport(input);
        return { manifest, videoPositionSec: null };
      }
      const dir = await this.#resolveSavedThemeDir(id);
      if (!dir) {
        throw new MediaValidationError("Saved theme not found.");
      }
      const raw = await fs.readFile(path.join(dir, MANIFEST_NAME), "utf8");
      const parsed = JSON.parse(raw) as BackgroundManifest;
      if (!isManifest(parsed) || !parsed.background) {
        throw new MediaValidationError("Saved theme manifest is invalid.");
      }
      await this.#validateTree(dir, parsed);

      let videoPositionSec: number | null = null;
      if (parsed.background.type === "video") {
        try {
          const metaRaw = await fs.readFile(path.join(dir, SAVED_META_NAME), "utf8");
          const meta = JSON.parse(metaRaw) as SavedThemeMeta;
          videoPositionSec = normalizeVideoPositionSec(meta?.videoPositionSec);
        } catch {
          videoPositionSec = null;
        }
      }

      const previous = await this.readActiveManifest();
      const restored: BackgroundManifest = {
        schema: SCHEMA_ID,
        generation: previous.generation + 1,
        savedThemeId: id,
        background: { ...parsed.background },
        updatedAt: nowIso(),
      };

      const stagingDir = await this.#createStagingDir();
      try {
        await this.#writeJsonAtomic(
          path.join(stagingDir, MANIFEST_NAME),
          restored,
        );
        await this.#copyManagedBackgroundFiles(
          dir,
          stagingDir,
          restored.background!,
        );
      await this.#validateTree(stagingDir, restored);
      await this.#promoteStagingToActive(stagingDir);
      const manifest = await this.readActiveManifest();
      return { manifest, videoPositionSec };
      } finally {
        await rmrf(stagingDir);
      }
    });
  }

  /**
   * Check whether a saved theme is still bound to the given (or current) active
   * manifest without being fenced by replacement or relink.
   */
  /** Resolve the same unique playback owner without scanning the library per row. */
  async boundSavedThemeId(active: BackgroundManifest): Promise<string | null> {
    if (!active.background) return null;
    const latest = await this.#latestSave(active);
    if (latest === null) return null;
    const id = latest?.id ?? active.savedThemeId;
    return id && await this.isSavedThemeBoundToActive(id, active) ? id : null;
  }

  async isSavedThemeBoundToActive(
    themeId: string,
    activeManifest?: BackgroundManifest,
  ): Promise<boolean> {
    const id = String(themeId ?? "").trim();
    if (!isSafeThemeId(id)) return false;
    const active = activeManifest ?? (await this.readActiveManifest());
    if (!active.background) return false;
    if (this.#isBundledThemeId(id)) {
      return (await this.#latestSave(active)) === undefined && typeof active.savedThemeId === "string" &&
        active.savedThemeId.normalize("NFC").toLowerCase() === id.normalize("NFC").toLowerCase();
    }
    const dir = await this.#resolveSavedThemeDir(id);
    if (!dir) return false;
    try {
      const metaRaw = await fs.readFile(path.join(dir, SAVED_META_NAME), "utf8");
      const meta = JSON.parse(metaRaw) as SavedThemeMeta;
      if (!meta || typeof meta.name !== "string") return false;
      if (
        typeof meta.minActiveGeneration === "number" &&
        Number.isSafeInteger(meta.minActiveGeneration) &&
        active.generation < meta.minActiveGeneration
      ) {
        return false;
      }
      return await this.#isMetaBoundToActive(id, path.basename(dir), meta, active);
    } catch {
      return false;
    }
  }

  // Save-as does not advance the media generation. Match the manager's newest
  // non-fenced save, falling back to the applied id only when there is none.
  // undefined means there was no save. null means ownership is unknown:
  // allow the media operation but never guess an older playback owner.
  async #latestSave(active: BackgroundManifest): Promise<{ id: string; time: number } | undefined | null> {
    if (!active.background) return;
    let latest: { id: string; time: number } | undefined;
    let entries;
    try {
      entries = await fs.readdir(this.paths.savedDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      return null;
    }
    for (const entry of entries) {
      if (this.#isBundledThemeId(entry.name)) continue;
      if (!entry.isDirectory()) {
        if (entry.isSymbolicLink()) return null;
        continue;
      }
      const dir = path.join(this.paths.savedDir, entry.name);
      let meta: SavedThemeMeta;
      try {
        const file = path.join(dir, SAVED_META_NAME);
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024) return null;
        const parsed = JSON.parse(await fs.readFile(file, "utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        meta = parsed as SavedThemeMeta;
      } catch {
        return null;
      }
      if (
        typeof meta.name !== "string" ||
        (meta.type !== "image" && meta.type !== "video") ||
        (meta.id !== undefined && typeof meta.id !== "string") ||
        typeof meta.savedAt !== "string" ||
        (meta.savedGeneration !== undefined &&
          (!Number.isSafeInteger(meta.savedGeneration) || meta.savedGeneration < 0)) ||
        (meta.activeUpdatedAt !== undefined &&
          (typeof meta.activeUpdatedAt !== "string" || !Number.isFinite(Date.parse(meta.activeUpdatedAt)))) ||
        ((meta.savedGeneration === undefined) !== (meta.activeUpdatedAt === undefined)) ||
        (meta.minActiveGeneration !== undefined &&
          (!Number.isSafeInteger(meta.minActiveGeneration) || meta.minActiveGeneration < 0))
      ) {
        return null;
      }
      const time = Date.parse(meta.savedAt);
      if (!Number.isFinite(time)) return null;
      if (meta.savedGeneration !== active.generation || meta.activeUpdatedAt !== active.updatedAt ||
          (meta.minActiveGeneration ?? 0) > active.generation) continue;
      if (!latest || time > latest.time || (time === latest.time && entry.name < latest.id)) {
        latest = { id: entry.name, time };
      }
    }
    return latest;
  }

  async #isMetaBoundToActive(
    requestedId: string,
    dirId: string,
    meta: SavedThemeMeta,
    active: BackgroundManifest,
  ): Promise<boolean> {
    if (!active.background) return false;
    const latest = await this.#latestSave(active);
    if (latest === null) return false;
    if (latest) return latest.id === dirId;
    const norm = (value: string) => value.normalize("NFC").toLowerCase();
    const activeId = typeof active.savedThemeId === "string" ? norm(active.savedThemeId) : null;
    const boundByActiveId = activeId != null && (
      activeId === norm(dirId) ||
      (typeof meta.id === "string" && activeId === norm(meta.id) && norm(requestedId) === norm(meta.id))
    );
    return boundByActiveId;
  }

  async #isSavedThemeFencedOrMissing(
    themeId: string,
    activeGeneration: number,
  ): Promise<boolean> {
    const id = String(themeId ?? "").trim();
    if (!isSafeThemeId(id)) return true;
    const dir = await this.#resolveSavedThemeDir(id);
    if (!dir) return true;
    try {
      const metaRaw = await fs.readFile(path.join(dir, SAVED_META_NAME), "utf8");
      const meta = JSON.parse(metaRaw) as SavedThemeMeta;
      if (!meta || typeof meta.name !== "string") return true;
      return (
        typeof meta.minActiveGeneration === "number" &&
        Number.isSafeInteger(meta.minActiveGeneration) &&
        activeGeneration < meta.minActiveGeneration
      );
    } catch {
      return true;
    }
  }

  async #savedThemeFingerprint(
    dir: string,
    manifestRaw: string,
    manifest: BackgroundManifest,
    metaRaw: string | null,
    identities?: string[] | undefined,
  ): Promise<string> {
    const hash = crypto.createHash("sha256");
    hash.update(manifestRaw);
    hash.update("\n");
    let metaFence: number | null = null;
    let metaType: string | null = null;
    if (metaRaw !== null) {
      try {
        const meta = JSON.parse(metaRaw) as SavedThemeMeta;
        if (typeof meta?.minActiveGeneration === "number" && Number.isSafeInteger(meta.minActiveGeneration)) {
          metaFence = meta.minActiveGeneration;
        }
        if (typeof meta?.type === "string") metaType = meta.type;
      } catch {
        metaType = "invalid";
      }
    }
    hash.update(JSON.stringify({ metaFence, metaType }));
    // Library edits copy the entire tree. Compare validated media, not the
    // directory inode, so editing a sibling does not invalidate this input.
    hash.update(JSON.stringify(identities ?? await this.#validateTree(dir, manifest)));
    return hash.digest("hex");
  }

  /**
   * Resolve a saved theme directory by folder name (preferred) or legacy meta.id.
   */
  async #resolveSavedThemeDir(themeId: string): Promise<string | null> {
    // A legacy on-disk collision is never a user theme, even in a custom root.
    if (this.#isBundledThemeId(themeId)) return null;
    const direct = path.join(this.paths.savedDir, themeId);
    if (isPathInsideRoot(this.paths.savedDir, direct)) {
      try {
        await this.#assertSafeSavedThemeDir(direct);
        await fs.access(path.join(direct, MANIFEST_NAME));
        return direct;
      } catch {
        /* fall through to meta.id scan */
      }
    }
    // Legacy: meta.id may differ from directory name (encoding / old slugger).
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.paths.savedDir);
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (this.#isBundledThemeId(entry)) continue;
      const dir = path.join(this.paths.savedDir, entry);
      if (!isPathInsideRoot(this.paths.savedDir, dir)) continue;
      try {
        await this.#assertSafeSavedThemeDir(dir);
        const metaRaw = await fs.readFile(path.join(dir, SAVED_META_NAME), "utf8");
        const meta = JSON.parse(metaRaw) as SavedThemeMeta;
        if (meta && typeof meta.id === "string" && meta.id === themeId) {
          await fs.access(path.join(dir, MANIFEST_NAME));
          return dir;
        }
      } catch {
        /* skip */
      }
    }
    return null;
  }

  async #assertSafeSavedThemeDir(dir: string): Promise<void> {
    if (!isPathInsideRoot(this.paths.savedDir, dir)) {
      throw new MediaValidationError("Saved theme path escaped saved root.");
    }
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new MediaValidationError("Saved theme directory cannot be a link.");
    }
    const [realRoot, realDir] = await Promise.all([
      fs.realpath(this.paths.savedDir),
      fs.realpath(dir),
    ]);
    if (!isPathInsideRoot(realRoot, realDir)) {
      throw new MediaValidationError("Saved theme real path escaped saved root.");
    }
  }

  #bundledThemeSpec(themeId: string): BundledThemeSpec | null {
    return this.bundledThemes.find((spec) => spec.id === themeId) ?? null;
  }

  #isBundledThemeId(themeId: string): boolean {
    const key = themeId.normalize("NFC").toLowerCase();
    return key === BUNDLED_GALLERY_THEME_ID ||
      this.bundledThemes.some(spec => spec.id.normalize("NFC").toLowerCase() === key);
  }

  async #bundledThemeInfos(): Promise<SavedThemeInfo[]> {
    const out: SavedThemeInfo[] = [];
    for (const spec of this.bundledThemes) {
      try {
        const st = await fs.stat(spec.imagePath);
        if (!st.isFile() || st.size <= 0) continue;
        out.push({
          id: spec.id,
          name: spec.name,
          type: "image",
          path: spec.imagePath,
          savedAt: "",
          sourceMode: "managed",
          bundled: true,
        });
      } catch {
        /* shipped asset missing in this checkout / install */
      }
    }
    return out;
  }

  async #savedThemeUsage(): Promise<{ count: number; bytes: number }> {
    const themes = await this.listSavedThemes();
    let count = 0;
    let bytes = 0;
    for (const theme of themes) {
      if (theme.bundled || this.#isBundledThemeId(theme.id)) continue;
      count += 1;
      try {
        await this.#assertSafeSavedThemeDir(theme.path);
        const raw = await fs.readFile(
          path.join(theme.path, MANIFEST_NAME),
          "utf8",
        );
        const manifest = JSON.parse(raw) as BackgroundManifest;
        if (!isManifest(manifest) || !manifest.background) continue;
        const imagePath = resolveBackgroundImagePath(theme.path, manifest.background);
        const primaryPath =
          manifest.background.type === "video"
            ? resolveBackgroundVideoPath(theme.path, manifest.background)
            : imagePath;
        if (!imagePath || !primaryPath) continue;
        if (manifest.background.type === "video") {
          bytes += (await fs.stat(imagePath)).size;
        }
        if (!isLocalBackgroundSource(manifest.background)) {
          bytes += (await fs.stat(primaryPath)).size;
        }
      } catch {
        /* broken entries do not count as valid themes */
      }
    }
    return { count, bytes };
  }
}

export interface SavedThemeMeta {
  savedGeneration?: number;
  activeUpdatedAt?: string;
  /** Internal generation floor fencing stale active generations after replacement or relink. */
  minActiveGeneration?: number;
  id: string;
  name: string;
  type: "image" | "video";
  savedAt: string;
  provenance?: ThemeProvenance;
  /** Last known playback position in seconds (video themes only). */
  videoPositionSec?: number;
  /** ISO timestamp of the last videoPositionSec write. */
  videoPositionUpdatedAt?: string;
}

export interface SavedThemeInfo {
  id: string;
  name: string;
  type: "image" | "video";
  path: string;
  savedAt: string;
  /** Whether the primary media is referenced in place or copied into the store. */
  sourceMode?: "local" | "managed";
  provenance?: ThemeProvenance;
  /** Last known playback position in seconds (video themes only). */
  videoPositionSec?: number;
  /** Plugin-shipped theme that cannot be deleted. */
  bundled?: boolean;
}

/** Normalize a playback position for theme meta. Invalid → null (caller treats as 0). */
export function normalizeVideoPositionSec(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  // Cap absurd values so a corrupt meta cannot force huge seeks.
  if (n > 24 * 60 * 60) return null;
  // Millisecond-ish precision is enough for resume.
  return Math.round(n * 1000) / 1000;
}

/**
 * Stable ASCII folder id. Display name stays Unicode in theme.json;
 * Chinese (and other non-ASCII) must NOT appear in the id — useSavedTheme
 * and Windows path tooling previously rejected those with "Invalid theme id".
 */
function slugThemeId(_name: string): string {
  const stamp = Date.now().toString(36);
  const rand = crypto.randomUUID().replaceAll("-", "");
  return `theme-${stamp}-${rand}`.slice(0, 80);
}

function normalizeBundledThemes(value: unknown): BundledThemeSpec[] {
  if (!Array.isArray(value)) return [];
  const out: BundledThemeSpec[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Partial<BundledThemeSpec>;
    const id = String(raw.id ?? "").trim();
    const name = String(raw.name ?? "").trim();
    const imagePath = String(raw.imagePath ?? "").trim();
    if (!isSafeThemeId(id) || seen.has(id) || !name || name.length > 80 || !imagePath) {
      continue;
    }
    seen.add(id);
    const spec: BundledThemeSpec = { id, name, imagePath };
    const effects = normalizeBackgroundEffects(raw.effects);
    if (effects) spec.effects = effects;
    out.push(spec);
  }
  return out;
}

/** Path-segment safe theme id (no traversal). Allows legacy non-ASCII dirs. */
function isSafeThemeId(id: string): boolean {
  if (!id || id.length > 120) return false;
  if (id === "." || id === ".." || id.includes("\0")) return false;
  if (id.includes("/") || id.includes("\\")) return false;
  // Windows reserved device names
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) return false;
  return true;
}
