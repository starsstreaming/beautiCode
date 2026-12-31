import {
  buildHostApplyPayload, isLocalBackgroundSource, resolveBackgroundImagePath,
  type ApplyResult, type BackgroundStore, type MediaServerController,
} from "@beauticode/core";
import type { DshHostApplier } from "./bridge.js";
import type { SessionDisplay } from "./session-display.js";

export async function restoreBackground(ctx: {
  host: DshHostApplier;
  store: BackgroundStore;
  media: MediaServerController;
  display: SessionDisplay;
  activeTheme: { id: string; generation: number } | null;
  verifyDeadlineMs: number;
  unbind: () => void;
}): Promise<ApplyResult> {
  let stagedImage = null;
  let stagedVideo = null;
  try {
    const manifest = await ctx.store.readActiveManifest();
    let resumeAt: number | null = null;
    if (manifest.background?.type === "video") {
      try {
        const position = await ctx.host.getPlaybackPosition();
        if (position.ok && position.hasVideo && Number.isFinite(position.currentTime)) {
          resumeAt = Math.max(0, position.currentTime);
        }
      } catch {
        /* Fall back to the bound saved theme below. */
      }
      if (resumeAt == null && ctx.activeTheme?.generation === manifest.generation) {
        resumeAt = await ctx.store.getSavedThemeVideoPosition(ctx.activeTheme.id);
      }
    }
    if (manifest.background) {
      const imagePath = resolveBackgroundImagePath(
        ctx.store.paths.activeDir,
        manifest.background,
      );
      if (!imagePath) throw new Error("Background has no image source.");
      stagedImage = await ctx.media.stage(imagePath, {
        validation:
          manifest.background.type === "image" && isLocalBackgroundSource(manifest.background)
            ? "fast"
            : "full",
      });
      if (manifest.background.type === "video") {
        const runtimeVideoPath = await ctx.store.prepareRuntimeVideo(manifest);
        if (!runtimeVideoPath) {
          throw new Error("DSH video reapply requires a detached runtime copy.");
        }
        stagedVideo = await ctx.media.stage(runtimeVideoPath, {
          validation: isLocalBackgroundSource(manifest.background) ? "fast" : "full",
        });
      }
    }
    const staged = { image: stagedImage, video: stagedVideo };
    const payload = await buildHostApplyPayload(
      ctx.store,
      manifest,
      staged,
      "",
      undefined,
      { includeImageDataUrl: false },
    );
    if (payload.video && resumeAt != null) payload.video.startAt = resumeAt;
    await ctx.host.apply(payload);
    const verify = await ctx.host.verify(
      {
        generation: manifest.generation,
        media: manifest.background?.type ?? "clear",
      },
      { deadlineMs: ctx.verifyDeadlineMs },
    );
    if (verify.status !== "pass") {
      await ctx.media.abort(stagedVideo);
      await ctx.media.abort(stagedImage);
      stagedVideo = null;
      stagedImage = null;
      return {
        ok: false,
        error: `Live verify did not pass (${verify.status}): ${verify.reason}`,
        rolledBack: false,
      };
    }
    await ctx.media.commit(staged);
    stagedVideo = null;
    stagedImage = null;
    if (!manifest.background) {
      ctx.display.fishMode = false;
      ctx.unbind();
    } else if (ctx.display.fishMode) {
      await ctx.host.setFishMode(true).catch(() => null);
    }
    await ctx.host.setMuted(ctx.display.videoMuted).catch(() => null);
    await ctx.host.setBackgroundTone(ctx.display.backgroundTone).catch(() => null);
    return {
      ok: true,
      generation: manifest.generation,
      mode: manifest.background?.type ?? "clear",
    };
  } catch (error) {
    await ctx.media.abort(stagedVideo);
    await ctx.media.abort(stagedImage);
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      rolledBack: false,
    };
  }
}
