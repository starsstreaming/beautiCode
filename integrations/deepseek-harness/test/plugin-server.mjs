import assert from "node:assert/strict";
import http from "node:http";
import { apply } from "../index.mjs";

const TOKEN = "b".repeat(64);

class FakeWebServer {
  routes = new Map();
  registered = [];
  injections = [];

  register(route) {
    this.registered.push(route);
    this.routes.set(route.path, route.handler);
    return () => this.routes.delete(route.path);
  }

  collectIndexInjections() {
    const rows = [];
    for (const contribute of this.injections) contribute(rows);
    return rows;
  }
}

async function createPluginServer(tokenFile, config = {}) {
  const webServer = new FakeWebServer();
  const effects = [];
  apply(
    {
      webServer,
      on(event, contribute) {
        assert.equal(event, "webserver/index-inject");
        webServer.injections.push(contribute);
        return () => webServer.injections.splice(webServer.injections.indexOf(contribute), 1);
      },
      effect(factory) {
        effects.push(factory());
      },
    },
    { tokenFile, ...config },
  );
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://x").pathname;
    const handler = webServer.routes.get(pathname);
    if (!handler) return res.writeHead(404).end();
    try {
      await handler(req, res);
    } catch (error) {
      res.writeHead(error.statusCode || 500).end(String(error.message || error));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    webServer,
    origin: `http://127.0.0.1:${port}`,
    dispose: async () => {
      for (const effect of effects.reverse()) await effect?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function openEvents(origin, clientId, headers = { "Sec-Fetch-Site": "same-origin" }) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      `${origin}/__beauticode/events?clientId=${clientId}`,
      { headers },
      (response) => {
        let data = "";
        response.on("data", (chunk) => {
          data += chunk;
          if (data.includes(": connected")) resolve({ request, response, read: () => data });
        });
      },
    );
    request.on("error", reject);
  });
}

export { TOKEN, createPluginServer, openEvents };
