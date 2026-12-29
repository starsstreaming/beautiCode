import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildControlCenterModalScript,
  CONTROL_CENTER_MAX_PAYLOAD_BYTES,
  finalizeControlCenterBindingResult,
  parseControlCenterBindingPayload,
  sanitizeControlCenterError,
} from "../dist/index.js";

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
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), "bc-b01-edge-"));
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
      if (page?.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(wsUrl, `Headless browser CDP endpoint must become ready (exit=${child.exitCode}, stderr=${stderr.trim().slice(0, 300)})`);

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  t.after(() => { try { ws.close(); } catch {} });

  let seq = 1;
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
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

  const evalRes = await send("Runtime.evaluate", {
    expression: fnSource,
    awaitPromise: true,
    returnByValue: true,
  });
  if (evalRes.exceptionDetails) {
    throw new Error(evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text);
  }
  return evalRes.result?.value;
}

test("Review-2: binding payload enforces UTF-8 65,536 byte cap (ASCII & CJK) and sanitizes errors", () => {
  const maxBytes = CONTROL_CENTER_MAX_PAYLOAD_BYTES;
  assert.equal(maxBytes, 65_536);

  // Exact ASCII boundary: 65536 bytes passes, 65537 bytes rejected
  const prefix = '{"id":"req-1","action":"edit","payload":{"name":"';
  const suffix = '"}}';
  const exactAscii = prefix + "a".repeat(maxBytes - Buffer.byteLength(prefix + suffix, "utf8")) + suffix;
  assert.equal(Buffer.byteLength(exactAscii, "utf8"), maxBytes);
  assert.ok(parseControlCenterBindingPayload(exactAscii));

  const overAscii = prefix + "a".repeat(maxBytes - Buffer.byteLength(prefix + suffix, "utf8") + 1) + suffix;
  assert.equal(Buffer.byteLength(overAscii, "utf8"), maxBytes + 1);
  assert.equal(parseControlCenterBindingPayload(overAscii), null);

  // CJK characters are 3 UTF-8 bytes each: 22,000 chars < 65,536 chars BUT 66,000+ UTF-8 bytes -> MUST reject!
  const cjkOver = prefix + "中".repeat(22_000) + suffix;
  assert.ok(cjkOver.length < maxBytes);
  assert.ok(Buffer.byteLength(cjkOver, "utf8") > maxBytes);
  assert.equal(parseControlCenterBindingPayload(cjkOver), null);

  // Missing or empty id rejected
  assert.equal(parseControlCenterBindingPayload('{"action":"library"}'), null);
  assert.equal(parseControlCenterBindingPayload('{"id":"","action":"library"}'), null);

  // finalizeControlCenterBindingResult flips ok to false on payload.ok===false and scrubs paths/stderr/tokens
  const bizFail = finalizeControlCenterBindingResult({
    ok: false,
    error: "Failed at C:\\Users\\secret\\private.png Bearer=supersecret\nstack line 2",
    diagnosis: { hosts: [{ host: "codex", code: "GUARDIAN_FAILED" }] },
    reconnecting: true,
  });
  assert.equal(bizFail.ok, false);
  assert.equal(bizFail.payload.ok, false);
  assert.equal(String(bizFail.payload.error).includes("C:\\Users\\secret"), false);
  assert.equal(String(bizFail.payload.error).includes("supersecret"), false);
  assert.equal(String(bizFail.payload.error).includes("\n"), false);
  assert.deepEqual(bizFail.payload.diagnosis, { hosts: [{ host: "codex", code: "GUARDIAN_FAILED" }] });
  assert.equal(bizFail.payload.reconnecting, true);

  assert.equal(
    sanitizeControlCenterError("ENOENT /Users/alice/secret/wall.png token=abc123\nraw stderr").includes("/Users/alice"),
    false,
  );
});

test("redact path tails and Bearer credentials in both fields of a failed response", () => {
  for (const detail of [
    "C:\\Users\\Someone Else\\doc\\personal.png", "C:/Users/Someone Else/personal.png",
    "\\\\server\\Shared Files\\personal.png", "/home/someone else/personal.png", "file:///tmp/one two/personal.png",
    "Authorization: Bearer personal-credential", "bearer\tpersonal-credential", "Bearer = personal-credential",
    "token=personal-credential", "password: 'one personal-credential'",
  ]) {
    const message = "Failed to load: " + detail;
    const { payload } = finalizeControlCenterBindingResult({ ok: false, error: message, message });
    for (const field of [payload.error, payload.message]) {
      assert.doesNotMatch(field, /personal|someone|shared files/i);
      assert.match(field, /Failed to load/);
    }
  }
  assert.equal(sanitizeControlCenterError("请检查文件格式。"), "请检查文件格式。");
});

test("B01: real generated Control Center modal handles ok:false, success, partial diagnosis, buttons & concurrent IDs in headless browser", async (t) => {
  const modalScript = buildControlCenterModalScript({ host: "codex", transport: "binding" });
  const result = await runInHeadlessBrowser(
    t,
    `(async () => {
      let galleryEvents = 0;
      document.addEventListener("beauticode-gallery-installed", () => { galleryEvents += 1; });

      const mode = {
        apply: "fail",
        edit: "fail",
        del: "fail",
        clear: "fail",
        importSel: "fail",
        onlineInstall: "fail",
        repair: "partial-fail",
        recover: "fail",
      };

      const themes = [
        { id: "t1", host: "codex", hostLabel: "Codex", name: "壁纸一", type: "image", current: false, builtin: false, local: true, favorite: false, tags: ["蓝天"], hasPreview: false, bytes: 2048, missing: false, relinkable: false, previewKey: "codex:t1" },
      ];

      const pendingReplies = new Map();
      window.__beauticodeControlCenter = (raw) => {
        const req = JSON.parse(raw);
        const reply = (transportOk, payload) => {
          setTimeout(() => window.__beauticodeControlCenterReply(req.id, transportOk, payload), 0);
        };
        if (req.action === "library") {
          reply(true, { ok: true, host: "codex", supportsSnapshots: true, themes: themes.map((x) => ({ ...x })) });
        } else if (req.action === "doctor") {
          reply(true, { ok: true, report: { version: "1.1.0", node: "24", platform: "win32", hosts: [{ host: "codex", code: "GUARDIAN_FAILED", reason: "old", advice: "fix", evidence: {} }] }, text: "doc" });
        } else if (req.action === "apply") {
          // Transport ok=true, business ok=false (the exact B01 regression!)
          if (mode.apply === "fail") reply(true, { ok: false, error: "目标壁纸校验失败" });
          else { themes[0].current = true; reply(true, { ok: true, message: "已应用壁纸一" }); }
        } else if (req.action === "edit") {
          if (mode.edit === "fail") reply(true, { ok: false, error: "元数据写入冲突" });
          else {
            if (req.payload.favorite !== undefined) themes[0].favorite = req.payload.favorite;
            if (req.payload.name) themes[0].name = req.payload.name;
            reply(true, { ok: true, message: "已更新主题信息。" });
          }
        } else if (req.action === "delete") {
          if (mode.del === "fail") reply(true, { ok: false, error: "删除被拒绝" });
          else { themes.length = 0; reply(true, { ok: true, message: "已删除主题。" }); }
        } else if (req.action === "clear") {
          if (mode.clear === "fail") reply(true, { ok: false, error: "清除失败" });
          else reply(true, { ok: true, message: "已清除背景。" });
        } else if (req.action === "pick") {
          reply(true, { ok: true, selectionId: "sel-1", fileName: "demo.png", suggestedName: "演示图" });
        } else if (req.action === "import-selected") {
          if (mode.importSel === "fail") reply(true, { ok: false, error: "导入媒体损坏" });
          else reply(true, { ok: true, message: "已导入演示图" });
        } else if (req.action === "online-catalog") {
          reply(true, { ok: true, skins: [{ id: "skin-12345678", name: "星空", type: "image" }] });
        } else if (req.action === "online-install") {
          if (mode.onlineInstall === "fail") reply(true, { ok: false, error: "下载校验失败" });
          else reply(true, { ok: true, message: "已安装星空" });
        } else if (req.action === "repair") {
          if (mode.repair === "partial-fail") {
            reply(true, {
              ok: false,
              error: "部分客户端修复失败",
              diagnosis: { version: "1.1.0", node: "24", platform: "win32", hosts: [{ host: "codex", code: "OK", reason: "updated-from-partial", advice: "", evidence: {} }] },
            });
          } else {
            reply(true, { ok: true, message: "一键修复完成" });
          }
        } else if (req.action === "snapshots") {
          reply(true, { ok: true, supported: true, snapshots: [{ snapshot: "library-11111111-1111-1111-1111-111111111111", themes: [{ id: "old1", name: "旧主题", restorable: true }], count: 1, restorableCount: 1 }] });
        } else if (req.action === "recover") {
          if (mode.recover === "fail") reply(true, { ok: false, error: "快照恢复失败" });
          else reply(true, { ok: true, recoveredCount: 1, message: "已从备份快照恢复 1 个已删除主题。" });
        }
      };

      const installed = ${modalScript};
      window.BeauticodeControlCenter.open({ tab: "library" });
      const wait = (ms = 35) => new Promise((r) => setTimeout(r, ms));
      await wait(40);

      const toast = () => ({
        text: document.querySelector("[data-bcc-toast]").textContent,
        kind: document.querySelector("[data-bcc-toast]").dataset.kind,
        busy: document.getElementById("beauticode-control-center").dataset.bccBusy || "",
      });

      // 1) apply fail -> error toast, 0 events, buttons restored
      document.querySelector('[data-bcc-apply="t1"]').click();
      await wait(40);
      const applyFail = { ...toast(), events: galleryEvents, btnDisabled: document.querySelector('[data-bcc-apply="t1"]').disabled };

      // 2) favorite fail -> error toast, aria-pressed stays false
      document.querySelector('[data-bcc-fav="t1"]').click();
      await wait(40);
      const favFail = { ...toast(), pressed: document.querySelector('[data-bcc-fav="t1"]').getAttribute("aria-pressed") };

      // 3) edit fail -> error toast
      document.querySelector('[data-bcc-edit="t1"]').click();
      await wait(10);
      document.querySelector("[data-sub-save]").click();
      await wait(40);
      const editFail = toast();

      // 4) clear fail -> error toast, 0 events
      document.querySelector('[data-bcc-act="clear-bg"]').click();
      await wait(40);
      const clearFail = { ...toast(), events: galleryEvents };

      // 5) import fail -> error toast, 0 events
      document.querySelector('[data-bcc-act="import-image"]').click();
      await wait(40);
      const input = document.querySelector("[data-sub-name]");
      input.value = "sunset: blue";
      document.querySelector("[data-sub-save]").click();
      const editable = input.isConnected && document.activeElement === input;
      input.value = "sunset blue";
      if (editable) document.querySelector("[data-sub-save]").click();
      await wait(40);
      const importFail = { ...toast(), events: galleryEvents, editable };

      // 6) recover fail -> error toast
      document.querySelector('[data-bcc-act="snapshots"]').click();
      await wait(40);
      document.querySelector("[data-sub-recover]").click();
      await wait(40);
      const recoverFail = toast();

      // 7) online-install fail -> error toast, 0 events
      document.querySelector('[data-bcc-tab="online"]').click();
      await wait(40);
      document.querySelector('[data-bcc-online-install="skin-12345678"]').click();
      await wait(40);
      const onlineFail = { ...toast(), events: galleryEvents };

      // 8) repair partial fail -> error toast AND preserves diagnosis update!
      document.querySelector('[data-bcc-tab="doctor"]').click();
      await wait(40);
      document.querySelector('[data-bcc-act="repair-all"]').click();
      await wait(40);
      const repairFail = { ...toast(), docText: document.querySelector("[data-bcc-doctor-wrap]").textContent };

      // 9) delete fail -> error toast, theme still present
      document.querySelector('[data-bcc-tab="library"]').click();
      await wait(20);
      document.querySelector('[data-bcc-del="t1"]').click();
      await wait(10);
      document.querySelector("[data-sub-confirm]").click();
      await wait(40);
      const delFail = { ...toast(), events: galleryEvents, cardCount: document.querySelectorAll("[data-bcc-lib-grid] .bcc-card").length };

      // 10) Now flip to success for apply/fav/clear/online/recover and verify success path + events!
      mode.apply = "ok"; mode.edit = "ok"; mode.clear = "ok"; mode.onlineInstall = "ok"; mode.recover = "ok"; mode.importSel = "ok"; mode.del = "ok";
      document.querySelector('[data-bcc-apply="t1"]').click();
      await wait(40);
      const applyOk = { ...toast(), events: galleryEvents };

      document.querySelector('[data-bcc-fav="t1"]').click();
      await wait(40);
      const favOk = { ...toast(), pressed: document.querySelector('[data-bcc-fav="t1"]').getAttribute("aria-pressed") };

      // 11) Stale/unknown reply ID must be completely ignored without breaking state
      window.__beauticodeControlCenterReply("unknown-old-id", false, { ok: false, error: "SHOULD_NOT_APPEAR" });
      const afterStaleReply = toast();

      return {
        installed,
        applyFail,
        favFail,
        editFail,
        clearFail,
        importFail,
        recoverFail,
        onlineFail,
        repairFail,
        delFail,
        applyOk,
        favOk,
        afterStaleReply,
      };
    })()`,
  );
  if (!result) return;

  assert.equal(result.installed, "ok");
  assert.equal(result.applyFail.kind, "error");
  assert.match(result.applyFail.text, /目标壁纸校验失败/);
  assert.equal(result.applyFail.events, 0);
  assert.equal(result.applyFail.btnDisabled, false);
  assert.equal(result.applyFail.busy, "");

  assert.equal(result.favFail.kind, "error");
  assert.match(result.favFail.text, /元数据写入冲突/);
  assert.equal(result.favFail.pressed, "false");

  assert.equal(result.editFail.kind, "error");
  assert.match(result.editFail.text, /元数据写入冲突/);

  assert.equal(result.clearFail.kind, "error");
  assert.match(result.clearFail.text, /清除失败/);
  assert.equal(result.clearFail.events, 0);

  assert.equal(result.importFail.kind, "error");
  assert.equal(result.importFail.editable, true);
  assert.match(result.importFail.text, /导入媒体损坏/);
  assert.equal(result.importFail.events, 0);

  assert.equal(result.recoverFail.kind, "error");
  assert.match(result.recoverFail.text, /快照恢复失败/);

  assert.equal(result.onlineFail.kind, "error");
  assert.match(result.onlineFail.text, /下载校验失败/);
  assert.equal(result.onlineFail.events, 0);

  assert.equal(result.repairFail.kind, "error");
  assert.match(result.repairFail.text, /部分客户端修复失败/);
  assert.match(result.repairFail.docText, /updated-from-partial/);

  assert.equal(result.delFail.kind, "error");
  assert.match(result.delFail.text, /删除被拒绝/);
  assert.equal(result.delFail.events, 0);
  assert.equal(result.delFail.cardCount, 1);

  assert.equal(result.applyOk.kind, "ok");
  assert.match(result.applyOk.text, /已应用壁纸一/);
  assert.equal(result.applyOk.events, 1);

  assert.equal(result.favOk.kind, "ok");
  assert.equal(result.favOk.pressed, "true");

  assert.equal(result.afterStaleReply.kind, "ok");
  assert.equal(result.afterStaleReply.text.includes("SHOULD_NOT_APPEAR"), false);
});
