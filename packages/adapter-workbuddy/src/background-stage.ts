/** Re-resolve on every use: SPA remounts can detach the previous stage. */
export function ensureBackgroundStage(doc: Document): HTMLElement {
  let stage = doc.getElementById("beauticode-bg-stage");
  if (stage?.isConnected) return stage;
  stage = doc.createElement("div");
  stage.id = "beauticode-bg-stage";
  stage.setAttribute("data-bc-injected", "beauticode-workbuddy-bg");
  stage.style.cssText = "position:fixed;inset:0;z-index:0;overflow:hidden;pointer-events:none;background-color:#101114";
  doc.documentElement.insertBefore(stage, doc.body);
  return stage;
}

/** Default, restored and gallery wallpapers enter the stage at different points in their load cycle. */
export function observeWallpaperReadiness(stage: HTMLElement): MutationObserver {
  const refresh = () => {
    for (const media of stage.querySelectorAll<HTMLImageElement | HTMLVideoElement>(":scope > img.bc-media, :scope > video.bc-media")) {
      const ready = media instanceof HTMLImageElement
        ? media.complete && media.naturalWidth > 0
        : !media.error && media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && media.videoWidth > 0;
      media.toggleAttribute("data-bc-wallpaper-ready", ready);
    }
  };
  // Media load/error events do not bubble. Capture them on this stage only.
  for (const event of ["load", "loadeddata", "error", "emptied"]) stage.addEventListener(event, refresh, true);
  // Gallery media may have already fired its load event before being appended.
  const observer = new MutationObserver(refresh);
  observer.observe(stage, { childList: true });
  refresh();
  return Object.assign(observer, {
    dispose() {
      observer.disconnect();
      for (const event of ["load", "loadeddata", "error", "emptied"]) stage.removeEventListener(event, refresh, true);
    },
  });
}
