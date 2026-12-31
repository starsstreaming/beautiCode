import { buildMediaHealthProbe, mediaHealthState, type MediaHealthEvidence } from "@beauticode/core";
import { BACKDROP_SELECTORS } from "./contract.js";
import fs from "node:fs";
import path from "node:path";
import { discoverWorkBuddyCdp, readBoundedJson, DEFAULT_WORKBUDDY_CDP_PORTS, WORKBUDDY_CDP_ENV_KEY } from "./discovery.js";
import { listWorkBuddyProcesses } from "./launch.js";
import { assertLoopbackDebuggerUrl, isWorkBuddyPageUrl, type WorkBuddyTarget } from "./target.js";

export interface WorkBuddyUiHealthSnapshot extends MediaHealthEvidence {
  host: "workbuddy";
  client: "closed" | "running" | "ambiguous" | "unknown";
  processCount: number;
  clientGeneration: number | null;
  executableFingerprint: string | null;
  cdp: "connected" | "missing";
  port: number | null;
  anchor: boolean | null;
  entry: boolean | null;
  style: boolean | null;
  stage: boolean | null;
  state: ReturnType<typeof mediaHealthState> | "ready" | "waiting-for-launch" | "cdp-missing" | "host-starting" | "host-startup-failed" | "host-ui-updated" | "entry-missing" | "partial-injection" | "probe-failed" | "host-ambiguous";
}

type WorkBuddyUiProbe = MediaHealthEvidence & Pick<WorkBuddyUiHealthSnapshot, "anchor" | "entry" | "style" | "stage"> & { startupFailed: boolean; starting: boolean };

// WorkBuddy 5.13 can leave its startup error above a fully rendered workspace.
// Only inspect the hit-tested full-window gate. Never return DOM text over CDP.
const startupGateProbe = String.raw`(() => {
  const gate = document.elementFromPoint(2, 2);
  if (!gate) return false;
  const style = getComputedStyle(gate);
  if (style.position !== 'absolute' || style.zIndex !== '100000') return false;
  const r = gate.getBoundingClientRect();
  if (r.left > 1 || r.top > 1 || r.right < innerWidth - 1 || r.bottom < innerHeight - 1) return false;
  const buttons = gate.querySelectorAll('button');
  return buttons.length === 1 && buttons[0].innerText.trim() === '重启' &&
    gate.innerText.replace(/\s+/g, '') === '启动失败重启';
})()`;

// A restored sidebar can already exist under the same full-window splash
// that gates injection. Keep the entry evidence without reporting readiness.
const splashProbe = `(() => {
  if (document.readyState && document.readyState !== 'complete') return true;
  return Array.from(document.body?.children ?? []).some(el => {
    const style = getComputedStyle(el);
    if (style.position !== 'fixed' || style.zIndex !== '99999') return false;
    const r = el.getBoundingClientRect();
    return r.left <= 1 && r.top <= 1 && r.right >= innerWidth - 1 && r.bottom >= innerHeight - 1;
  });
})()`;

async function evaluatePage(target: WorkBuddyTarget, port: number): Promise<WorkBuddyUiProbe> {
  if (!target.webSocketDebuggerUrl) throw new Error("WorkBuddy target omitted its debugger socket.");
  const ws = new WebSocket(assertLoopbackDebuggerUrl(target.webSocketDebuggerUrl, port));
  try {
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onClose);
      };
      const onOpen = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error("WebSocket open failed.")); };
      const onClose = () => { cleanup(); reject(new Error("WebSocket closed before open.")); };
      timer = setTimeout(() => { cleanup(); reject(new Error("WebSocket open timeout.")); }, 1_200);
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
      ws.addEventListener("close", onClose, { once: true });
    });
    return await new Promise((resolve, reject) => {
      const requestId = 1;
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onClose);
      };
      const onError = () => { cleanup(); reject(new Error("Runtime probe socket failed.")); };
      const onClose = () => { cleanup(); reject(new Error("Runtime probe socket closed.")); };
      const onMessage = (event: MessageEvent) => {
        let message: unknown;
        try { message = JSON.parse(String(event.data)) as unknown; }
        catch { return; }
        if (!message || typeof message !== "object") return;
        const record = message as Record<string, unknown>;
        if (record.id !== requestId) return;
        cleanup();
        if (record.error) {
          reject(new Error("Runtime probe command failed."));
          return;
        }
        const result = record.result;
        const nested = result && typeof result === "object" ? (result as Record<string, unknown>).result : null;
        const value = nested && typeof nested === "object" ? (nested as Record<string, unknown>).value : null;
        if (!value || typeof value !== "object") {
          reject(new Error("Invalid runtime probe response."));
          return;
        }
        const fields = value as Record<string, unknown>;
        if (["anchor", "entry", "style", "stage", "selected", "media", "mediaVisible", "occluded"].some((key) => typeof fields[key] !== "boolean")) {
          reject(new Error("Invalid runtime probe fields."));
          return;
        }
        resolve({ startupFailed: fields.startupFailed === true, starting: fields.starting === true,
          selected: fields.selected === true, unverifiable: fields.unverifiable === true, media: fields.media === true, mediaVisible: fields.mediaVisible === true, occluded: fields.occluded === true, opaqueSelectors: Array.isArray(fields.opaqueSelectors) ? fields.opaqueSelectors.filter((v): v is string => typeof v === "string") : [], anchor: fields.anchor as boolean, entry: fields.entry as boolean, style: fields.style as boolean, stage: fields.stage as boolean });
      };
      timer = setTimeout(() => { cleanup(); reject(new Error("Runtime probe timeout.")); }, 1_200);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
      try {
        ws.send(JSON.stringify({
          id: requestId,
          method: "Runtime.evaluate",
          params: {
            returnByValue: true,
            expression: `(() => ({...${buildMediaHealthProbe(BACKDROP_SELECTORS)},startupFailed:${startupGateProbe},starting:${splashProbe},anchor:!!document.querySelector('.conversation-list .conversation-list-tabs'),entry:!!document.getElementById('beauticode-workbuddy-bg-entry'),style:!!document.getElementById('beauticode-workbuddy-bg-style'),stage:!!document.getElementById('beauticode-bg-stage')}))()`,
          },
        }));
      } catch {
        cleanup();
        reject(new Error("Runtime probe could not be sent."));
      }
    });
  } finally {
    try { ws.close(); } catch { /* already closed */ }
  }
}

/** Read-only host-specific probe; WorkBuddy's navigation contract differs from the desktop-CDP hosts. */
export async function inspectWorkBuddyUiHealth(preferredPort?: number): Promise<WorkBuddyUiHealthSnapshot> {
  const processes = await listWorkBuddyProcesses();
  const primary = processes.length === 1 ? processes[0] : null;
  let executableFingerprint: string | null = null;
  if (primary?.executablePath) {
    try {
      const resources = path.join(path.dirname(primary.executablePath), "resources", "app.asar");
      const file = fs.existsSync(resources) ? resources : primary.executablePath;
      const stat = fs.statSync(file);
      executableFingerprint = `${path.basename(file)}:${Math.trunc(stat.mtimeMs)}-${stat.size}`;
    } catch { /* executable metadata can be temporarily unavailable during update */ }
  }
  const client: WorkBuddyUiHealthSnapshot["client"] = processes.length === 0 ? "closed" : processes.length === 1 ? "running" : "ambiguous";
  const envPort = process.env[WORKBUDDY_CDP_ENV_KEY] ?? "";
  const endpoint = await discoverWorkBuddyCdp({ ports: [
    ...(preferredPort === undefined ? [] : [preferredPort]),
    ...(/^\d+$/.test(envPort) ? [Number(envPort)] : []),
    ...(primary?.port ? [primary.port] : []),
    ...DEFAULT_WORKBUDDY_CDP_PORTS,
  ] });
  const identity = {
    host: "workbuddy" as const,
    client,
    processCount: processes.length,
    clientGeneration: primary?.createdAtMs ?? null,
    executableFingerprint,
  };
  if (!endpoint) return {
    ...identity,
    cdp: "missing", port: null, anchor: null, entry: null, style: null, stage: null,
    state: client === "closed" ? "waiting-for-launch" : "cdp-missing",
  };
  try {
    const raw = await readBoundedJson(`${endpoint.browserUrl}/json/list`, { timeoutMs: 700 });
    const targets: WorkBuddyTarget[] = [];
    if (Array.isArray(raw) && raw.length <= 500) {
      for (const row of raw) {
        if (!row || typeof row !== "object") continue;
        const record = row as Record<string, unknown>;
        if (typeof record.id !== "string" || typeof record.type !== "string" || typeof record.url !== "string") continue;
        const target: WorkBuddyTarget = { id: record.id, type: record.type, url: record.url };
        if (typeof record.title === "string") target.title = record.title;
        if (typeof record.webSocketDebuggerUrl === "string") target.webSocketDebuggerUrl = record.webSocketDebuggerUrl;
        targets.push(target);
      }
    }
    const pages = targets.filter(t => t.type === "page" && isWorkBuddyPageUrl(t.url));
    if (!pages.length) throw new Error("WorkBuddy target missing.");
    // CDP list order cannot establish which window the user is viewing.
    if (pages.length > 1) return {
      ...identity, client: "ambiguous", cdp: "connected", port: endpoint.port,
      anchor: null, entry: null, style: null, stage: null, state: "host-ambiguous",
    };
    const { startupFailed, starting, ...ui } = await evaluatePage(pages[0]!, endpoint.port);
    const state = startupFailed ? "host-startup-failed" : starting ? "host-starting" :
      !ui.anchor ? "host-ui-updated" : !ui.entry ? "entry-missing" : !ui.style || !ui.stage ? "partial-injection" : mediaHealthState(ui);
    return { ...identity, client: client === "closed" ? "unknown" : client, cdp: "connected", port: endpoint.port, ...ui, state };
  } catch {
    return {
      ...identity,
      client: client === "closed" ? "unknown" : client,
      cdp: "connected", port: endpoint.port,
      anchor: null, entry: null, style: null, stage: null, state: "probe-failed",
    };
  }
}
