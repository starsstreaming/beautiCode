import http from "node:http";
import fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { changeLibrary, checkMedia, inspectLibrary, openLibrary } from "./theme-library.mjs";
import { recoverDeleted } from "./theme-recovery.mjs";
import { executeRepairAction } from "./control-actions.mjs";
import { HOSTS, runDoctor } from "./index.mjs";

const assets = new Map([
  ["", "text/html"], ["index.html", "text/html"], ["doctor.html", "text/html"],
  ["manager.css", "text/css"], ["doctor.css", "text/css"],
  ["manager-preview.js", "text/javascript"], ["manager-format.js", "text/javascript"],
  ["manager-list.js", "text/javascript"], ["manager-detail.js", "text/javascript"],
  ["manager.js", "text/javascript"], ["control-center.js", "text/javascript"],
  ["doctor.js", "text/javascript"], ["relink.js", "text/javascript"],
]);

async function streamPreview(req, res, row) {
  const media = await checkMedia(row.manifest.background.type, row.file);
  const handle = await fs.open(media.filePath, "r");
  try {
    const info = await handle.stat();
    if (info.dev !== media.device || info.ino !== media.inode || info.size !== media.size || info.mtimeMs !== media.mtimeMs) {
      throw new Error("Media changed.");
    }
    if (info.size <= 0) throw new Error("媒体为空。");
    let start = 0, end = info.size - 1;
    if (req.headers.range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      start = Number(match?.[1]);
      if (match?.[1] === "") start = Math.max(0, info.size - Number(match[2]));
      else if (match?.[2]) end = Math.min(end, Number(match[2]));
      if (!Number.isSafeInteger(start) || start > end) {
        res.writeHead(416, { "Content-Range": "bytes */" + info.size }).end();
        return;
      }
      res.statusCode = 206;
      res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + info.size);
    }
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", media.mime || "video/mp4");
    res.setHeader("Content-Length", end - start + 1);
    await pipeline(handle.createReadStream({ start, end }), res);
  } finally {
    await handle.close();
  }
}

async function readJsonBody(req) {
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 65536) {
      const error = new Error("请求过大。");
      error.statusCode = 413;
      throw error;
    }
  }
  return JSON.parse(body);
}

export async function serveManager(store, host, {
  readOnly = false,
  customRoot = true,
  diagnose = runDoctor,
  openHostStore = openLibrary,
  repairAction = executeRepairAction,
} = {}) {
  const prefix = "/" + randomBytes(24).toString("hex") + "/";
  let origin, diagnosis;
  const previews = new Map();
  const stores = new Map([[host, store]]);

  function resolveHost(requested) {
    if (!requested || requested === host) return host;
    if (customRoot || !HOSTS.includes(requested)) throw new Error("未知客户端。");
    return requested;
  }

  function storeFor(targetHost) {
    if (!stores.has(targetHost)) stores.set(targetHost, openHostStore(targetHost));
    return stores.get(targetHost);
  }

  function rememberFor(targetHost) {
    return ({ rows, view }) => {
      if (!readOnly) {
        const key = `${targetHost}:${view.revision}`;
        previews.set(key, rows);
        if (previews.size > 16) previews.delete(previews.keys().next().value);
        if (targetHost !== host) {
          for (const theme of view.themes) {
            if (theme.preview) theme.preview += `&host=${encodeURIComponent(targetHost)}`;
          }
        }
      }
      return { ...view, customRoot, multiHost: !customRoot && !readOnly };
    };
  }

  const server = http.createServer({ requestTimeout: 120_000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const send = (code, value) => res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(value));
    try {
      if (!origin || "http://" + req.headers.host !== origin || !req.url.startsWith(prefix) ||
          (req.headers.origin && req.headers.origin !== origin) || req.headers["sec-fetch-site"] === "cross-site") {
        return send(403, { error: "拒绝外部请求。" });
      }
      const route = req.url.slice(prefix.length);
      const parsedUrl = new URL("http://127.0.0.1/" + route);
      const pathname = parsedUrl.pathname.slice(1);
      const isJsonPost = req.method === "POST" && !readOnly && req.headers.origin === origin &&
        /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || "");

      if (pathname === "change" && isJsonPost) {
        const request = await readJsonBody(req);
        const targetHost = resolveHost(request.host || parsedUrl.searchParams.get("host"));
        return send(200, await changeLibrary(storeFor(targetHost), targetHost, request, rememberFor(targetHost)));
      }
      if (pathname === "repair" && isJsonPost) {
        const request = await readJsonBody(req);
        if (customRoot && request.action !== "recover" && request.action !== "pick-relink") {
          return send(403, { error: "独立目录模式下仅支持主题修复和恢复。" });
        }
        const result = await repairAction(request, {
          diagnose,
          openStore: targetHost => storeFor(resolveHost(targetHost)),
        });
        return send(200, result);
      }
      if (req.method !== "GET") return send(405, { error: "不支持此操作。" });
      if (pathname === "ping") {
        return send(200, { ok: true, controlCenter: !readOnly, host, customRoot });
      }
      if (pathname === "diagnosis") {
        diagnosis ??= Promise.resolve().then(() => diagnose()).finally(() => { diagnosis = null; });
        return send(200, await diagnosis);
      }
      if (pathname === "library") {
        const targetHost = resolveHost(parsedUrl.searchParams.get("host"));
        return send(200, rememberFor(targetHost)(await inspectLibrary(storeFor(targetHost), targetHost)));
      }
      if (pathname === "snapshots") {
        if (readOnly) return send(403, { error: "只读模式不支持恢复快照查询。" });
        const targetHost = resolveHost(parsedUrl.searchParams.get("host"));
        const targetStore = storeFor(targetHost);
        if (targetStore.stateFile) return send(200, { host: targetHost, supported: false, snapshots: [] });
        const list = await recoverDeleted(targetStore, {});
        return send(200, { host: targetHost, supported: true, ...list });
      }
      if (readOnly && !["doctor.html", "doctor.css", "doctor.js", "relink.js"].includes(pathname)) return send(403, {});
      const match = /^preview\/(\d+)$/.exec(pathname);
      if (match) {
        const rev = parsedUrl.searchParams.get("v");
        const targetHost = resolveHost(parsedUrl.searchParams.get("host"));
        const row = rev && /^[a-f0-9]{64}$/.test(rev) ? previews.get(`${targetHost}:${rev}`)?.[+match[1]] : null;
        if (row) {
          await streamPreview(req, res, row);
          return;
        }
      }
      if (!assets.has(pathname)) return send(404, {});
      const bytes = await fs.readFile(new URL("./manager/" + (pathname || "index.html"), import.meta.url));
      res.writeHead(200, { "Content-Type": assets.get(pathname) + "; charset=utf-8" }).end(bytes);
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 409;
      const message = /^[\p{Script=Han}0-9A-Za-z–—（）()，。、·:： ]+$/u.test(error?.message || "")
        ? error.message
        : "操作失败，请检查主题、磁盘空间和访问权限后刷新。";
      send(status, { error: message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = "http://127.0.0.1:" + server.address().port;
  return { server, url: origin + prefix + (readOnly ? "doctor.html" : "") };
}
