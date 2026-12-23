import http from "node:http";
import fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { changeLibrary, checkMedia, inspectLibrary } from "./theme-library.mjs";
import { runDoctor } from "./index.mjs";

const assets = new Map([
  ["", "text/html"], ["index.html", "text/html"], ["doctor.html", "text/html"],
  ["manager.css", "text/css"], ["doctor.css", "text/css"],
  ["manager-preview.js", "text/javascript"], ["manager-format.js", "text/javascript"],
  ["manager-list.js", "text/javascript"], ["manager-detail.js", "text/javascript"],
  ["manager.js", "text/javascript"], ["doctor.js", "text/javascript"], ["relink.js", "text/javascript"],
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

export async function serveManager(store, host, { readOnly = false, customRoot = true, diagnose = runDoctor } = {}) {
  const prefix = "/" + randomBytes(24).toString("hex") + "/";
  let origin, diagnosis;
  const previews = new Map();
  function remember({ rows, view }) {
    if (!readOnly) {
      previews.set(view.revision, rows);
      if (previews.size > 8) previews.delete(previews.keys().next().value);
    }
    return { ...view, customRoot };
  }
  const server = http.createServer({ requestTimeout: 15_000 }, async (req, res) => {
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
      if (req.method === "POST" && route === "change" && !readOnly && req.headers.origin === origin &&
          /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || "")) {
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 65536) return send(413, { error: "请求过大。" });
        }
        const request = JSON.parse(body);
        return send(200, await changeLibrary(store, host, request, remember));
      }
      if (req.method !== "GET") return send(405, { error: "不支持此操作。" });
      if (route === "diagnosis") {
        diagnosis ??= Promise.resolve().then(() => diagnose()).finally(() => { diagnosis = null; });
        return send(200, await diagnosis);
      }
      if (route === "library") {
        return send(200, remember(await inspectLibrary(store, host)));
      }
      if (readOnly && !["doctor.html", "doctor.css", "doctor.js", "relink.js"].includes(route)) return send(403, {});
      const match = /^preview\/(\d+)\?v=([a-f0-9]{64})$/.exec(route);
      const row = match && previews.get(match[2])?.[+match[1]];
      if (row) {
        await streamPreview(req, res, row);
        return;
      }
      if (!assets.has(route)) return send(404, {});
      const bytes = await fs.readFile(new URL("./manager/" + (route || "index.html"), import.meta.url));
      res.writeHead(200, { "Content-Type": assets.get(route) + "; charset=utf-8" }).end(bytes);
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const message = /^[\p{Script=Han}0-9–，。、 ]+$/u.test(error.message) ? error.message : "操作失败，请检查主题、磁盘空间和访问权限后刷新。";
      send(409, { error: message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = "http://127.0.0.1:" + server.address().port;
  return { server, url: origin + prefix + (readOnly ? "doctor.html" : "") };
}
