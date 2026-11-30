// Runs src/overture.ts's tile route in workerd (through Miniflare, which
// wrangler installs), with the bucket answered from the test process. Each
// `isolate()` is a fresh worker over the same persisted edge cache, which
// is what a new isolate in one colo sees.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { build } from "esbuild";
import { Miniflare } from "miniflare";

const entry = `
import { handleOvertureTile, OVERTURE_TILESETS_BY_ID } from "./src/overture.ts";
const realMatch = caches.default.match.bind(caches.default);
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const delay = Number(request.headers.get("x-test-tile-lookup-ms") ?? 0);
    caches.default.match = async (key, ...rest) => {
      if (delay && new URL(key.url ?? key).pathname.includes("/tile/")) await scheduler.wait(delay);
      return realMatch(key, ...rest);
    };
    if (url.pathname === "/tileset") return Response.json(OVERTURE_TILESETS_BY_ID.get(url.searchParams.get("id")));
    if (url.pathname === "/edge") {
      const key = url.searchParams.get("key");
      if (request.method === "PUT") {
        const headers = { "cache-control": "max-age=3600", ...JSON.parse(request.headers.get("x-entry-headers") ?? "{}") };
        await caches.default.put(key, new Response(await request.arrayBuffer(), { headers }));
        return new Response(null, { status: 204 });
      }
      const hit = await realMatch(key);
      if (!hit) return new Response(null, { status: 404 });
      return new Response(await hit.arrayBuffer(), {
        headers: { "x-entry-headers": JSON.stringify(Object.fromEntries(hit.headers)) },
      });
    }
    // A tileset id, or a bare theme for its full tiles.
    const [, name, z, x, y] = url.pathname.split("/");
    const tileset = OVERTURE_TILESETS_BY_ID.get(name) ?? { theme: name };
    return handleOvertureTile(ctx, tileset, { z: Number(z), x: Number(x), y: Number(y) });
  },
};`;

// @reearth/okibi is a wasm module the tile route never calls; it is reached
// only through render_cache.ts's other exports.
const stubOkibi = {
  name: "stub-okibi",
  setup(b) {
    b.onResolve({ filter: /^@reearth\/okibi$/ }, () => ({ path: "okibi", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: "export const quadkeyForTile = () => { throw new Error('not in this test'); };",
    }));
  },
};

let script;
async function bundle() {
  script ??= build({
    stdin: { contents: entry, resolveDir: new URL("..", import.meta.url).pathname, loader: "ts" },
    bundle: true,
    format: "esm",
    write: false,
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    plugins: [stubOkibi],
    logLevel: "error",
  }).then((r) => r.outputFiles[0].text);
  return script;
}

/** An edge (one colo's cache) and a way to start isolates over it, whose
 *  outbound fetches go to `bucket`. */
export async function edge(bucket) {
  const dir = await mkdtemp(join(tmpdir(), "overture-edge-"));
  const running = [];
  return {
    async isolate() {
      const mf = new Miniflare({
        modules: true,
        compatibilityDate: "2026-01-09",
        script: await bundle(),
        cachePersist: dir,
        outboundService: (request) => bucket.fetch(request),
      });
      running.push(mf);
      return {
        get: (path, headers = {}) => mf.dispatchFetch(`http://localhost${path}`, { headers }),
        edgeEntry: async (key) => {
          const res = await mf.dispatchFetch(`http://localhost/edge?key=${encodeURIComponent(key)}`);
          return res.status === 200 ? res.text() : null;
        },
        /** The entry's headers as an object, or null if there is none. */
        edgeEntryHeaders: async (key) => {
          const res = await mf.dispatchFetch(`http://localhost/edge?key=${encodeURIComponent(key)}`);
          await res.arrayBuffer();
          return res.status === 200 ? JSON.parse(res.headers.get("x-entry-headers")) : null;
        },
        setEdgeEntry: (key, value, headers = {}) =>
          mf.dispatchFetch(`http://localhost/edge?key=${encodeURIComponent(key)}`, {
            method: "PUT",
            body: value,
            headers: { "x-entry-headers": JSON.stringify(headers) },
          }),
      };
    },
    async close() {
      await Promise.all(running.splice(0).map((mf) => mf.dispose()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
