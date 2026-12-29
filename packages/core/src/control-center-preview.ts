// Injected in the control center's shared renderer scope.
export const PREVIEW_SCRIPT = `async function readPreviewFileAsThumbnail(previewInput) {
  const file = previewInput.files && previewInput.files[0];
  if (!file) return null;
  const blobUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error("decode-failed"));
      node.src = blobUrl;
    });
    const maxW = 360, maxH = 225;
    const scale = Math.min(1, maxW / (img.naturalWidth || maxW), maxH / (img.naturalHeight || maxH));
    const w = Math.max(1, Math.round((img.naturalWidth || maxW) * scale));
    const h = Math.max(1, Math.round((img.naturalHeight || maxH) * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", 0.78);
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(blobUrl);
    previewInput.value = "";
  }
}

function enqueuePreview(theme, imgEl) {
  const key = previewCacheKey(theme);
  const cached = getThumbCache(key);
  if (cached) {
    imgEl.src = cached;
    imgEl.hidden = false;
    return;
  }
  const existingFlight = inFlightPreviews.get(key);
  if (existingFlight) {
    existingFlight.targets.add(imgEl);
    return;
  }
  if (CFG.transport === "fetch") {
    const epoch = previewEpoch;
    const controller = new AbortController();
    activeFetchAborters.add(controller);
    const targets = new Set([imgEl]);
    const transportFetch = (window.__beauticodeTransport && window.__beauticodeTransport.fetch) || fetch;
    const previewUrl = CFG.previewBaseUrl + "?host=" + encodeURIComponent(theme.host) + "&id=" + encodeURIComponent(theme.id);
    const promise = transportFetch(previewUrl, {
      method: "GET",
      headers: transportHeaders(),
      credentials: "same-origin",
      mode: "same-origin",
      signal: controller.signal,
    }).then((r) => (r.ok ? r.blob() : null)).then((blob) => {
      if (!blob) return;
      if (disposed || epoch !== previewEpoch) return;
      const objUrl = URL.createObjectURL(blob);
      if (disposed || epoch !== previewEpoch) {
        revokeIfBlob(objUrl);
        return;
      }
      setThumbCache(key, objUrl);
      for (const target of targets) {
        if (target.isConnected) {
          target.src = objUrl;
          target.hidden = false;
        }
      }
    }).catch(() => {}).finally(() => {
      activeFetchAborters.delete(controller);
      if (inFlightPreviews.get(key)?.promise === promise) inFlightPreviews.delete(key);
    });
    inFlightPreviews.set(key, { promise, targets, controller });
    return;
  }
  const targets = new Set([imgEl]);
  const controller = new AbortController();
  inFlightPreviews.set(key, { promise: null, targets, controller });
  previewQueue.push({ theme, key, targets, epoch: previewEpoch, signal: controller.signal });
  void drainPreviewQueue();
}

async function drainPreviewQueue() {
  if (previewBusy || disposed || root.hidden) return;
  previewBusy = true;
  try {
    while (previewQueue.length && !disposed && !root.hidden) {
      const job = previewQueue.shift();
      let delivery = null;
      if (!job) continue;
      try {
        if (job.epoch !== previewEpoch) continue;
        const liveTargets = [...job.targets].filter((el) => el.isConnected);
        if (!liveTargets.length) continue;
        const existing = getThumbCache(job.key);
        if (existing) {
          for (const el of liveTargets) {
            el.src = existing;
            el.hidden = false;
          }
          continue;
        }
        const deliveryId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
        delivery = previewInput.cloneNode(false);
        delivery.id = "beauticode-cc-preview-" + deliveryId;
        delivery.hidden = true;
        document.body.appendChild(delivery);
        activePreviewInput = delivery;
        const res = await callRpc("preview", { host: job.theme.host, themeId: job.theme.id, deliveryId }, 12000, job.signal);
        if (disposed || job.epoch !== previewEpoch) continue;
        let url = null;
        if (res?.mode === "data-url" && typeof res.dataUrl === "string") {
          url = res.dataUrl;
        } else if (res?.mode === "file-input") {
          url = await readPreviewFileAsThumbnail(delivery);
        }
        if (url) {
          if (disposed || job.epoch !== previewEpoch) {
            revokeIfBlob(url);
            continue;
          }
          setThumbCache(job.key, url);
          for (const el of job.targets) {
            if (el.isConnected) {
              el.src = url;
              el.hidden = false;
            }
          }
        }
      } catch { /* fallback badge remains visible */ }
      finally {
        delivery?.remove();
        if (activePreviewInput === delivery) activePreviewInput = null;
        if (inFlightPreviews.get(job.key)?.targets === job.targets) inFlightPreviews.delete(job.key);
      }
    }
  } finally {
    previewBusy = false;
    if (previewQueue.length && !disposed && !root.hidden) {
      void drainPreviewQueue();
    }
  }
}

function formatBytes(n) {
  const num = Number(n) || 0;
  if (num <= 0) return "";
  if (num < 1024 * 1024) return Math.max(1, Math.round(num / 1024)) + " KB";
  return (num / (1024 * 1024)).toFixed(1) + " MB";
}

function filteredThemes() {
  const q = state.query.trim().toLowerCase();
  return state.themes.filter((item) => {
    if (state.missingHost && item.host !== state.missingHost) return false;
    if (state.filter === "image" && item.type !== "image") return false;
    if (state.filter === "video" && item.type !== "video") return false;
    if (state.filter === "favorite" && !item.favorite) return false;
    if (state.filter === "missing" && !item.missing) return false;
    if (q) {
      const hay = [item.name, item.hostLabel, item.fileHint || "", ...(item.tags || [])].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function cancelInFlightPreviews() {
  previewEpoch += 1;
  activePreviewInput?.remove();
  activePreviewInput = null;
  previewQueue.length = 0;
  for (const flight of inFlightPreviews.values()) {
    try { flight.controller?.abort(); } catch {}
  }
  inFlightPreviews.clear();
}

`;
