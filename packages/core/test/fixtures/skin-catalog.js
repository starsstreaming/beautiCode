const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "61".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const VALID_PNG_V2 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
    "0000008074455874436f6d6d656e7400" +
    "62".repeat(120) +
    "000000000000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

// Minimal valid MP4 box stream (ftyp + moov + mdat) passing validateVideoFile magic checks.
const VALID_MP4 = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftypisom", "ascii"),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from("isommp41", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x08]),
  Buffer.from("moov", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x10]),
  Buffer.from("mdat", "ascii"),
  Buffer.alloc(8, 0x00),
]);

function makeMockFetch({ delayMs = 0, failMedia = false, pngBytes = VALID_PNG } = {}) {
  const urls = [];
  const skins = {
    "skin-12345678": {
      id: "skin-12345678",
      name: "樱花物语",
      type: "image",
      status: "approved",
      source: "hnnulwh",
      sourceSkinId: "skin-12345678",
      sourceVersion: "v1",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
    "skin-87654321": {
      id: "skin-87654321",
      name: "极光动态",
      type: "video",
      status: "approved",
      source: "hnnulwh",
      sourceSkinId: "skin-87654321",
      sourceVersion: "v2",
      updatedAt: "2026-12-24T00:00:00.000Z",
    },
  };
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    urls.push(url);
    if (init.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    const parsed = new URL(url);
    const makeResp = (body, headers, status = 200) => {
      const resp = new Response(body, { status, headers });
      Object.defineProperty(resp, "url", { value: url });
      return resp;
    };
    if (parsed.pathname === "/api/catalog") {
      return makeResp(JSON.stringify({ skins: Object.values(skins) }), { "content-type": "application/json" });
    }
    const metaMatch = /^\/api\/skins\/(skin-[a-z0-9]+)$/.exec(parsed.pathname);
    if (metaMatch && skins[metaMatch[1]]) {
      return makeResp(JSON.stringify({ skin: skins[metaMatch[1]] }), { "content-type": "application/json" });
    }
    const assetMatch = /^\/api\/skins\/(skin-[a-z0-9]+)\/(image|video)$/.exec(parsed.pathname);
    if (assetMatch) {
      if (failMedia) return makeResp("err", { "content-type": "text/plain" }, 502);
      const part = assetMatch[2];
      return makeResp(
        part === "video" ? VALID_MP4 : pngBytes,
        { "content-type": part === "video" ? "video/mp4" : "image/png" },
      );
    }
    return makeResp("not found", { "content-type": "text/plain" }, 404);
  };
  return { fetchImpl, urls, skins };
}

export { makeMockFetch, VALID_MP4, VALID_PNG, VALID_PNG_V2 };
