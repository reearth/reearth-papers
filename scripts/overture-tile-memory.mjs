#!/usr/bin/env node
// Measures how much memory workerd holds while the /overture_* route
// answers a large tile it has to read from the bucket.
//
// It runs src/overture.ts in workerd through Miniflare, with the bucket
// answered from this process: one release holding a buildings and a places
// archive, each with one synthetic tile of `--mb` MB (a valid vector tile,
// the same every run). The isolate is warmed with a request that touches
// no archive, then asked for the large tile with nothing at the edge, so
// the archive's header and directories and the tile all miss. The edge
// store of the tile is held until the answer has been read, and workerd's
// RSS above the warm baseline is read before that, while the answer and
// the stored entry are both alive; the highest RSS sampled during the
// request is reported too. RSS keeps some memory the allocator has freed,
// so it is an upper bound on what is alive.
//
// Usage: node scripts/overture-tile-memory.mjs [--root=.] [--mb=40] [--path=/buildings/14/14552/6451]
//
// `--root` measures another checkout, such as an older commit's; it needs
// its own node_modules. `--path` names a theme or a tileset id, so
// `/overture_places_slim/14/14552/6451` measures a slim tile where a
// checkout has one.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { zxyToTileId } from "pmtiles";

import { bucketFetch, pmtilesArchive } from "../test/fakes.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ""), true];
  }),
);
const root = resolve(args.root ?? fileURLToPath(new URL("..", import.meta.url)));
const tileMb = Number(args.mb ?? 40);
const path = args.path ?? "/buildings/14/14552/6451";
const [, , z, x, y] = path.split("/").map(Number);

const BUCKET = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com";
const RELEASE = "2026-11-18.0";
const MiB = 1024 * 1024;

/** A one-layer tile of `bytes` bytes or a little more: points, each with
 *  an `id` and a ~400-byte `sources`, as places tiles carry. */
function vectorTile(bytes) {
  const varint = (v) => {
    const out = [];
    while (v >= 0x80) {
      out.push(v % 0x80 | 0x80);
      v = Math.floor(v / 0x80);
    }
    out.push(v);
    return out;
  };
  const field = (number, payload) =>
    Buffer.concat([Buffer.from(varint(number * 8 + 2)), Buffer.from(varint(payload.length)), payload]);
  const filler = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(12);
  const features = [];
  const values = [];
  let size = 0;
  for (let f = 0; size < bytes; f++) {
    const tags = Buffer.from([...varint(0), ...varint(2 * f), ...varint(1), ...varint(2 * f + 1)]);
    const geometry = Buffer.from([...varint(9), ...varint((f * 7) % 8192), ...varint((f * 13) % 8192)]);
    const feature = field(
      2,
      Buffer.concat([
        Buffer.from(varint(8)),
        Buffer.from(varint(f + 1)),
        field(2, tags),
        Buffer.from([0x18, 1]),
        field(4, geometry),
      ]),
    );
    const id = field(4, field(1, Buffer.from(`place-${f}`)));
    const sources = field(4, field(1, Buffer.from(`${f}:${filler}`)));
    features.push(feature);
    values.push(id, sources);
    size += feature.length + id.length + sources.length;
  }
  const layer = Buffer.concat([
    field(1, Buffer.from("place")),
    ...[features, [field(3, Buffer.from("id")), field(3, Buffer.from("sources"))], values].map((c) => Buffer.concat(c)),
    Buffer.from([0x28, ...varint(4096), 0x78, 2]),
  ]);
  return new Uint8Array(field(3, layer));
}

const tile = vectorTile(tileMb * 1e6);
const archive = (bytes) => ({
  bytes: pmtilesArchive([{ tileId: zxyToTileId(z, x, y), bytes }]),
  etag: '"1"',
});
const bucket = bucketFetch(
  new Map(["buildings", "places"].map((theme) => [`${BUCKET}/tiles/${RELEASE}/${theme}.pmtiles`, archive(tile)])),
);

// Before the slim tileset, the route took a theme name.
const takesTileset = /tileset: Pick<OvertureTileset/.test(readFileSync(`${root}/src/overture.ts`, "utf8"));
const entry = `
import { handleOvertureTile, OVERTURE_TILESETS_BY_ID } from "./src/overture.ts";
const realPut = caches.default.put.bind(caches.default);
let opened = false;
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/warm") return new Response(null, { status: 204 });
    if (url.pathname === "/open") return (opened = true), new Response(null, { status: 204 });
    caches.default.put = async (key, response) => {
      if (new URL(key.url ?? key).pathname.includes("/tile/")) while (!opened) await scheduler.wait(10);
      return realPut(key, response);
    };
    const [, name, z, x, y] = url.pathname.split("/");
    const tileset = OVERTURE_TILESETS_BY_ID.get(name);
    const arg = ${takesTileset} ? (tileset ?? { theme: name }) : (tileset?.theme ?? name);
    return handleOvertureTile(ctx, arg, { z: Number(z), x: Number(x), y: Number(y) });
  },
};`;

const stubOkibi = {
  name: "stub-okibi",
  setup(b) {
    b.onResolve({ filter: /^@reearth\/okibi$/ }, () => ({ path: "okibi", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const quadkeyForTile = () => {};" }));
  },
};
const script = (
  await build({
    stdin: { contents: entry, resolveDir: root, loader: "ts" },
    bundle: true,
    format: "esm",
    write: false,
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    plugins: [stubOkibi],
    logLevel: "error",
  })
).outputFiles[0].text;

const run = promisify(execFile);
async function workerdRss() {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,rss=,comm="]);
  const procs = stdout
    .trim()
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .map(([pid, ppid, rss, ...comm]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      rss: Number(rss) * 1024,
      comm: comm.join(" "),
    }));
  const mine = new Set([process.pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) if (mine.has(p.ppid) && !mine.has(p.pid)) (mine.add(p.pid), (grew = true));
  }
  const workerd = procs.filter((p) => mine.has(p.pid) && p.comm.includes("workerd"));
  if (workerd.length !== 1) throw new Error(`expected one workerd, found ${workerd.length}`);
  return workerd[0].rss;
}

const mf = new Miniflare({
  modules: true,
  compatibilityDate: "2026-01-09",
  script,
  outboundService: (request) => bucket.fetch(request),
});
try {
  await (await mf.dispatchFetch("http://localhost/warm")).arrayBuffer();
  await new Promise((r) => setTimeout(r, 500));
  const base = await workerdRss();

  let peak = base;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) peak = Math.max(peak, await workerdRss());
  })();
  const res = await mf.dispatchFetch(`http://localhost${path}`);
  // Locked, so that nothing drains the answer before it is measured.
  const reader = res.body.getReader();
  await new Promise((r) => setTimeout(r, 1000));
  const held = await workerdRss();
  let answered = 0;
  for (let c = await reader.read(); !c.done; c = await reader.read()) answered += c.value.length;
  await (await mf.dispatchFetch("http://localhost/open")).arrayBuffer();
  await new Promise((r) => setTimeout(r, 500));
  sampling = false;
  await sampler;

  const tileRead = bucket.requests.some((r) => {
    const [, from, to] = r.range?.match(/^bytes=(\d+)-(\d+)$/) ?? [];
    return to - from + 1 >= tile.length;
  });
  if (res.status !== 200 || answered === 0 || !tileRead) {
    throw new Error(`expected a 200 miss read from the bucket, got ${res.status}, ${answered} B`);
  }
  const mib = (n) => (n / MiB).toFixed(1);
  console.log(`root: ${root}`);
  console.log(
    `path: ${path}; tile ${mib(tile.length)} MiB; answer ${mib(answered)} MiB; bucket reads ${bucket.requests.length}`,
  );
  console.log(
    `workerd RSS above warm baseline: held at the store ${mib(held - base)} MiB; highest sampled ${mib(peak - base)} MiB`,
  );
} finally {
  await mf.dispose();
}
