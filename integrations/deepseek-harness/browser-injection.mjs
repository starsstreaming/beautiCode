import crypto from "node:crypto";
import { loadAdapter } from "./host-apply.mjs";

const SCRIPT_PATHS = [
  "/__beauticode/transport.js",
  "/__beauticode/atmosphere.js",
  "/__beauticode/client.js",
  "/__beauticode/console.js",
  "/__beauticode/gallery.js",
];

function parseLoopbackAuthority(value) {
  if (typeof value !== "string" || value.trim() !== value || /[\s,]/.test(value)) return null;
  const bracketed = /^\[([^\]]+)\](?::([0-9]{1,5}))?$/.exec(value);
  const plain = /^(127\.0\.0\.1|localhost)(?::([0-9]{1,5}))?$/i.exec(value);
  const hostname = bracketed ? `[${bracketed[1].toLowerCase()}]` : plain?.[1]?.toLowerCase();
  if (hostname !== "[::1]" && !/^(?:127\.0\.0\.1|localhost)$/i.test(hostname || "")) return null;
  const port = Number(bracketed?.[2] ?? plain?.[2] ?? "80");
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { key: `${hostname}:${port}` };
}

function parseLoopbackOrigin(value) {
  if (typeof value !== "string" || value === "null") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return parseLoopbackAuthority(url.host);
  } catch {
    return null;
  }
}

export function isAllowedLoopbackHost(value) {
  return Boolean(parseLoopbackAuthority(value));
}

function matchesToken(supplied, expected) {
  return typeof supplied === "string" && /^[a-f0-9]{64}$/.test(supplied) &&
    crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

export function starInvitationRoutes({
  authorize,
  browserInjection,
  readJson,
  sendJson,
  findRenderedClient,
  openStarProject = async () => {
    const { openStarProjectInDefaultBrowser } = await loadAdapter();
    await openStarProjectInDefaultBrowser();
  },
}) {
  let lastGeneration = null;
  let pendingOpenToken = null;
  let opening = false;
  return [
    {
      kind: "exact",
      path: "/__beauticode/star-invitation",
      async handler(req, res) {
        if (req.method !== "POST") return res.writeHead(405).end();
        if (!(await authorize(req))) {
          return sendJson(res, 401, { ok: false, error: "未授权的请求。" });
        }
        const { generation } = await readJson(req);
        if (!Number.isSafeInteger(generation) || generation < 0) {
          return sendJson(res, 400, { ok: false, error: "背景版本无效。" });
        }
        // The adapter signals after its transaction commits. The bridge also
        // requires a live receipt because DSH can commit with no page open.
        if (generation !== lastGeneration && findRenderedClient(generation)) {
          lastGeneration = generation;
          try {
            const { recordConfirmedBackgroundSwitch } = await loadAdapter();
            if (findRenderedClient(generation) && await recordConfirmedBackgroundSwitch()) {
              const client = findRenderedClient(generation);
              if (client) {
                const invitation = { type: "star-invitation" };
                // The desktop key is shared by the host's pages. Only the
                // window receiving this invitation gets the browser-open token.
                if (client.desktop) invitation.openToken = crypto.randomBytes(32).toString("hex");
                client.response.write(`data: ${JSON.stringify(invitation)}\n\n`);
                pendingOpenToken = invitation.openToken ?? null;
              }
            }
          } catch {
            return sendJson(res, 500, { ok: false, error: "无法记录背景切换邀请。" });
          }
        }
        return sendJson(res, 200, { ok: true });
      },
    },
    {
      kind: "exact",
      path: "/__beauticode/ui/star/open",
      async handler(req, res) {
        if (req.method !== "POST") return res.writeHead(405).end();
        if (
          !browserInjection.isSameOrigin(req) || !browserInjection.hasDesktopKey(req) ||
          !pendingOpenToken || !matchesToken(req.headers["x-beauticode-star-open-token"], pendingOpenToken)
        ) {
          return res.writeHead(403).end();
        }
        if (opening) return res.writeHead(409).end();
        opening = true;
        try {
          await openStarProject();
          pendingOpenToken = null;
          return res.writeHead(204, { "cache-control": "no-store" }).end();
        } catch {
          return sendJson(res, 503, { ok: false, error: "无法打开系统默认浏览器。" });
        } finally {
          opening = false;
        }
      },
    },
    {
      kind: "exact",
      path: "/__beauticode/star-invitation.js",
      async handler(req, res) {
        if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
        if (!isAllowedLoopbackHost(req.headers.host)) return res.writeHead(403).end();
        try {
          const { buildStarInvitationExpression } = await loadAdapter();
          const script = buildStarInvitationExpression("dsh");
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "no-store",
            "content-length": Buffer.byteLength(script),
          });
          return res.end(req.method === "HEAD" ? undefined : script);
        } catch {
          return res.writeHead(503).end();
        }
      },
    },
  ];
}

/** The desktop shell forwards requests after removing browser Origin headers. */
export function createBrowserInjection() {
  const desktopKey = crypto.randomBytes(32).toString("hex");
  const hasDesktopKey = (req) => matchesToken(req.headers["x-beauticode-desktop-key"], desktopKey);

  return {
    contribute(table) {
      table.push({ kind: "global", name: "__BEAUTICODE_DESKTOP_KEY__", value: desktopKey });
      for (const src of SCRIPT_PATHS) {
        table.push({ kind: "script-src", placement: "body", src });
      }
    },
    hasDesktopKey,
    isSameOrigin(req) {
      const host = parseLoopbackAuthority(req?.headers?.host);
      if (!host) return false;
      const origin = req.headers.origin;
      if (typeof origin === "string") {
        const parsedOrigin = parseLoopbackOrigin(origin);
        return Boolean(parsedOrigin && parsedOrigin.key === host.key);
      }
      if (req.headers["sec-fetch-site"] === "same-origin") return true;
      return hasDesktopKey(req);
    },
  };
}
