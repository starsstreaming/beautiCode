import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BackgroundStore,
  buildControlCenterModalScript,
  createControlCenterBackend,
  resolveControlCenterPreviewFile,
} from "../dist/index.js";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "61".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

function findHeadlessBrowser() {
  const candidates = [
    process.env.BEAUTICODE_TEST_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function runInHeadlessBrowser(t, fnSource) {
  const browser = findHeadlessBrowser();
  if (!browser) {
    t.skip("No headless Edge/Chromium binary found");
    return null;
  }
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b06-edge-"));
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
  });
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-gpu",
      ...(process.platform === "linux"
        ? [
            // Only isolated Linux CI fixtures need the runner-specific Chrome flags.
            ...(process.env.GITHUB_ACTIONS === "true"
              ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-crash-reporter",
            "--no-pings",
            "--mute-audio",
          ]
        : []),
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    if (stderr.length < 4096) stderr += chunk;
  });
  t.after(async () => {
    try { child.kill(); } catch {}
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  });
  let wsUrl = null;
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((item) => item.type === "page");
      if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(wsUrl, `Headless browser CDP endpoint must become ready (exit=${child.exitCode}, stderr=${stderr.trim().slice(0, 300)})`);
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  t.after(() => { try { ws.close(); } catch {} });
  let seq = 1;
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = seq++;
    const onMsg = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id === id) {
        ws.removeEventListener("message", onMsg);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    };
    ws.addEventListener("message", onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalRes = await send("Runtime.evaluate", { expression: fnSource, awaitPromise: true, returnByValue: true });
  if (evalRes.exceptionDetails) throw new Error(evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text);
  return evalRes.result?.value;
}

test("B06: backend force doctor bypasses pre-repair in-flight doctor and rejects stale overwrite", async () => {
  let resolveOld;
  let resolveNew;
  let calls = 0;
  const backend = createControlCenterBackend({
    host: "codex",
    applyCurrentHostTheme: async () => ({ ok: true }),
    clearBackground: async () => ({ ok: true }),
    runDoctorCli: () => {
      calls += 1;
      if (calls === 1) {
        return new Promise((r) => { resolveOld = r; });
      }
      return new Promise((r) => { resolveNew = r; });
    },
  });

  // Start pre-repair doctor (slow)
  const pOld = backend.handle({ action: "doctor", payload: { force: false } });
  // Start forced post-repair doctor BEFORE old resolves -> must spawn a brand-new probe (calls===2)
  const pNew = backend.handle({ action: "doctor", payload: { force: true } });
  assert.equal(calls, 2, "force=true must not reuse pre-existing in-flight doctor");

  // New finishes FIRST with OK
  resolveNew({ hosts: [{ host: "codex", code: "OK" }] });
  const rNew = await pNew;
  assert.equal(rNew.report.hosts[0].code, "OK");

  // Old finishes LATER with stale GUARDIAN_FAILED -> must NOT overwrite cached OK report!
  resolveOld({ hosts: [{ host: "codex", code: "GUARDIAN_FAILED" }] });
  await pOld;

  const cached = await backend.handle({ action: "doctor", payload: { force: false } });
  assert.equal(cached.report.hosts[0].code, "OK");
});

test("B06 & B07: headless browser verifies out-of-order search/doctor/close and distinct previews + full blob URL revocation", async (t) => {
  const modalScript = buildControlCenterModalScript({ host: "dsh", transport: "fetch", fetchUrl: "/cc", previewBaseUrl: "/preview" });
  const out = await runInHeadlessBrowser(
    t,
    `(async () => {
      let createdBlobs = 0;
      let revokedBlobs = 0;
      const liveBlobs = new Set();
      const origCreate = URL.createObjectURL.bind(URL);
      const origRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        createdBlobs += 1;
        const u = origCreate(blob);
        liveBlobs.add(u);
        return u;
      };
      URL.revokeObjectURL = (u) => {
        if (liveBlobs.delete(u)) revokedBlobs += 1;
        return origRevoke(u);
      };

      const deferredOnline = [];
      const deferredDoctor = [];
      const previewFetchCount = new Map();
      const themes = [
        // Two different directories/themes with IDENTICAL fileHint and bytes, but distinct previewVersion!
        { id: "dirA-1", host: "dsh", hostLabel: "DSH", name: "目录A同名图", type: "image", current: false, builtin: false, local: true, favorite: false, tags: [], hasPreview: true, bytes: 1024, fileHint: "wall.png", previewKey: "dsh:dirA-1", previewVersion: "aaaa1111:1024:100" },
        { id: "dirB-1", host: "dsh", hostLabel: "DSH", name: "目录B同名图", type: "image", current: false, builtin: false, local: true, favorite: false, tags: [], hasPreview: true, bytes: 1024, fileHint: "wall.png", previewKey: "dsh:dirB-1", previewVersion: "bbbb2222:1024:100" },
      ];

      window.__beauticodeTransport = {
        headers: () => ({}),
        fetch: (url, init = {}) => {
          const u = String(url);
          if (u.startsWith("/preview")) {
            const id = new URL(u, "http://localhost").searchParams.get("id");
            previewFetchCount.set(id, (previewFetchCount.get(id) || 0) + 1);
            const marker = id === "dirA-1" ? "IMAGE_A_PAYLOAD" : "IMAGE_B_PAYLOAD";
            return Promise.resolve(new Response(new Blob([marker], { type: "image/png" }), { status: 200 }));
          }
          const body = JSON.parse(init.body || "{}");
          if (body.action === "library") {
            return Promise.resolve(new Response(JSON.stringify({ ok: true, host: "dsh", supportsSnapshots: true, themes }), { status: 200 }));
          }
          if (body.action === "online-catalog") {
            return new Promise((resolve, reject) => {
              deferredOnline.push({ q: body.payload?.q || "", resolve, reject });
            });
          }
          if (body.action === "doctor") {
            return new Promise((resolve, reject) => {
              deferredDoctor.push({ force: Boolean(body.payload?.force), resolve, reject });
            });
          }
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        },
      };

      const waitUntil = async (pred, timeoutMs = 4000) => {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
          if (pred()) return true;
          await new Promise((r) => setTimeout(r, 20));
        }
        return Boolean(pred());
      };

      const installed = ${modalScript};
      window.BeauticodeControlCenter.open({ tab: "library" });
      await waitUntil(() => {
        const list = [...document.querySelectorAll("[data-bcc-lib-grid] .bcc-card img")];
        return list.length === 2 && Boolean(list[0]?.src) && Boolean(list[1]?.src);
      });

      // B07 check: two same-name same-size themes must NOT collide and must have 2 distinct blob URLs!
      const imgs = [...document.querySelectorAll("[data-bcc-lib-grid] .bcc-card img")];
      const srcA = imgs[0]?.src || "";
      const srcB = imgs[1]?.src || "";
      const distinctSrc = Boolean(srcA && srcB && srcA !== srcB);

      // B06 check: out-of-order online search (slow1 arrives AFTER fast2; slow1 error & success must NOT clobber fast2!)
      document.querySelector('[data-bcc-tab="online"]').click();
      await waitUntil(() => Boolean(document.querySelector("[data-bcc-online-q]")));
      const oInput = document.querySelector("[data-bcc-online-q]");
      oInput.value = "slow1";
      oInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await waitUntil(() => deferredOnline.some((x) => x.q === "slow1"));
      oInput.value = "fast2";
      oInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await waitUntil(() => deferredOnline.some((x) => x.q === "fast2"));

      const fastReq = deferredOnline.find((x) => x.q === "fast2");
      const slowReq = deferredOnline.find((x) => x.q === "slow1");
      fastReq.resolve(new Response(JSON.stringify({ ok: true, skins: [{ id: "skin-22222222", name: "FastWinner", type: "image" }] }), { status: 200 }));
      await waitUntil(() => (document.querySelector("[data-bcc-online-wrap]")?.textContent || "").includes("FastWinner"));
      // Now resolve slow1 AFTER fast2!
      slowReq.resolve(new Response(JSON.stringify({ ok: true, skins: [{ id: "skin-11111111", name: "StaleLoser", type: "image" }] }), { status: 200 }));
      await new Promise((r) => setTimeout(r, 40));
      const onlineTextAfterStaleOk = document.querySelector("[data-bcc-online-wrap]").textContent;

      // Also test late error from an older search after close + reopen!
      const prevLen = deferredOnline.length;
      oInput.value = "willFailAfterClose";
      oInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await waitUntil(() => deferredOnline.length > prevLen);
      const failAfterClose = deferredOnline[deferredOnline.length - 1];
      window.BeauticodeControlCenter.close();
      failAfterClose.reject(new Error("STALE_NETWORK_BOOM"));
      await new Promise((r) => setTimeout(r, 40));

      // Reopen window -> previews still work cleanly!
      window.BeauticodeControlCenter.open({ tab: "library" });
      await waitUntil(() => {
        const list = [...document.querySelectorAll("[data-bcc-lib-grid] .bcc-card img")];
        return list.length === 2 && Boolean(list[0]?.src) && Boolean(list[1]?.src);
      });
      const imgsAfterReopen = [...document.querySelectorAll("[data-bcc-lib-grid] .bcc-card img")].map((el) => el.src);
      const reopenIntact = imgsAfterReopen.length === 2 && imgsAfterReopen[0] === srcA && imgsAfterReopen[1] === srcB;

      // Dispose -> ALL created blob URLs must be revoked (liveBlobs.size === 0)!
      window.__beauticodeControlCenterDispose();
      return {
        installed,
        distinctSrc,
        onlineHasFast: onlineTextAfterStaleOk.includes("FastWinner"),
        onlineHasStale: onlineTextAfterStaleOk.includes("StaleLoser"),
        reopenIntact,
        createdBlobs,
        revokedBlobs,
        remainingLiveBlobs: liveBlobs.size,
      };
    })()`,
  );
  if (!out) return;
  assert.equal(out.installed, "ok");
  assert.equal(out.distinctSrc, true, "two same-name same-size themes from different dirs must get distinct preview URLs");
  assert.equal(out.onlineHasFast, true);
  assert.equal(out.onlineHasStale, false, "stale online response must not overwrite newer search");
  assert.equal(out.reopenIntact, true, "reopening modal must preserve working previews");
  assert.equal(out.createdBlobs, 2);
  assert.equal(out.revokedBlobs, 2, "every created blob URL must be revoked on dispose");
  assert.equal(out.remainingLiveBlobs, 0);
});

test("B06 rework: closing while online catalog is loading resets state so reopen auto-requests again, ignores late reply, and preserves completed results", async (t) => {
  const modalScript = buildControlCenterModalScript({ host: "codex", transport: "fetch" });
  const out = await runInHeadlessBrowser(
    t,
    `(async () => {
      const onlineCalls = [];
      window.fetch = async (url, init) => {
        const u = String(url);
        if (u.includes("/__beauticode/ui/cc")) {
          const body = JSON.parse(String(init?.body || "{}"));
          if (body.action === "library") {
            return new Response(JSON.stringify({ ok: true, themes: [], supportsSnapshots: false }), { status: 200 });
          }
          if (body.action === "doctor") {
            return new Response(JSON.stringify({ ok: true, report: { hosts: [] }, text: "" }), { status: 200 });
          }
          if (body.action === "online-catalog") {
            return new Promise((resolve, reject) => {
              onlineCalls.push({ q: body.payload?.q || "", aborted: false, resolve, reject });
              const entry = onlineCalls[onlineCalls.length - 1];
              init?.signal?.addEventListener?.("abort", () => { entry.aborted = true; });
            });
          }
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      // Simulate an actual Codex trigger button that reopens the modal.
      const trigger = document.createElement("button");
      trigger.id = "codex-cc-trigger";
      trigger.addEventListener("click", () => window.BeauticodeControlCenter.open({ tab: "library" }));
      document.body.appendChild(trigger);

      ${modalScript};

      // 1. Open -> switch to Online (request #1 starts, stays pending).
      trigger.click();
      await new Promise((r) => setTimeout(r, 10));
      document.querySelector('[data-bcc-tab="online"]').click();
      await new Promise((r) => setTimeout(r, 15));
      const countAfterFirstOpen = onlineCalls.length;

      // 2. Close while request #1 is STILL loading, then resolve late reply #1 after close!
      window.BeauticodeControlCenter.close();
      const firstWasAborted = onlineCalls[0]?.aborted === true;
      onlineCalls[0]?.resolve(new Response(JSON.stringify({
        ok: true,
        skins: [{ id: "skin-00000001", name: "LateStaleSkin", type: "image" }],
      }), { status: 200 }));
      await new Promise((r) => setTimeout(r, 20));

      // 3. Reopen from actual Codex button and switch back to Online -> MUST fire request #2 automatically!
      trigger.click();
      await new Promise((r) => setTimeout(r, 10));
      document.querySelector('[data-bcc-tab="online"]').click();
      await new Promise((r) => setTimeout(r, 15));
      const countAfterReopen = onlineCalls.length;
      const textWhileLoadingSecond = document.querySelector("[data-bcc-online-wrap]").textContent;

      // 4. Resolve request #2 -> valid results render.
      onlineCalls[1]?.resolve(new Response(JSON.stringify({
        ok: true,
        skins: [{ id: "skin-00000002", name: "FreshSecondSkin", type: "image" }],
      }), { status: 200 }));
      await new Promise((r) => setTimeout(r, 20));
      const textAfterSecond = document.querySelector("[data-bcc-online-wrap]").textContent;

      // 5. Close & reopen after COMPLETED ready result -> preserves completed result without firing request #3!
      window.BeauticodeControlCenter.close();
      trigger.click();
      await new Promise((r) => setTimeout(r, 10));
      document.querySelector('[data-bcc-tab="online"]').click();
      await new Promise((r) => setTimeout(r, 15));
      const countAfterCompletedReopen = onlineCalls.length;
      const textAfterCompletedReopen = document.querySelector("[data-bcc-online-wrap]").textContent;

      window.__beauticodeControlCenterDispose();
      return {
        countAfterFirstOpen,
        firstWasAborted,
        countAfterReopen,
        hasLateBeforeSecond: textWhileLoadingSecond.includes("LateStaleSkin"),
        hasFreshSecond: textAfterSecond.includes("FreshSecondSkin"),
        hasLateAfterSecond: textAfterSecond.includes("LateStaleSkin"),
        countAfterCompletedReopen,
        preservedCompleted: textAfterCompletedReopen.includes("FreshSecondSkin"),
      };
    })()`,
  );
  if (!out) return;
  assert.equal(out.countAfterFirstOpen, 1);
  assert.equal(out.firstWasAborted, true);
  assert.equal(out.countAfterReopen, 2, "reopening after close-while-loading must automatically trigger request #2");
  assert.equal(out.hasLateBeforeSecond, false, "late reply from closed request #1 must be ignored");
  assert.equal(out.hasFreshSecond, true);
  assert.equal(out.hasLateAfterSecond, false);
  assert.equal(out.countAfterCompletedReopen, 2, "reopening after completed load must preserve valid result without redundant request");
  assert.equal(out.preservedCompleted, true);
});

test("B08: resolveControlCenterPreviewFile scales linearly across 12, 100, and 200 themes without O(N^2) full-library scan", async (t) => {
  // A Windows runner can expose TEMP as an 8.3 alias. Resolve only the
  // fixture root before counting calls so validation need not walk the
  // same ancestor chain for each preview. Keep the per-preview bound.
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b08-scale-")));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  async function measure(count) {
    const storeRoot = path.join(dir, `store-${count}`);
    const savedDir = path.join(storeRoot, "saved");
    await fsp.mkdir(savedDir, { recursive: true });
    const ids = [];
    for (let i = 0; i < count; i++) {
      const id = `theme-${String(i).padStart(4, "0")}`;
      const tDir = path.join(savedDir, id);
      await fsp.mkdir(tDir, { recursive: true });
      await fsp.writeFile(path.join(tDir, "bg.png"), TINY_PNG);
      await fsp.writeFile(
        path.join(tDir, "background.json"),
        JSON.stringify({
          schema: "beauticode.background/v1",
          generation: i + 1,
          updatedAt: "2026-12-24T00:00:00.000Z",
          background: { type: "image", image: "bg.png", source: { kind: "managed", file: "bg.png" } },
        }),
      );
      await fsp.writeFile(
        path.join(tDir, "theme.json"),
        JSON.stringify({ id, name: `Theme ${i}`, savedAt: "2026-12-24T00:00:00.000Z" }),
      );
      ids.push(id);
    }

    const origLstat = fsp.lstat;
    let lstatCalls = 0;
    fsp.lstat = async (...args) => {
      lstatCalls += 1;
      return origLstat(...args);
    };
    try {
      for (const id of ids) {
        const res = await resolveControlCenterPreviewFile("codex", id, null, { root: storeRoot });
        assert.ok(res, `preview must resolve for ${id}`);
      }
      // Single-item media validation still rejects deleted/missing media!
      await fsp.rm(path.join(savedDir, ids[0], "bg.png"));
      const missingRes = await resolveControlCenterPreviewFile("codex", ids[0], null, { root: storeRoot });
      assert.equal(missingRes, null, "deleted single-item media must fail validation");
    } finally {
      fsp.lstat = origLstat;
    }
    return lstatCalls;
  }

  const c12 = await measure(12);
  const c100 = await measure(100);
  const c200 = await measure(200);

  // Per-preview lstat must remain constant (~1-3 per preview), proving O(N) linear scaling (NOT O(N^2)!)
  const per12 = c12 / 12;
  const per100 = c100 / 100;
  const per200 = c200 / 200;
  assert.ok(per12 <= 5, `expected <=5 lstats/preview at N=12, got ${per12.toFixed(2)} (total ${c12})`);
  assert.ok(per100 <= 5, `expected <=5 lstats/preview at N=100, got ${per100.toFixed(2)} (total ${c100})`);
  assert.ok(per200 <= 5, `expected <=5 lstats/preview at N=200, got ${per200.toFixed(2)} (total ${c200})`);
  // At N=200, old O(N^2) would be >40,000 lstats; linear O(N) is < 1,000!
  assert.ok(c200 < 1000, `expected linear total lstats <1000 at N=200, got ${c200}`);
});

test("Edit form preserves a draft on a temporary failure and round-trips valid library tags", async (t) => {
  const { exerciseControlCenterEditFlow } = await import("./fixtures/control-center-edit-flow.js");
  const script = buildControlCenterModalScript({ host: "workbuddy", transport: "fetch" });
  const out = await runInHeadlessBrowser(t, `(${exerciseControlCenterEditFlow.toString()})(() => { ${script} })`);
  if (!out) return;
  assert.equal(out.retained, true);
  const expected = ["Night Sky", "项目 A", "Warm, Red", 'A "quoted" tag'];
  assert.deepEqual(out.renameTags, expected);
  assert.deepEqual(out.afterAdd, [...expected, "New"]);
});

test("closed sessions discard late picker and snapshot results and never copy a stale doctor report", async t => {
  const script = buildControlCenterModalScript({ host: "codex", transport: "fetch" });
  const result = await runInHeadlessBrowser(t, `(async () => {
    const pause = () => new Promise(resolve => setTimeout(resolve, 35));
    let release, copied;
    const response = data => new Response(JSON.stringify({ ok:true, ...data }));
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { copied = text; } } });
    window.fetch = async (_url, init) => {
      const { action } = JSON.parse(init.body);
      if (action === "pick" || action === "snapshots")
        return new Promise(resolve => { release = () => resolve(response({ fileName:"late.png", snapshots:[] })); });
      if (action === "repair-status") return response({ receipt:{ at:Date.now(), state:"partial-failed",
        hosts:[{host:"cursor", code:"GUARDIAN_FAILED"}] } });
      if (action === "repair") return response({ diagnosis:{ hosts:[], stamp:"new-report" } });
      if (action === "doctor") return response({ report:{hosts:[]}, text:"old-report" });
      return response({ themes:[], supportsSnapshots:true });
    };
    ${script}
    const cc = window.BeauticodeControlCenter;
    const click = act => document.querySelector('[data-bcc-act="' + act + '"]').click();
    const hidden = [];
    cc.open();
    for (const act of ["import-image", "snapshots"]) {
      await pause();
      release = null;
      click(act);
      await pause();
      cc.close();
      cc.open();
      release();
      await pause();
      hidden.push(document.querySelector("[data-bcc-submodal]").hidden);
    }
    cc.open({tab:"doctor"});
    await pause();
    click("repair-all");
    await pause();
    click("doctor-copy");
    await pause();
    return { hidden, copied, receipt: document.querySelector("[data-bcc-receipt]").textContent };
  })()`);
  if (!result) return;
  assert.deepEqual(result.hidden, [true, true]);
  assert.match(result.copied, /new-report/);
  assert.match(result.receipt, /部分失败.*GUARDIAN_FAILED/);
});
