import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { apply } from "../index.mjs";
import {
  createBeauticodeActions,
  registerAgentSurfaces,
  runBgCommand,
} from "../agent.mjs";
import {
  ensureInProcessSession,
  resolveApplyBackend,
  resolvePluginBaseUrl,
  stopInProcessSession,
} from "../host-apply.mjs";
import {
  CONTROL_FILE,
  CONTROL_SCHEMA,
  TRAY_MISSING_MESSAGE,
  TRAY_STARTING_MESSAGE,
  callDshControl,
  inspectLocalMedia,
  isLoopbackControlUrl,
  matchSavedTheme,
  readDshControlFile,
  readSessionHostFile,
  readTrayClaim,
  removeDshControlFile,
  removeSessionHostFile,
  removeTrayClaim,
  stripPathQuotes,
  writeDshControlFile,
  writeSessionHostFile,
  writeTrayClaim,
} from "../control-client.mjs";

const TOKEN = "control-token-for-agent-tests-123456";
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function mp4Fixture() {
  const fileTypeBox = Buffer.alloc(24);
  fileTypeBox.writeUInt32BE(24, 0);
  fileTypeBox.write("ftyp", 4, "ascii");
  fileTypeBox.write("isom", 8, "ascii");
  return fileTypeBox;
}

async function createTempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "beauticode-agent-"));
}

async function writeControl(root, url, token = TOKEN) {
  await writeDshControlFile({
    dataRoot: root,
    url,
    token,
    pid: process.pid,
  });
}

function json(res, status, body) {
  const encoded = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(encoded);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function startFakeTray(handler) {
  const received = [];
  const server = http.createServer(async (req, res) => {
    const authorization = String(req.headers.authorization || "");
    if (authorization !== `Bearer ${TOKEN}`) {
      json(res, 401, { ok: false, error: "请求未授权。" });
      return;
    }
    const url = req.url?.split("?")[0] ?? "";
    let body = {};
    if (req.method !== "GET") body = await readBody(req);
    received.push({ method: req.method, url, body });
    try {
      await handler({ method: req.method, url, body }, res);
    } catch (error) {
      json(res, 500, { ok: false, error: String(error.message || error) });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    received,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("loopback control URLs are accepted and others are rejected", () => {
  assert.equal(isLoopbackControlUrl("http://127.0.0.1:4123"), true);
  assert.equal(isLoopbackControlUrl("http://localhost:4123"), true);
  assert.equal(isLoopbackControlUrl("http://[::1]:4123"), true);
  assert.equal(isLoopbackControlUrl("http://192.168.1.8:4123"), false);
  assert.equal(isLoopbackControlUrl("https://127.0.0.1:4123"), false);
  assert.equal(isLoopbackControlUrl("http://127.0.0.1:4123/apply"), false);
});

test("path quotes and theme matching", () => {
  assert.equal(stripPathQuotes('  "D:\\\\a b.mp4"  '), "D:\\\\a b.mp4");
  assert.equal(stripPathQuotes("'C:\\\\x.png'"), "C:\\\\x.png");
  const themes = [
    { id: "aaa", name: "雨夜写代码" },
    { id: "bbb", name: "海边下午" },
  ];
  assert.equal(matchSavedTheme(themes, "aaa").theme.id, "aaa");
  assert.equal(matchSavedTheme(themes, "海边下午").theme.id, "bbb");
  assert.equal(matchSavedTheme(themes, "雨夜").theme.id, "aaa");
  assert.match(matchSavedTheme(themes, "不存在").error, /未找到主题/);
  assert.match(matchSavedTheme(themes, "").error, /必须提供/);
});

test("inspectLocalMedia requires an absolute regular file", async (t) => {
  const root = await createTempRoot();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const image = path.join(root, "poster.png");
  const video = path.join(root, "clip.mp4");
  const mov = path.join(root, "wallpaper.mov");
  await fs.writeFile(image, PNG_1X1);
  await fs.writeFile(video, mp4Fixture());
  await fs.writeFile(mov, mp4Fixture("MOV"));
  await fs.writeFile(path.join(root, "notes.txt"), "nope");

  assert.equal((await inspectLocalMedia("relative.mp4")).ok, false);
  assert.equal((await inspectLocalMedia(image)).kind, "image");
  assert.equal((await inspectLocalMedia(`"${video}"`)).kind, "video");
  assert.equal((await inspectLocalMedia(mov)).kind, "video");
  assert.match((await inspectLocalMedia(path.join(root, "missing.mp4"))).error, /找不到文件/);
  assert.match((await inspectLocalMedia(path.join(root, "notes.txt"))).error ?? "", /只支持/);
});

test("control file is written atomically and ignored when the pid is dead", async (t) => {
  const root = await createTempRoot();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = await writeDshControlFile({
    dataRoot: root,
    url: "http://127.0.0.1:34567",
    token: TOKEN,
    pid: process.pid,
  });
  assert.equal(path.basename(file), CONTROL_FILE);
  const live = await readDshControlFile(root);
  assert.equal(live.schema, CONTROL_SCHEMA);
  assert.equal(live.url, "http://127.0.0.1:34567");
  assert.equal(live.token, TOKEN);

  await writeDshControlFile({
    dataRoot: root,
    url: "http://127.0.0.1:34567",
    token: TOKEN,
    pid: 2_147_483_647,
  });
  assert.equal(await readDshControlFile(root), null);
  const dead = await readDshControlFile(root, { allowDead: true });
  assert.equal(dead.pid, 2_147_483_647);

  assert.equal(await removeDshControlFile({ dataRoot: root, pid: process.pid }), false);
  assert.equal(await removeDshControlFile({ dataRoot: root, pid: 2_147_483_647 }), true);
});

test("callDshControl requires a live tray and rejects non-loopback files", async (t) => {
  const root = await createTempRoot();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(
    () => callDshControl(root, { method: "GET", path: "/status" }),
    (error) => error.message === TRAY_MISSING_MESSAGE,
  );
  await fs.writeFile(
    path.join(root, CONTROL_FILE),
    JSON.stringify({
      schema: CONTROL_SCHEMA,
      host: "dsh",
      pid: process.pid,
      url: "http://192.168.1.8:9",
      token: TOKEN,
    }),
  );
  assert.equal(await readDshControlFile(root), null);
});

test("tools and slash commands reuse the tray apply routes", async (t) => {
  const root = await createTempRoot();
  const image = path.join(root, "wall.png");
  const video = path.join(root, "bg.mp4");
  await fs.writeFile(image, PNG_1X1);
  await fs.writeFile(video, mp4Fixture());
  const themes = [{ id: "theme-rain", name: "雨夜写代码", type: "video" }];
  const tray = await startFakeTray(({ url, body }, res) => {
    if (url === "/health") {
      json(res, 200, { ok: true, open: true, hostReady: true });
      return;
    }
    if (url === "/apply/image") {
      json(res, 200, { ok: true, generation: 4, mode: "image" });
      return;
    }
    if (url === "/apply/video") {
      json(res, 200, { ok: true, generation: 5, mode: "video" });
      return;
    }
    if (url === "/theme/apply") {
      const type = body.input.type;
      json(res, 200, {
        ok: true,
        generation: type === "video" ? 5 : 4,
        mode: type,
        theme: {
          id: `theme-${type}`,
          name: body.name,
          type,
        },
      });
      return;
    }
    if (url === "/apply/clear") {
      json(res, 200, { ok: true, generation: 6, mode: "clear" });
      return;
    }
    if (url === "/status") {
      json(res, 200, {
        ok: true,
        hostReady: true,
        sessions: 1,
        fish: false,
        muted: true,
        tone: "dark",
        manifest: { background: { type: "video" } },
      });
      return;
    }
    if (url === "/theme/list") {
      json(res, 200, { ok: true, themes });
      return;
    }
    if (url === "/theme/use") {
      json(res, 200, { ok: true, generation: 7, mode: "video" });
      return;
    }
    if (url === "/mode/fish") {
      json(res, 200, { ok: true, fish: body.enabled === true });
      return;
    }
    json(res, 404, { ok: false, error: "未找到请求的资源。" });
  });
  t.after(async () => {
    await tray.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeControl(root, tray.url);

  const actions = createBeauticodeActions(root);
  assert.equal((await actions.applyImage(image)).message, "已将「wall」设为背景。");
  assert.equal((await actions.applyVideo({ path: video, startAt: 12 })).ok, true);
  assert.equal((await actions.useTheme("雨夜")).theme.id, "theme-rain");
  assert.equal((await actions.setFish(true)).fish, true);
  assert.match(await runBgCommand(root, ""), /背景：视频/);
  assert.equal(await runBgCommand(root, `"${image}"`), "已将「wall」设为背景。");

  const videoApply = tray.received.find(
    (item) => item.url === "/theme/apply" && item.body.input.type === "video",
  );
  assert.equal(videoApply.body.name, "bg");
  assert.equal(videoApply.body.input.videoPath, video);
  assert.equal(videoApply.body.input.startAt, 12);
  assert.equal(videoApply.body.input.source, "local");
  const themeUse = tray.received.find((item) => item.url === "/theme/use");
  assert.equal(themeUse.body.id, "theme-rain");

  await assert.rejects(
    () => actions.applyVideo({ path: image }),
    /只接受 \.mp4 \/ \.mov/,
  );
});

test("failed apply preserves source mode and phase timings for diagnostics", async (t) => {
  const root = await createTempRoot();
  const image = path.join(root, "wall.png");
  await fs.writeFile(image, PNG_1X1);
  const tray = await startFakeTray(({ url }, res) => {
    if (url === "/health") {
      json(res, 200, { ok: true, open: true, hostReady: true });
      return;
    }
    if (url === "/theme/apply") {
      json(res, 200, {
        ok: false,
        error: "renderer failed",
        sourceMode: "local",
        timings: { totalMs: 1400, phases: { rendererVerify: 1200, rollback: 30 } },
      });
      return;
    }
    json(res, 404, { ok: false, error: "not found" });
  });
  t.after(async () => {
    await tray.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeControl(root, tray.url);

  await assert.rejects(
    () => createBeauticodeActions(root).applyImage(image),
    (error) => {
      assert.equal(error.sourceMode, "local");
      assert.equal(error.timings.phases.rendererVerify, 1200);
      assert.equal(error.timings.phases.rollback, 30);
      return true;
    },
  );
});

test("plugin registers tools and commands through optional inject", async (t) => {
  const root = await createTempRoot();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const tools = [];
  const commands = [];
  const injected = [];
  const ctx = {
    inject(deps, callback) {
      injected.push(deps);
      callback({
        tools: {
          register(definition) {
            tools.push(definition);
            return () => {};
          },
        },
        commands: {
          register(definition) {
            commands.push(definition);
            return () => {};
          },
        },
        get() {
          return undefined;
        },
      });
    },
  };
  registerAgentSurfaces(ctx, { dataRoot: root });
  assert.deepEqual(injected, [["tools"], ["commands"]]);
  assert.ok(tools.some((tool) => tool.name === "beauticode_apply_video"));
  assert.ok(tools.some((tool) => tool.name === "beauticode_theme_use"));
  assert.deepEqual(
    commands.map((command) => command.name),
    ["bg", "bg-theme", "bg-clear"],
  );
  assert.equal(typeof tools[0].output.render, "function");
  assert.ok(Number.isFinite(tools[0].timeoutMs));
});

test("empty /bg works without a tray by starting the in-process session", async (t) => {
  const root = await createTempRoot();
  const options = { dataRoot: root, baseUrl: "http://127.0.0.1:1" };
  t.after(async () => {
    await stopInProcessSession(root);
    await fs.rm(root, { recursive: true, force: true });
  });
  const text = await runBgCommand(options, "   ");
  assert.match(text, /背景：无/);
  assert.match(text, /\/bg-theme/);
});

test("in-process apply imports a video without the tray", async (t) => {
  const root = await createTempRoot();
  const dataRoot = path.join(root, "data");
  const image = path.join(root, "wall.png");
  const video = path.join(root, "bg.mp4");
  await fs.writeFile(image, PNG_1X1);
  await fs.writeFile(video, mp4Fixture());

  let current = null;
  let modes = { fish: false, muted: true, tone: "dark" };
  const server = http.createServer(async (req, res) => {
    const authorization = String(req.headers.authorization || "");
    if (!/^Bearer [a-f0-9]{64}$/.test(authorization)) {
      json(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    if (req.url === "/__beauticode/apply" && req.method === "POST") {
      current = await readBody(req);
      json(res, 200, { ok: true });
      return;
    }
    if (req.url === "/__beauticode/mode" && req.method === "POST") {
      modes = { ...modes, ...(await readBody(req)) };
      json(res, 200, { ok: true, modes });
      return;
    }
    if (req.url === "/__beauticode/status" && req.method === "GET") {
      json(res, 200, {
        ok: true,
        connectedClients: 1,
        current,
        readyClients: current ? 1 : 0,
        failedClients: 0,
        visibleClients: current && current.media !== "clear" ? 1 : 0,
        modeReadyClients: 1,
        blockedClients: 0,
        resolvedTone: "dark",
        modes,
        playback: null,
      });
      return;
    }
    json(res, 404, { ok: false });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await stopInProcessSession(dataRoot);
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });

  const actions = createBeauticodeActions({ dataRoot, baseUrl });
  const applied = await actions.applyVideo({ path: video, poster: image });
  assert.equal(applied.ok, true);
  assert.equal(applied.mode, "video");
  assert.equal(current.media, "video");
  assert.match(String(current.videoUrl), /^http:\/\/127\.0\.0\.1:\d+\//);
  const status = await actions.status();
  assert.equal(status.background?.type, "video");
  assert.equal(status.background?.source?.kind, "local");
  assert.equal(status.background?.video, undefined);
  assert.deepEqual((await fs.readdir(path.join(dataRoot, "active"))).sort(), [
    "background.json",
    "poster.png",
  ]);
});

test("prompt section failure does not prevent tool registration", () => {
  const tools = [];
  registerAgentSurfaces(
    {
      inject(deps, callback) {
        if (!deps.includes("tools")) return;
        callback({
          tools: {
            register(definition) {
              tools.push(definition);
              return () => {};
            },
          },
          get() {
            throw new Error("systemPrompt unavailable");
          },
        });
      },
    },
    { dataRoot: os.tmpdir() },
  );
  assert.ok(tools.some((tool) => tool.name === "beauticode_apply_video"));
});

test("page bridge still loads when inject is absent", async (t) => {
  const root = await createTempRoot();
  const tokenFile = path.join(root, "token");
  await fs.writeFile(tokenFile, "b".repeat(64));
  const routes = new Map();
  apply(
    {
      webServer: {
        register(route) {
          routes.set(route.path, route.handler);
          return () => routes.delete(route.path);
        },
      },
      on() { return () => {}; },
      effect(factory) {
        return factory();
      },
    },
    { tokenFile },
  );
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.ok(routes.has("/__beauticode/apply"));
  assert.ok(routes.has("/__beauticode/version"));
});

test("tray claim and session-host files ignore dead pids", async (t) => {
  const root = await createTempRoot();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeTrayClaim({ dataRoot: root, pid: process.pid });
  const liveClaim = await readTrayClaim(root);
  assert.equal(liveClaim.pid, process.pid);
  await writeSessionHostFile({
    dataRoot: root,
    host: "dsh",
    url: "http://127.0.0.1:9",
    token: TOKEN,
    pid: process.pid,
  });
  const liveHost = await readSessionHostFile(root);
  assert.equal(liveHost.host, "dsh");
  assert.equal(liveHost.pid, process.pid);
  assert.equal(await removeTrayClaim({ dataRoot: root, pid: process.pid }), true);
  assert.equal(await readTrayClaim(root), null);
  assert.equal(await removeSessionHostFile({ dataRoot: root, pid: process.pid }), true);
  assert.equal(await readSessionHostFile(root), null);
});

test("resolveApplyBackend waits for a tray claim to become a live tray", async (t) => {
  const root = await createTempRoot();
  const tray = await startFakeTray(async ({ url }, res) => {
    if (url === "/health") {
      json(res, 200, { ok: true });
      return;
    }
    json(res, 404, { ok: false });
  });
  t.after(async () => {
    await tray.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeTrayClaim({ dataRoot: root, pid: process.pid });
  setTimeout(() => {
    void writeControl(root, tray.url);
  }, 150);
  const backend = await resolveApplyBackend({
    dataRoot: root,
    baseUrl: "http://127.0.0.1:1",
  });
  assert.equal(backend.kind, "tray");
});

test("resolveApplyBackend refuses in-process start while a live tray claim remains", async (t) => {
  const root = await createTempRoot();
  t.after(async () => {
    await stopInProcessSession(root);
    await fs.rm(root, { recursive: true, force: true });
  });
  await writeTrayClaim({ dataRoot: root, pid: process.pid });
  await assert.rejects(
    () => resolveApplyBackend({ dataRoot: root, baseUrl: "http://127.0.0.1:1" }),
    (error) => error.message === TRAY_STARTING_MESSAGE && error.code === "TRAY_CLAIMED",
  );
});

test("A03: resolvePluginBaseUrl handles dynamic server port, observed port, fixed port and 3080 fallback", () => {
  assert.equal(resolvePluginBaseUrl({ webServer: { port: 0 } }, null), "http://127.0.0.1:3080");
  assert.equal(resolvePluginBaseUrl({ webServer: { port: 4512 } }, null), "http://127.0.0.1:4512");
  assert.equal(
    resolvePluginBaseUrl({ webServer: { port: 0, server: { address: () => ({ port: 43210 }) } } }, null),
    "http://127.0.0.1:43210",
  );
  assert.equal(resolvePluginBaseUrl({ webServer: { port: 0 } }, 43210), "http://127.0.0.1:43210");
  assert.equal(resolvePluginBaseUrl({}, null), "http://127.0.0.1:3080");
});

test("A03: ephemeral port observed after registration reaches page UI, agent tools, slash commands, and recycles session on port change", async (t) => {
  const root = await createTempRoot();
  const dataRoot = path.join(root, "hosts", "dsh");
  const tokenFile = path.join(dataRoot, "dsh-bridge.token");
  await fs.mkdir(dataRoot, { recursive: true });
  const routes = new Map();
  const tools = new Map();
  const commands = new Map();
  const statusHitsA = [];
  const statusHitsB = [];
  const applyHitsA = [];
  const applyHitsB = [];

  const startBridgeServer = async (statusHits, applyHits) => {
    const server = http.createServer(async (req, res) => {
      const pathname = (req.url || "/").split("?")[0];
      if (pathname === "/__beauticode/status" && req.method === "GET") {
        statusHits.push(req.socket.localPort);
        json(res, 200, {
          ok: true,
          connectedClients: 1,
          current: null,
          readyClients: 0,
          failedClients: 0,
          visibleClients: 0,
          modeReadyClients: 1,
          blockedClients: 0,
          resolvedTone: "dark",
          modes: { fish: false, muted: true, tone: "dark" },
          playback: null,
        });
        return;
      }
      if (pathname === "/__beauticode/apply" && req.method === "POST") {
        applyHits.push(req.socket.localPort);
        json(res, 200, { ok: true });
        return;
      }
      const handler = routes.get(pathname);
      if (handler) {
        await handler(req, res);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return server;
  };

  const ctx = {
    webServer: {
      port: 0,
      register(route) {
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    on() { return () => {}; },
    effect(factory) { return factory(); },
    inject(deps, callback) {
      callback({
        tools: {
          register(def) {
            tools.set(def.name, def);
            return () => tools.delete(def.name);
          },
        },
        commands: {
          register(def) {
            commands.set(def.name, def);
            return () => commands.delete(def.name);
          },
        },
        get() { return undefined; },
      });
    },
  };

  // Register while port === 0 and before any request arrives.
  apply(ctx, { tokenFile });

  const serverA = await startBridgeServer(statusHitsA, applyHitsA);
  const portA = serverA.address().port;
  const serverB = await startBridgeServer(statusHitsB, applyHitsB);
  const portB = serverB.address().port;
  t.after(async () => {
    await stopInProcessSession(dataRoot);
    await new Promise((resolve) => serverA.close(resolve));
    await new Promise((resolve) => serverB.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });

  // 1. First page request arrives on ephemeral portA -> observes portA.
  const uiStatusRes = await fetch(`http://127.0.0.1:${portA}/__beauticode/ui/status`, {
    headers: { host: `127.0.0.1:${portA}`, origin: `http://127.0.0.1:${portA}` },
  });
  assert.equal(uiStatusRes.status, 200);
  assert.ok(statusHitsA.includes(portA), "page UI status should use observed ephemeral portA");

  // 2. Agent tool uses observed portA (not frozen 3080) and reuses the open session.
  const sessionOnA = await ensureInProcessSession({ dataRoot, baseUrl: `http://127.0.0.1:${portA}` });
  const hitsBeforeTool = statusHitsA.length;
  const statusTool = tools.get("beauticode_status");
  assert.ok(statusTool);
  const toolOut = await statusTool.execute({}, {});
  assert.equal(toolOut.ok, true);
  assert.ok(statusHitsA.length > hitsBeforeTool, "agent tool should talk to portA");
  assert.equal(sessionOnA.isOpen, true);

  // 3. Slash command uses observed portA (not frozen 3080).
  const hitsBeforeCmd = statusHitsA.length;
  const bgCmd = commands.get("bg");
  assert.ok(bgCmd);
  const cmdOut = await bgCmd.handler({ rawInput: "" });
  assert.equal(cmdOut.kind, "success");
  assert.ok(statusHitsA.length > hitsBeforeCmd, "slash command should talk to portA");

  // 4. Port changes to portB: old session on portA is closed cleanly and new session uses portB.
  const uiStatusB = await fetch(`http://127.0.0.1:${portB}/__beauticode/ui/status`, {
    headers: { host: `127.0.0.1:${portB}`, origin: `http://127.0.0.1:${portB}` },
  });
  assert.equal(uiStatusB.status, 200);
  assert.equal(sessionOnA.isOpen, false, "superseded session on portA must be stopped cleanly");
  assert.ok(statusHitsB.includes(portB), "page UI should switch to portB");

  const hitsBeforeCmdB = statusHitsB.length;
  const cmdOutB = await bgCmd.handler({ rawInput: "" });
  assert.equal(cmdOutB.kind, "success");
  assert.ok(statusHitsB.length > hitsBeforeCmdB, "slash command should switch to portB");
});

test("A03 rework: concurrent port switch, chained switches, dispose mid-start, and start failure retry never deadlock", async (t) => {
  const root = await createTempRoot();
  const dataRoot = path.join(root, "hosts", "dsh");
  await fs.mkdir(dataRoot, { recursive: true });
  t.after(async () => {
    await stopInProcessSession(dataRoot);
    await fs.rm(root, { recursive: true, force: true });
  });

  const makeDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  // 1. Codex review counterexample: start(3080) paused -> port switches to 43210 concurrently -> release 3080.
  // Both callers MUST resolve to the 43210 session; 3080 stopped exactly once; 43210 started and open.
  {
    const events = [];
    const gate3080 = makeDeferred();
    let currentPort = 3080;
    const fakeDeps = {
      hasLiveTray: async () => false,
      hasLiveTrayClaim: async () => false,
      loadAdapter: async () => ({
        toChineseErrorMessage: (err) => err instanceof Error ? err.message : String(err),
        DshSession: class FakeSession {
          constructor(opts) {
            this.baseUrl = opts.baseUrl;
            this.port = Number(new URL(opts.baseUrl).port);
            this.isOpen = false;
            this.stopCount = 0;
          }
          async start() {
            events.push(`start:${this.port}`);
            if (this.port === 3080) await gate3080.promise;
            this.isOpen = true;
          }
          async stop() {
            this.stopCount += 1;
            this.isOpen = false;
            events.push(`stop:${this.port}`);
          }
        },
      }),
    };

    const req1 = ensureInProcessSession({
      dataRoot,
      getBaseUrl: () => `http://127.0.0.1:${currentPort}`,
      _deps: fakeDeps,
    });
    await new Promise((r) => setTimeout(r, 15));
    currentPort = 43210;
    const req2 = ensureInProcessSession({
      dataRoot,
      getBaseUrl: () => `http://127.0.0.1:${currentPort}`,
      _deps: fakeDeps,
    });
    await new Promise((r) => setTimeout(r, 15));
    gate3080.resolve();

    const [s1, s2] = await Promise.race([
      Promise.all([req1, req2]),
      new Promise((_, rej) => setTimeout(() => rej(new Error("A03 concurrent port switch deadlocked")), 1_000)),
    ]);
    assert.equal(s1, s2);
    assert.equal(s1.port, 43210);
    assert.equal(s1.isOpen, true);
    assert.deepEqual(events, ["start:3080", "stop:3080", "start:43210"]);
    await stopInProcessSession(dataRoot);
    assert.equal(s1.isOpen, false);
  }

  // 2. Chained rapid port switches during startup (3080 -> 43210 -> 54321): 43210 skipped, all 3 resolve to 54321.
  {
    const events = [];
    const gate3080 = makeDeferred();
    const fakeDeps = {
      hasLiveTray: async () => false,
      hasLiveTrayClaim: async () => false,
      loadAdapter: async () => ({
        toChineseErrorMessage: (err) => String(err),
        DshSession: class FakeSession {
          constructor(opts) {
            this.port = Number(new URL(opts.baseUrl).port);
            this.isOpen = false;
          }
          async start() {
            events.push(`start:${this.port}`);
            if (this.port === 3080) await gate3080.promise;
            this.isOpen = true;
          }
          async stop() {
            this.isOpen = false;
            events.push(`stop:${this.port}`);
          }
        },
      }),
    };

    const p1 = ensureInProcessSession({ dataRoot, baseUrl: "http://127.0.0.1:3080", _deps: fakeDeps });
    await new Promise((r) => setTimeout(r, 10));
    const p2 = ensureInProcessSession({ dataRoot, baseUrl: "http://127.0.0.1:43210", _deps: fakeDeps });
    const p3 = ensureInProcessSession({ dataRoot, baseUrl: "http://127.0.0.1:54321", _deps: fakeDeps });
    gate3080.resolve();

    const [s1, s2, s3] = await Promise.race([
      Promise.all([p1, p2, p3]),
      new Promise((_, rej) => setTimeout(() => rej(new Error("chained port switch deadlocked")), 1_000)),
    ]);
    assert.equal(s1, s2);
    assert.equal(s2, s3);
    assert.equal(s3.port, 54321);
    assert.equal(s3.isOpen, true);
    assert.deepEqual(events, ["start:3080", "stop:3080", "start:54321"]);
    await stopInProcessSession(dataRoot);
  }

  // 3. Explicit dispose (stopInProcessSession) mid-start stops the started session once and rejects caller cleanly.
  {
    const events = [];
    const gate = makeDeferred();
    const fakeDeps = {
      hasLiveTray: async () => false,
      hasLiveTrayClaim: async () => false,
      loadAdapter: async () => ({
        toChineseErrorMessage: (err) => String(err),
        DshSession: class FakeSession {
          constructor(opts) {
            this.port = Number(new URL(opts.baseUrl).port);
            this.isOpen = false;
          }
          async start() {
            events.push(`start:${this.port}`);
            await gate.promise;
            this.isOpen = true;
          }
          async stop() {
            this.isOpen = false;
            events.push(`stop:${this.port}`);
          }
        },
      }),
    };

    const starting = ensureInProcessSession({ dataRoot, baseUrl: "http://127.0.0.1:3081", _deps: fakeDeps });
    await new Promise((r) => setTimeout(r, 10));
    const stopping = stopInProcessSession(dataRoot);
    gate.resolve();
    await stopping;
    await assert.rejects(starting, (err) => err?.code === "DSH_SESSION_DISPOSED");
    assert.deepEqual(events, ["start:3081", "stop:3081"]);
  }

  // 4. Old-port start failure followed by clean retry succeeds; failure of superseded old port does not block new port.
  {
    const events = [];
    let fail3082 = true;
    const fakeDeps = {
      hasLiveTray: async () => false,
      hasLiveTrayClaim: async () => false,
      loadAdapter: async () => ({
        toChineseErrorMessage: (err) => err instanceof Error ? err.message : String(err),
        DshSession: class FakeSession {
          constructor(opts) {
            this.port = Number(new URL(opts.baseUrl).port);
            this.isOpen = false;
          }
          async start() {
            events.push(`start:${this.port}`);
            if (this.port === 3082 && fail3082) {
              throw new Error("port 3082 refused");
            }
            this.isOpen = true;
          }
          async stop() {
            this.isOpen = false;
            events.push(`stop:${this.port}`);
          }
        },
      }),
    };

    await assert.rejects(
      () => ensureInProcessSession({ dataRoot, baseUrl: "http://127.0.0.1:3082", _deps: fakeDeps }),
      /port 3082 refused/,
    );
    fail3082 = false;
    const retried = await ensureInProcessSession({ dataRoot, baseUrl: "http://127.0.0.1:3082", _deps: fakeDeps });
    assert.equal(retried.port, 3082);
    assert.equal(retried.isOpen, true);
    await stopInProcessSession(dataRoot);
  }
});
