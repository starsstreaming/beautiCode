import { existsSync } from "node:fs";

// The aggregate ships the same prebuilt core used by the desktop runner.
const packed = new URL("../runtime/desktop/packages/core/dist/index.js", import.meta.url);
const core = await import(existsSync(packed) ? packed : new URL("../../core/dist/index.js", import.meta.url));
export const {
  BackgroundStore, acquireFileLock, SCHEMA_ID, MANIFEST_NAME, SAVED_META_NAME, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, DEFAULT_VIDEO_BASENAME,
  MediaValidationError,
  BUNDLED_GALLERY_THEME_ID, assertSafeBasename, bundledGalleryThemeSpec, hostDataRoot, isManifest,
  isPathInsideRoot, managedPrimaryFile, mutateLibrary, normalizeBackgroundEffects, normalizeVideoPositionSec,
  resolveBackgroundImagePath, resolveBackgroundVideoPath, validateImageFile, validateVideoFile,
} = core;
