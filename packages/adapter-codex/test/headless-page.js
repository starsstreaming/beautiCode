import fs from "node:fs/promises";
import path from "node:path";

// Let Chromium reserve its own port. The profile is unique to this test run.
export async function pageForProfile(profile, child, { timeout = 25_000, read = fs.readFile, request = fetch } = {}) {
  const deadline = Date.now() + timeout;
  let stage = "waiting for DevToolsActivePort";
  while (child.exitCode === null && Date.now() < deadline) {
    try {
      const file = await read(path.join(profile, "DevToolsActivePort"), "utf8");
      const [line, browser] = file.split(/\r?\n/);
      const port = Number(line);
      if (!/^\d+$/.test(line) || port <= 0 || port > 65535 || !browser?.startsWith("/devtools/browser/")) {
        throw new Error("incomplete port file");
      }
      const host = "127.0.0.1:" + port;
      stage = "requesting target list";
      const response = await request("http://" + host + "/json/list", {
        signal: AbortSignal.timeout(Math.max(1, Math.min(1000, deadline - Date.now()))),
        redirect: "error",
      });
      stage = "HTTP " + response.status;
      if (response.ok) {
        const targets = await response.json();
        stage += ", pages=" + targets.filter(row => row?.type === "page").length;
        for (const target of targets) {
          if (target?.type !== "page" || typeof target.webSocketDebuggerUrl !== "string") continue;
          let url;
          try { url = new URL(target.webSocketDebuggerUrl); }
          catch { continue; }
          if (url.protocol === "ws:" && url.host === host && !url.username && !url.password &&
              /^\/devtools\/page\/[^/]+$/.test(url.pathname)) return url.href;
        }
      }
    } catch (error) {
      stage = "discovery " + (error.cause?.code || error.name || error.code);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`No page in isolated browser (exit=${child.exitCode}, ${stage})`);
}
