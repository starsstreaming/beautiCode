/* Private state belongs to this module; callers receive operations and read-only views. */
(({ stage, getHandoff, isCurrent, isDocHidden, lifecycle, controls, revoke }) => {
    // Standalone renderer payloads share this policy (checked by smart-energy.test.js).
    function bindSmartEnergy(video, resume = () => video.play(), pendingStart, onUserPause, onPolicyPause) {
      if (document.documentElement?.getAttribute?.("data-bc-smart-energy") === "off") return;
      let disposed = false, away = false, battery, pausedHere = false;
      let retry, attempts = 0, resuming = false;
      // Media events arrive asynchronously. A pause we queued while hidden
      // can still arrive after play() starts, before a user's own pause.
      let policyPauses = 0, cancelled = false;
      function onPause() {
        if (policyPauses > 0) { policyPauses--; return; }
        if (away || document.hidden || document.visibilityState === "hidden") return;
        cancelled = true;
        pausedHere = false;
        attempts = 0;
        if (retry) clearTimeout(retry);
        retry = null;
        onUserPause?.();
      }
      function interrupted() {
        resuming = false;
        if (disposed || cancelled || !video.paused || video.error || video.ended) return;
        pausedHere = true;
        if (!retry && attempts < 2) {
          attempts++;
          retry = setTimeout(() => { retry = null; sync(); }, 500 * attempts);
        }
      }
      function sync() {
        if (disposed || video.isConnected === false) return;
        const low = battery?.charging === false && battery.level <= 0.2;
        if (away || document.hidden || document.visibilityState === "hidden" || low) {
          if (!video.paused && !video.ended) {
            pausedHere = true;
            policyPauses++;
            onPolicyPause?.();
            video.pause();
          }
        } else if ((pausedHere || (!cancelled && pendingStart?.())) && !resuming) {
          pausedHere = false;
          if (video.paused && !video.ended && !video.error) {
            cancelled = false;
            resuming = true;
            try {
              Promise.resolve(resume()).then(() => {
                resuming = false;
                attempts = 0;
                if (pausedHere) sync();
              }, interrupted);
            } catch { interrupted(); }
          }
        }
      }
      function onPlay() {
        cancelled = false;
        sync();
      }
      const hide = () => { away = true; sync(); };
      const show = () => { away = false; sync(); };
      const view = document.defaultView;
      view?.addEventListener("pagehide", hide);
      view?.addEventListener("pageshow", show);
      document.addEventListener?.("visibilitychange", sync);
      video.addEventListener("play", onPlay);
      video.addEventListener("pause", onPause);
      sync();
      try {
        globalThis.navigator?.getBattery?.().then(manager => {
          if (disposed) return;
          battery = manager;
          battery.addEventListener("chargingchange", sync);
          battery.addEventListener("levelchange", sync);
          sync();
        }).catch(() => {});
      } catch {}
      return () => {
        if (disposed) return;
        disposed = true;
        if (retry) clearTimeout(retry);
        view?.removeEventListener("pagehide", hide);
        view?.removeEventListener("pageshow", show);
        document.removeEventListener?.("visibilitychange", sync);
        video.removeEventListener("play", onPlay);
        video.removeEventListener("pause", onPause);
        battery?.removeEventListener?.("chargingchange", sync);
        battery?.removeEventListener?.("levelchange", sync);
      };
    }
    const handoff = getHandoff();
    // Keep at most one handed-off previous video; purge every other child
    // except the poster img we manage separately. Two playable nodes
    // alternate frames and posters (Dream Skin 7a3b2ec).
    const keepVideo = handoff?.video && handoff.video.parentElement === stage
        ? handoff.video
        : null;
    if (keepVideo && !handoff.stopEnergy) handoff.stopEnergy = bindSmartEnergy(keepVideo);
    for (const child of [...(stage.children || [])]) {
        if (child === keepVideo)
            continue;
        if (child.tagName === "IMG")
            continue;
        const staleSrc = typeof child.src === "string" ? child.src : "";
        try {
            child.pause?.();
        }
        catch (_) { }
        try {
            child.removeAttribute?.("src");
            child.removeAttribute?.("poster");
            child.load?.();
        }
        catch (_) { }
        try {
            child.remove?.();
        }
        catch (_) { }
        if (staleSrc.startsWith("blob:"))
            revoke(staleSrc);
    }
    const video = document.createElement("video");
    // Create muted for autoplay policy; applyMuteState() runs after play paths.
    video.setAttribute("muted", "");
    video.setAttribute("autoplay", "");
    video.setAttribute("loop", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("aria-hidden", "true");
    video.muted = true;
    video.defaultMuted = true;
    video.autoplay = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = "auto";
    // Pending replacement stays opacity 0; CSS + handoff keep prior frame.
    // data-bc-media="video" stays set during handoff — inline opacity blocks
    // the CSS rule from exposing this node (or its poster) early.
    video.style.opacity = "0";
    // Do NOT set video.poster when a separate <img> poster is on the stage.
    // Dual posters are the classic image/video alternate flash. The img covers
    // the gap; markReady strips any residual poster attr anyway.
    const onReady = () => {
        if (!isCurrent())
            return;
        lifecycle.markReady();
    };
    const onError = (ev) => {
        // Detached / superseded videos must never fail the newer generation.
        if (!isCurrent())
            return;
        const err = ev?.error || video.error || null;
        // A playable handoff covers the old frame; it does not make the new
        // source decodable. Chromium can also deliver a pause for this error,
        // so waiting for a play retry can permanently hide the failure.
        if (video.error?.code === 3 || video.error?.code === 4) {
            lifecycle.markFailed(err);
            return;
        }
        if (lifecycle.isTransientVideoError(err, video) && lifecycle.retryTransientVideo()) {
            return;
        }
        // If handoff still covers, stay pending rather than hard-fail to image.
        if (getHandoff()?.ready) {
            lifecycle.setPending(true);
            lifecycle.retryTransientVideo();
            return;
        }
        lifecycle.markFailed(err);
    };
    const onStalled = () => {
        if (!isCurrent() || lifecycle.failed || lifecycle.userPaused)
            return;
        lifecycle.setPending(true);
        lifecycle.retryTransientVideo();
    };
    const onAbort = () => {
        if (!isCurrent() || lifecycle.failed || lifecycle.userPaused)
            return;
        // Abort during source swap is normal — never hard-fail.
        lifecycle.setPending(true);
        lifecycle.retryTransientVideo();
    };
    const onEmptied = () => {
        if (!isCurrent() || lifecycle.failed || lifecycle.userPaused || !video.src)
            return;
        lifecycle.setPending(true);
        lifecycle.retryTransientVideo();
    };
    const onEnded = () => {
        if (!isCurrent() || lifecycle.failed || lifecycle.userPaused || isDocHidden())
            return;
        try {
            video.currentTime = 0;
        }
        catch (_) { }
        Promise.resolve(video.play?.())
            .then(() => {
            if (isCurrent() && !lifecycle.userPaused) {
                lifecycle.setPending(false);
                if (!lifecycle.ready)
                    lifecycle.markReady();
            }
        })
            .catch(() => {
            if (!isCurrent() || lifecycle.userPaused)
                return;
            lifecycle.setPending(true);
            lifecycle.retryTransientVideo();
        });
    };
    const onPlay = () => {
        if (!isCurrent() || lifecycle.failed)
            return;
        if (lifecycle.userPaused)
            lifecycle.clearUserPaused?.();
    };
    const onTimeUpdate = () => {
        if (!isCurrent() || lifecycle.failed)
            return;
        lifecycle.progress(Number(video.currentTime));
    };
    const onLoadedMetadata = () => {
        if (!isCurrent() || lifecycle.failed)
            return;
        try {
            controls.applyPendingStartAt(video);
        }
        catch (_) { }
    };
    const handlers = {
        loadeddata: onReady,
        canplay: onReady,
        playing: onReady,
        play: onPlay,
        loadedmetadata: onLoadedMetadata,
        error: onError,
        stalled: onStalled,
        abort: onAbort,
        emptied: onEmptied,
        ended: onEnded,
        timeupdate: onTimeUpdate,
    };
    for (const [evt, fn] of Object.entries(handlers)) {
        video.addEventListener(evt, fn);
    }
    stage.appendChild(video);
    // Hidden-shell startup can suspend before the first play event, so the
    // energy policy never acquired a pause. Recover only that pending startup.
    const pendingStart = () => lifecycle.pending && !lifecycle.ready && !lifecycle.failed && !lifecycle.userPaused;
    const onUserPause = () => {
        if (!isCurrent() || lifecycle.failed)
            return;
        lifecycle.markUserPaused?.();
    };
    const stopEnergy = bindSmartEnergy(video, lifecycle.onVisibility, pendingStart, onUserPause, lifecycle.pauseForPolicy);
    const onReveal = () => { if (pendingStart() && !isDocHidden()) lifecycle.onVisibility(); };
    const onNoEnergyPause = () => { if (!isDocHidden()) onUserPause(); };
    if (!stopEnergy) {
        document.addEventListener?.("visibilitychange", onReveal);
        video.addEventListener("pause", onNoEnergyPause);
    }
    return { video, dispose() {
            stopEnergy?.();
            if (!stopEnergy) {
                document.removeEventListener?.("visibilitychange", onReveal);
                video.removeEventListener("pause", onNoEnergyPause);
            }
            for (const [event, handler] of Object.entries(handlers))
                video.removeEventListener(event, handler);
        } };
})
