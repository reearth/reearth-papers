import assert from "node:assert/strict";
import { test } from "node:test";

import { serveCachedTile, TILE_CACHE_CONTROL, tileCacheKey } from "../src/overture_cache.ts";
import { fakeCache, fakeCtx } from "./fakes.mjs";

const address = { theme: "buildings", release: "2026-11-18.0", z: 14, x: 11796, y: 6808 };

function tile(bytes = new Uint8Array([1, 2, 3])) {
  return {
    bytes,
    headers: new Headers({
      "content-type": "application/vnd.mapbox-vector-tile",
      "cache-control": TILE_CACHE_CONTROL,
      "x-overture-release": address.release,
      "server-timing": "tile;dur=900",
    }),
  };
}

async function serve(cache, ctx, produce, a = address) {
  const response = await serveCachedTile(cache, ctx, tileCacheKey(a), produce);
  const body = new Uint8Array(await response.arrayBuffer());
  await ctx.settle();
  return { response, body };
}

test("a second request for a tile is answered from the edge, unchanged", async () => {
  const cache = fakeCache();
  const ctx = fakeCtx();
  let produced = 0;
  const produce = async () => (produced++, tile());

  const first = await serve(cache, ctx, produce);
  const second = await serve(cache, ctx, produce);

  assert.equal(produced, 1);
  assert.equal(first.response.headers.get("x-cache"), "miss");
  assert.equal(second.response.headers.get("x-cache"), "edge-hit");
  assert.deepEqual(second.body, new Uint8Array([1, 2, 3]));
  assert.equal(second.response.headers.get("content-type"), "application/vnd.mapbox-vector-tile");
  assert.equal(second.response.headers.get("x-overture-release"), address.release);
  assert.equal(second.response.headers.get("cache-control"), TILE_CACHE_CONTROL, "the route's TTL, not the edge's");
  assert.equal(second.response.headers.get("server-timing"), null, "no timing from the request that stored it");
});

test("cache state goes out as x-cache, edge-hit or miss, as on the render routes", async () => {
  const cache = fakeCache();
  const ctx = fakeCtx();
  const first = await serve(cache, ctx, async () => tile());
  const second = await serve(cache, ctx, async () => assert.fail("not produced"));
  const passed = await serve(cache, ctx, async () => new Response(null, { status: 204 }), { ...address, x: 0 });
  assert.deepEqual(
    [first, second, passed].map(({ response }) => response.headers.get("x-cache")),
    ["miss", "edge-hit", "miss"],
  );
  assert.equal([...cache.entries.values()][0].headers.get("x-cache"), null, "the stored entry carries no cache state");
});

test("a miss answers and stores the producer's bytes, made into one Response", async () => {
  const cache = fakeCache();
  const ctx = fakeCtx();
  const produced = tile(Uint8Array.from({ length: 1 << 20 }, (_, i) => i % 251));
  const made = [];
  const RealResponse = globalThis.Response;
  globalThis.Response = class extends RealResponse {
    constructor(body, init) {
      super(body, init);
      if (body?.byteLength === produced.bytes.byteLength) made.push(body);
    }
  };
  let first;
  try {
    first = await serve(cache, ctx, async () => produced);
  } finally {
    globalThis.Response = RealResponse;
  }
  assert.equal(made.length, 1, "one Response holds the tile; the stored entry is a clone of it");
  assert.equal(made[0], produced.bytes, "built from the producer's bytes, not a copy of them");
  assert.deepEqual(first.body, produced.bytes);
  assert.deepEqual(new Uint8Array([...cache.entries.values()][0].bytes), produced.bytes);
});

test("a hit carries the route's headers, not the ones the edge adds to a match", async () => {
  const cache = fakeCache();
  const ctx = fakeCtx();
  await serve(cache, ctx, async () => tile());
  // What the edge answers a match with on top of the stored entry.
  const entry = [...cache.entries.values()][0];
  entry.headers.set("age", "90000");
  entry.headers.set("date", "Mon, 01 Jan 2024 00:00:00 GMT");
  entry.headers.set("cf-cache-status", "HIT");
  entry.headers.set("x-attribution", "Overture");

  const hit = await serve(cache, ctx, async () => assert.fail("not produced"));
  for (const name of ["age", "date", "cf-cache-status", "server-timing"]) {
    assert.equal(hit.response.headers.get(name), null, `${name} is not passed on`);
  }
  assert.deepEqual(
    [...hit.response.headers].sort(),
    [
      ["cache-control", TILE_CACHE_CONTROL],
      ["content-type", "application/vnd.mapbox-vector-tile"],
      ["x-attribution", "Overture"],
      ["x-cache", "edge-hit"],
      ["x-overture-release", address.release],
    ],
  );
});

test("the key is the tile address alone", () => {
  const key = new URL(tileCacheKey(address).url);
  assert.equal(key.search, "");
  assert.equal(tileCacheKey({ ...address }).url, key.href);
  for (const field of ["theme", "release", "z", "x", "y"]) {
    const other = { ...address, [field]: field === "theme" || field === "release" ? "other" : 1 };
    assert.notEqual(tileCacheKey(other).url, key.href, `${field} is part of the key`);
  }
});

test("a variant's tile has its own key, and no request text reaches it", () => {
  const slim = new URL(tileCacheKey({ ...address, variant: "slim" }).url);
  assert.notEqual(slim.href, tileCacheKey(address).url);
  assert.equal(slim.search, "");
  assert.equal(tileCacheKey({ ...address, variant: "slim" }).url, slim.href);
  for (const field of ["theme", "release", "z", "x", "y", "variant"]) {
    const other = { ...address, variant: "slim", [field]: ["theme", "release", "variant"].includes(field) ? "other" : 1 };
    assert.notEqual(tileCacheKey(other).url, slim.href, `${field} is part of the key`);
  }
});

test("a new release does not see the old release's tiles", async () => {
  const cache = fakeCache();
  const ctx = fakeCtx();
  await serve(cache, ctx, async () => tile());
  let produced = 0;
  const next = await serve(cache, ctx, async () => (produced++, tile()), { ...address, release: "2026-12-16.0" });
  assert.equal(produced, 1);
  assert.equal(next.response.headers.get("x-cache"), "miss");
});

for (const [name, produce] of [
  ["a 500", async () => new Response("upstream failed", { status: 500 })],
  ["a 404 for a zoom the archive lacks", async () => new Response("zoom out of range", { status: 404 })],
  ["a 204 for an absent tile", async () => new Response(null, { status: 204 })],
  ["an empty 200", async () => tile(new Uint8Array(0))],
]) {
  test(`${name} is answered but not stored`, async () => {
    const cache = fakeCache();
    const ctx = fakeCtx();
    const first = await serve(cache, ctx, produce);
    assert.equal(first.response.headers.get("x-cache"), "miss");
    assert.equal(cache.entries.size, 0);

    let produced = 0;
    const second = await serve(cache, ctx, async () => (produced++, tile()));
    assert.equal(produced, 1);
    assert.equal(second.response.headers.get("x-cache"), "miss");
  });
}

test("a failed read is thrown and nothing is stored", async () => {
  const cache = fakeCache();
  const ctx = fakeCtx();
  await assert.rejects(
    serveCachedTile(cache, ctx, tileCacheKey(address), async () => {
      throw new Error("Bad response code: 503");
    }),
    /503/,
  );
  await ctx.settle();
  assert.equal(cache.entries.size, 0);
});
