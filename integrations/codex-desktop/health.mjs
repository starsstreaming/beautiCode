import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { codexAutostartPath, createCodexRunKeyAdapter, createCodexTaskAdapter, isOwnedCodexAutostart } from "./task-wiring.mjs";
import { linuxArgv } from "./guardian-lock.mjs";
import { isCodexGuardianCommand, parseCodexLockOwner, processCommandLine } from "./lifecycle.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const localBase = () => process.env.LOCALAPPDATA || (process.platform === "linux"
  ? (process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME) ? process.env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share"))
  : path.join(os.homedir(), "AppData", "Local"));
const base = () => path.join(localBase(), "beautiCode");
const launcherName = () => (process.platform === "linux" ? "launcher.sh" : "launcher.ps1");

export function classifyEntry(node) {
  if (!node?.exists) return "not-mounted";
  return ((node.inViewport && node.hitTest) || node.scrolledInVisibleSidebar === true) ? "visible" : "offscreen";
}

function actionFor(result) {
  if (result.installation !== "ready" || result.guardian !== "running") return "inspect-guardian";
  if (result.host === "unknown") return "inspect-guardian";
  if (result.host === "closed") return "wait-for-launch";
  if (result.host === "running" && result.cdp === "missing") return "manual-restart-available";
  return "none";
}

export async function probeCodexHealth(deps, timeoutMs = 16_000) {
  const result = {
    installation: "incomplete", taskOwned: false, runKeyOwned: false,
    guardian: "unknown", host: "unknown", cdp: "unknown",
    entry: "not-checked", primaryPages: 0, action: "none",
  };
  const deadline = Date.now() + timeoutMs;
  async function stage(name, read) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, reason: `probe-timeout:${name}` };
    let timer;
    try {
      const value = await Promise.race([
        Promise.resolve().then(read),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error("timeout")), remaining); }),
      ]);
      return { ok: true, value };
    } catch (error) {
      return { ok: false, reason: error?.message === "timeout" ? `probe-timeout:${name}` : `probe-failed:${name}` };
    } finally { clearTimeout(timer); }
  }
  const [installation, guardian, host] = await Promise.all([
    stage("installation", deps.installation),
    stage("guardian", deps.guardian),
    stage("host", deps.host),
  ]);
  if (installation.ok) {
    result.taskOwned = installation.value?.taskOwned === true;
    result.runKeyOwned = installation.value?.runKeyOwned === true;
    const startupOwned = result.taskOwned || result.runKeyOwned;
    result.installation = installation.value?.runtimeReady && startupOwned ? "ready" : installation.value?.runtimeReady ? "incomplete" : "missing";
  }
  if (guardian.ok) result.guardian = guardian.value;
  if (host.ok && Array.isArray(host.value)) {
    result.host = host.value.length === 0 ? "closed" : host.value.length === 1 ? "running" : "ambiguous";
  }
  result.reason = [installation, guardian, host].find((value) => !value.ok)?.reason;
  if (!result.reason && result.host === "running") {
    const cdp = await stage("cdp", () => deps.cdp(host.value[0]));
    if (!cdp.ok) result.reason = cdp.reason;
    else {
      result.cdp = cdp.value?.state ?? "unknown";
      result.primaryPages = Number.isInteger(cdp.value?.primaryPages) ? cdp.value.primaryPages : 0;
      if (result.cdp === "connected") {
        const entry = await stage("entry", () => deps.entry(cdp.value));
        if (entry.ok) {
          if (entry.value && typeof entry.value === "object") {
            result.entry = entry.value.entry ?? "not-checked";
            for (const key of ["anchor", "style", "stage", "selected", "media", "mediaVisible", "occluded", "opaqueSelectors", "unverifiable"]) {
              if (key in entry.value) result[key] = entry.value[key];
            }
          } else {
            result.entry = entry.value;
          }
        }
        else result.reason = entry.reason;
      }
    }
  }
  result.action = actionFor(result);
  return { ...result };
}

function adapterFile() {
  const vendor = path.join(here, "vendor", "adapter-codex", "index.js");
  return fs.existsSync(vendor) ? vendor : path.join(here, "../../packages/adapter-codex/dist/index.js");
}

export function isCodexRuntimeReady(baseRoot) {
  const home = path.join(baseRoot, "codex-plugin");
  const runtimeHome = home;
  if (!fs.existsSync(path.join(home, "codex-watchdog.mjs")) ||
      !fs.existsSync(path.join(runtimeHome, launcherName()))) return false;
  try {
    const pointer = JSON.parse(fs.readFileSync(path.join(runtimeHome, "current.json"), "utf8"));
    if (pointer.schema !== "beauticode.runtime/v1" || pointer.host !== "codex-plugin" ||
        !/^[A-Za-z0-9._-]+$/.test(pointer.version) || pointer.entrypoint !== "codex-watchdog.mjs") return false;
    return fs.existsSync(path.join(runtimeHome, "versions", pointer.version, pointer.entrypoint));
  } catch { return false; }
}

async function installed() {
  const home = path.join(base(), "codex-plugin");
  const runtimeReady = isCodexRuntimeReady(base());
  if (process.platform === "linux") {
    // The XDG autostart entry plays the scheduled task's role on Linux.
    let taskOwned = false;
    try { taskOwned = isOwnedCodexAutostart(await fsp.readFile(codexAutostartPath(), "utf8"), path.join(home, "launcher.sh")); }
    catch { /* missing autostart is not ownership */ }
    return { runtimeReady, taskOwned, runKeyOwned: false };
  }
  if (process.platform !== "win32") return { runtimeReady: false, taskOwned: false, runKeyOwned: false };
  const starter = path.join(home, "start-watch.ps1");
  const task = createCodexTaskAdapter(starter);
  let runKeyOwned = false;
  try { runKeyOwned = await createCodexRunKeyAdapter(starter).read() !== null; }
  catch { /* Unowned or unreadable startup wiring cannot establish readiness. */ }
  try {
    if (!(await task.read())) return { runtimeReady, taskOwned: false, runKeyOwned };
    await task.assertOwned();
    return { runtimeReady, taskOwned: true, runKeyOwned };
  } catch { return { runtimeReady, taskOwned: false, runKeyOwned }; }
}

async function guardianState() {
  const lock = path.join(base(), "hosts", "codex", "guardian.lock");
  let raw;
  try { raw = await fsp.readFile(lock, "utf8"); }
  catch (error) { return error?.code === "ENOENT" ? "stopped" : "unknown"; }
  const owner = parseCodexLockOwner(raw);
  if (!owner) return "unknown";
  // /proc already supplies exact argument boundaries, including literal quotes.
  const argv = process.platform === "linux" ? linuxArgv(owner.pid) : undefined;
  const command = argv ? argv.join(" ") : processCommandLine(owner.pid);
  if (!command) return "unknown";
  return isCodexGuardianCommand(command, [
    path.join(base(), "codex-plugin"),
    path.join(base(), "runtime", "codex-plugin"),
  ], { argv, platform: process.platform })
    ? "running"
    : "unknown";
}

export const PRESENTATION_EXPRESSION = `(() => {
  const isVis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return false;
    if (getComputedStyle(el).visibility !== 'visible') return false;
    for (let p = el; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.display === 'none' || Number(s.opacity) === 0 || s.contentVisibility === 'hidden') return false;
    }
    return true;
  };
  const isOwnOverlay = (el) => Boolean(
    el && el.closest && (el.closest('[data-bc-ui="true"]') || el.closest('[data-bc-ui]') || el.closest('#beauticode-console-pop'))
  );
  const isClipping = (v) => v === 'hidden' || v === 'clip' || v === 'scroll' || v === 'auto';
  const isScrollableY = (v) => v === 'auto' || v === 'scroll';
  const paddingBox = (el) => {
    const r = el.getBoundingClientRect();
    const w = el.clientWidth > 0 ? el.clientWidth : r.width;
    const h = el.clientHeight > 0 ? el.clientHeight : r.height;
    return {
      left: r.left + (el.clientLeft || 0),
      top: r.top + (el.clientTop || 0),
      right: r.left + (el.clientLeft || 0) + w,
      bottom: r.top + (el.clientTop || 0) + h,
    };
  };
  const visibleClipOf = (el, initialBox) => {
    const box = {
      left: Math.max(0, initialBox.left),
      top: Math.max(0, initialBox.top),
      right: Math.min(innerWidth, initialBox.right),
      bottom: Math.min(innerHeight, initialBox.bottom),
    };
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const ps = getComputedStyle(p);
      const cb = paddingBox(p);
      if (isClipping(ps.overflowX)) {
        box.left = Math.max(box.left, cb.left);
        box.right = Math.min(box.right, cb.right);
      }
      if (isClipping(ps.overflowY)) {
        box.top = Math.max(box.top, cb.top);
        box.bottom = Math.min(box.bottom, cb.bottom);
      }
    }
    return box;
  };
  const hitFront = (x, y) => {
    const stack = typeof document.elementsFromPoint === 'function'
      ? document.elementsFromPoint(x, y)
      : [document.elementFromPoint(x, y)].filter(Boolean);
    return stack.find((el) => !isOwnOverlay(el)) ?? stack[0] ?? null;
  };
  const alpha = (value) => {
    if (value === 'transparent') return 0;
    const slash = value.match(/\\/\\s*([\\d.]+)(%)?\\s*\\)$/);
    if (slash) return Number(slash[1]) / (slash[2] ? 100 : 1);
    const legacy = value.match(/^rgba?\\(([^)]+)\\)$/);
    if (legacy) {
      const p = legacy[1].split(',').map((x) => x.trim());
      return p.length === 4 ? parseFloat(p[3]) / (p[3].endsWith('%') ? 100 : 1) : 1;
    }
    return /^(?:color|hsl|hsla|lab|lch|oklab|oklch)\\(/.test(value) ? 1 : null;
  };
  const leftPanel = [...document.querySelectorAll('aside.app-shell-left-panel')].find((el) => {
    return isVis(el) && !el.closest('[aria-hidden="true"], [inert]');
  });
  const node = document.getElementById('beauticode-console');
  let entryProbe = { exists: false };
  if (node) {
    const rect = node.getBoundingClientRect();
    let ancestorVisible = rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility === 'visible';
    for (let p = node; p && ancestorVisible; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.display === 'none' || Number(s.opacity) === 0 || s.contentVisibility === 'hidden') ancestorVisible = false;
    }
    const vis = ancestorVisible ? visibleClipOf(node, rect) : { left: 0, top: 0, right: 0, bottom: 0 };
    const inViewport = ancestorVisible && vis.right > vis.left && vis.bottom > vis.top;
    const front = inViewport ? hitFront((vis.left + vis.right) / 2, (vis.top + vis.bottom) / 2) : null;
    const hitTest = Boolean(front && (front === node || node.contains(front)));
    let scrolledInVisibleSidebar = false;
    const sidebarRoot = leftPanel && leftPanel.contains(node)
      ? leftPanel
      : (node.closest ? node.closest('aside, nav') : null);
    if (ancestorVisible && !inViewport && sidebarRoot && isVis(sidebarRoot)) {
      let scrollEl = null;
      let permanentlyClipped = false;
      for (let p = node.parentElement; p; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (isScrollableY(ps.overflowY) && p.scrollHeight > p.clientHeight + 1 && p.clientHeight > 0 && p.clientWidth > 0) {
          scrollEl = p;
          break;
        }
        const cb = paddingBox(p);
        if (isClipping(ps.overflowY) && (rect.bottom <= cb.top || rect.top >= cb.bottom)) {
          permanentlyClipped = true;
          break;
        }
        if (isClipping(ps.overflowX) && (rect.right <= cb.left || rect.left >= cb.right)) {
          permanentlyClipped = true;
          break;
        }
        if (p === sidebarRoot) break;
      }
      if (scrollEl && !permanentlyClipped) {
        const sb = paddingBox(scrollEl);
        const scrollVis = visibleClipOf(scrollEl, sb);
        if (scrollVis.right > scrollVis.left + 1 && scrollVis.bottom > scrollVis.top + 1) {
          const hLeft = Math.max(rect.left, scrollVis.left);
          const hRight = Math.min(rect.right, scrollVis.right);
          const horizontallyReachable = hRight - hLeft >= Math.min(rect.width, 8) && hRight > hLeft;
          const nodeTopInScroll = (rect.top - sb.top) + scrollEl.scrollTop;
          const nodeBottomInScroll = (rect.bottom - sb.top) + scrollEl.scrollTop;
          const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
          const minSt = sb.top + nodeTopInScroll - scrollVis.bottom;
          const maxSt = sb.top + nodeBottomInScroll - scrollVis.top;
          const verticallyReachable = maxSt > 0 && minSt < maxScrollTop && minSt < maxSt;
          if (horizontallyReachable && verticallyReachable) {
            const nodeCenterInScroll = (nodeTopInScroll + nodeBottomInScroll) / 2;
            const targetSt = Math.min(
              maxScrollTop,
              Math.max(0, sb.top + nodeCenterInScroll - (scrollVis.top + scrollVis.bottom) / 2),
            );
            const tx = (hLeft + hRight) / 2;
            const ty = Math.min(
              scrollVis.bottom - 1,
              Math.max(scrollVis.top + 1, sb.top + nodeCenterInScroll - targetSt),
            );
            const targetFront = hitFront(tx, ty);
            if (targetFront && (targetFront === scrollEl || scrollEl.contains(targetFront))) {
              scrolledInVisibleSidebar = true;
            }
          }
        }
      }
    }
    entryProbe = {
      exists: true,
      inViewport,
      hitTest,
      scrolledInVisibleSidebar,
    };
  }
  const hasDestAnchor = Boolean(leftPanel && [...leftPanel.querySelectorAll('[data-sidebar-destination]')].some((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  }));
  const hasExploreAnchor = [...document.querySelectorAll('button, a, [role="button"]')].some((el) => {
    if (node && node.contains(el)) return false;
    const t = String(el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (t !== '探索' && t !== 'Explore') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.left < 120 && (r.width <= 120 || el.classList.contains('sidebar-item'));
  });
  const stage = document.getElementById('beauticode-bg-stage');
  const style = Boolean(document.getElementById('beauticode-bg-style'));
  const snap = window.__BEAUTICODE_BG__ && typeof window.__BEAUTICODE_BG__.snapshot === 'function'
    ? window.__BEAUTICODE_BG__.snapshot()
    : null;
  const videos = stage ? [...stage.querySelectorAll('video')] : [];
  const img = stage ? stage.querySelector('img') : null;
  // A poster or deliberately retained previous frame is not evidence that the
  // requested video decoded. The renderer reports its own-generation readiness.
  const wantsVideo = snap && (snap.media === 'video' || snap.media === 'video-pending');
  const mediaNode = wantsVideo
    ? videos[videos.length - 1]
    : snap && snap.media === 'image'
      ? img
      : (videos[videos.length - 1] || img);
  const selected = Boolean((snap && snap.active && snap.media !== 'clear') || mediaNode);
  const media = Boolean(mediaNode && (!wantsVideo || (snap.videoReady !== false && snap.videoFailed !== true)) && (
    mediaNode.tagName === 'IMG'
      ? mediaNode.complete && mediaNode.naturalWidth > 0
      : mediaNode.tagName === 'VIDEO'
        ? mediaNode.readyState >= 2 && mediaNode.videoWidth > 0
        : false
  ));
  const mediaVisible = Boolean(mediaNode && isVis(mediaNode));
  const opaqueSelectors = ['body', 'body > #root', "[class*='token-main-surface']", "[class*='MainSurface']", '.app-shell-main', 'main']
    .filter((sel) => [...document.querySelectorAll(sel)].some((el) => {
      if (!isVis(el)) return false;
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      const area = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left)) *
        Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
      return area >= innerWidth * innerHeight * 0.2 && Number(s.opacity) >= 0.95 && alpha(s.backgroundColor) >= 0.95;
    }));
  return {
    entryProbe,
    anchor: hasDestAnchor || hasExploreAnchor,
    style,
    stage: Boolean(stage),
    selected,
    media,
    mediaVisible,
    occluded: opaqueSelectors.length > 0,
    opaqueSelectors: opaqueSelectors.slice(0, 8),
    unverifiable: false,
  };
})()`;

export function classifyCodexPresentation(probe) {
  if (!probe || typeof probe !== "object") return { entry: "not-mounted" };
  return {
    entry: classifyEntry(probe.entryProbe),
    anchor: typeof probe.anchor === "boolean" ? probe.anchor : null,
    style: typeof probe.style === "boolean" ? probe.style : null,
    stage: typeof probe.stage === "boolean" ? probe.stage : null,
    selected: typeof probe.selected === "boolean" ? probe.selected : null,
    media: typeof probe.media === "boolean" ? probe.media : null,
    mediaVisible: typeof probe.mediaVisible === "boolean" ? probe.mediaVisible : null,
    occluded: typeof probe.occluded === "boolean" ? probe.occluded : null,
    opaqueSelectors: Array.isArray(probe.opaqueSelectors) ? probe.opaqueSelectors : [],
    unverifiable: typeof probe.unverifiable === "boolean" ? probe.unverifiable : null,
  };
}

export async function probeLocalCodexHealth() {
  if (process.platform !== "win32" && process.platform !== "linux") return {
    installation: "missing", taskOwned: false, runKeyOwned: false, guardian: "unknown", host: "unknown",
    cdp: "unknown", entry: "not-checked", primaryPages: 0, action: "none", reason: "unsupported-platform",
  };
  const adapter = await import(pathToFileURL(adapterFile()).href);
  return probeCodexHealth({
    installation: installed,
    guardian: guardianState,
    host: adapter.listCodexProcesses,
    async cdp(host) {
      if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) return { state: "missing" };
      try {
        const version = await adapter.fetchCdpVersion(host.port);
        const browserId = adapter.browserIdFromVersion(version, host.port);
        const targets = await adapter.listPageTargets(host.port, browserId);
        const primary = adapter.selectCodexPrimaryTargets(targets);
        return primary.length ? { state: "connected", primaryPages: primary.length, port: host.port, target: primary[0] } : { state: "wrong-host" };
      } catch { return { state: "unknown" }; }
    },
    async entry(cdp) {
      const session = await adapter.connectPageTarget(cdp.target, cdp.port, {
        openTimeoutMs: 3_000, commandTimeoutMs: 3_000, enableDomains: false,
      });
      try { return classifyCodexPresentation(await session.evaluate(PRESENTATION_EXPRESSION, { userGesture: false })); }
      finally { session.close(); }
    },
  });
}
