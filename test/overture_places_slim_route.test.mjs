// The /overture_places_slim route in workerd: the slim tile is cut from
// the full one, kept under its own key, and the full route is unchanged.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { zxyToTileId } from "pmtiles";

import { keepProperties } from "../src/mvt_properties.ts";
import { TILE_CACHE_CONTROL, tileCacheKey } from "../src/overture_cache.ts";
import { bucketFetch, pmtilesArchive, vectorTile } from "./fakes.mjs";
import { edge } from "./worker.mjs";

const BUCKET = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com";
const RELEASE = "2026-11-18.0";
const ARCHIVE = `${BUCKET}/tiles/${RELEASE}/places.pmtiles`;

const T1 = { z: 14, x: 4545, y: 6976 };
const BROKEN = { z: 14, x: 4546, y: 6976 };
const HUGE = { z: 14, x: 4547, y: 6976 };
const ABSENT = { z: 14, x: 0, y: 0 };

const SLIM_FIELDS = [
  "id", "version", "@name", "names", "basic_category", "taxonomy",
  "confidence", "operating_status", "addresses", "websites", "brand",
];

const full = vectorTile([
  {
    name: "place",
    keys: ["id", "sources", "names", "phones", "emails", "socials", "confidence", "websites"],
    values: [
      { string: "08f44c1a" },
      { string: '[{"property":"","dataset":"meta","record_id":"1234567890"}]' },
      { string: '{"primary":"Joe\'s Stone Crab"}' },
      { string: '["+13056730365"]' },
      { string: '["info@example.com"]' },
      { string: '["https://www.facebook.com/1234"]' },
      { double: 0.97 },
      { string: '["https://example.com"]' },
    ],
    features: [{ id: 1, type: 1, geometry: [9, 100, 200], tags: [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7] }],
  },
]);
const broken = full.subarray(0, full.length - 5);

/** A well-formed one-feature tile of just over `length` bytes, nearly all
 *  of it one string value. */
function tileOf(length) {
  const varint = (v) => {
    const out = [];
    for (; v >= 0x80; v = Math.floor(v / 0x80)) out.push((v % 0x80) | 0x80);
    return [...out, v];
  };
  const value = [0x0a, ...varint(length)];
  const head = [
    0x0a, 0x05, ...new TextEncoder().encode("place"),
    0x12, 0x0b, 0x12, 0x02, 0x00, 0x00, 0x18, 0x01, 0x22, 0x03, 0x09, 0x02, 0x02,
    0x1a, 0x02, ...new TextEncoder().encode("id"),
    0x22, ...varint(value.length + length), ...value,
  ];
  const prefix = [0x1a, ...varint(head.length + length)];
  const tile = new Uint8Array(prefix.length + head.length + length).fill(0x61);
  tile.set([...prefix, ...head]);
  return tile;
}
// MAX_CUT_SOURCE_BYTES in src/overture.ts, which only loads bundled.
const huge = tileOf(40 * 1024 * 1024);

const bucket = () =>
  bucketFetch(
    new Map([
      [
        ARCHIVE,
        {
          bytes: pmtilesArchive([
            { tileId: zxyToTileId(T1.z, T1.x, T1.y), bytes: full },
            { tileId: zxyToTileId(BROKEN.z, BROKEN.x, BROKEN.y), bytes: broken },
            { tileId: zxyToTileId(HUGE.z, HUGE.x, HUGE.y), bytes: huge },
          ]),
          etag: '"1"',
        },
      ],
    ]),
  );

const path = (tileset, t) => `/${tileset}/${t.z}/${t.x}/${t.y}`;
const slimKey = (t) => tileCacheKey({ theme: "places", variant: "slim", release: RELEASE, ...t }).url;
const fullKey = (t) => tileCacheKey({ theme: "places", release: RELEASE, ...t }).url;

async function read(isolate, p) {
  const res = await isolate.get(p);
  return {
    status: res.status,
    cache: res.headers.get("x-papers-cache"),
    release: res.headers.get("x-overture-release"),
    type: res.headers.get("content-type"),
    body: new Uint8Array(await res.arrayBuffer()),
  };
}

test("the slim tile is the full one without the dropped fields, and is kept", async (t) => {
  const b = bucket();
  const colo = await edge(b);
  t.after(() => colo.close());

  const first = await read(await colo.isolate(), path("overture_places_slim", T1));
  assert.deepEqual([first.status, first.cache, first.release], [200, "miss", RELEASE]);
  assert.equal(first.type, "application/vnd.mapbox-vector-tile");
  assert.deepEqual(first.body, keepProperties(full, new Set(SLIM_FIELDS)));
  assert.ok(first.body.length < full.length / 2, `${first.body.length} of ${full.length} bytes`);
  const text = new TextDecoder().decode(first.body);
  for (const gone of ["sources", "phones", "emails", "socials", "info@example.com", "+13056730365"]) {
    assert.ok(!text.includes(gone), `${gone} is not in the slim tile`);
  }

  b.requests.length = 0;
  const second = await read(await colo.isolate(), path("overture_places_slim", T1));
  assert.deepEqual([second.status, second.cache], [200, "hit"]);
  assert.deepEqual(second.body, first.body);
  assert.deepEqual(b.requests, [], "nothing read from the bucket");
});

test("the full route still answers the archive's bytes, and a slim ask after it reads no bucket", async (t) => {
  const b = bucket();
  const colo = await edge(b);
  t.after(() => colo.close());

  const fullTile = await read(await colo.isolate(), path("overture_places", T1));
  assert.deepEqual([fullTile.status, fullTile.cache], [200, "miss"]);
  assert.deepEqual(fullTile.body, full);

  b.requests.length = 0;
  const slim = await read(await colo.isolate(), path("overture_places_slim", T1));
  assert.deepEqual([slim.status, slim.cache], [200, "miss"]);
  assert.deepEqual(slim.body, keepProperties(full, new Set(SLIM_FIELDS)));
  assert.deepEqual(b.requests, [], "cut from the full tile at the edge");

  const again = await read(await colo.isolate(), path("overture_places", T1));
  assert.deepEqual([again.cache, again.body], ["hit", full]);
});

test("a malformed upstream tile is a 502 every time: the full tile is kept, no slim entry is", async (t) => {
  const b = bucket();
  const colo = await edge(b);
  t.after(() => colo.close());
  const isolate = await colo.isolate();
  for (let i = 0; i < 2; i++) {
    const r = await read(isolate, path("overture_places_slim", BROKEN));
    assert.deepEqual([r.status, r.cache], [502, "miss"]);
  }
  assert.equal(await isolate.edgeEntry(slimKey(BROKEN)), null);
  b.requests.length = 0;
  const kept = await read(isolate, path("overture_places", BROKEN));
  assert.deepEqual([kept.status, kept.cache, kept.body], [200, "hit", broken], "the full route serves the archive's bytes");
  assert.deepEqual(b.requests, []);
  const good = await read(isolate, path("overture_places_slim", T1));
  assert.equal(good.status, 200, "the isolate still serves other tiles");
});

test("a tile too large to cut is a 502, and no slim entry is stored", async (t) => {
  const colo = await edge(bucket());
  t.after(() => colo.close());
  const isolate = await colo.isolate();
  const r = await read(isolate, path("overture_places_slim", HUGE));
  assert.deepEqual([r.status, r.cache], [502, "miss"]);
  assert.match(new TextDecoder().decode(r.body), /too large/);
  assert.equal(await isolate.edgeEntry(slimKey(HUGE)), null);
  const fullTile = await read(isolate, path("overture_places", HUGE));
  assert.deepEqual([fullTile.status, fullTile.body.length], [200, huge.length]);
});

test("a slim tile cut from a full one at the edge carries the tile's headers, not the edge's", async (t) => {
  const colo = await edge(bucket());
  t.after(() => colo.close());
  const isolate = await colo.isolate();
  // As the edge answers a match: its own age, date and status on the entry.
  await isolate.setEdgeEntry(fullKey(T1), full, {
    "cache-control": "public, max-age=2592000",
    "content-type": "application/vnd.mapbox-vector-tile",
    "x-overture-release": RELEASE,
    "x-attribution": "Overture",
    age: "90000",
    date: "Mon, 01 Jan 2024 00:00:00 GMT",
    "cf-cache-status": "HIT",
    "x-entry-only": "1",
  });

  for (const want of ["miss", "hit"]) {
    const res = await isolate.get(path("overture_places_slim", T1));
    await res.arrayBuffer();
    assert.equal(res.status, 200);
    const headers = Object.fromEntries(res.headers);
    assert.match(headers["server-timing"], /^release;dur=\d+, total;dur=\d+$/);
    delete headers["server-timing"];
    delete headers["content-length"];
    assert.deepEqual(headers, {
      "cache-control": TILE_CACHE_CONTROL,
      "content-type": "application/vnd.mapbox-vector-tile",
      "x-attribution": "Overture",
      "x-overture-release": RELEASE,
      "x-papers-cache": want,
    });
  }
  // Reading an entry back adds the edge's `age` and `cf-cache-status`
  // again, so the entry is checked for what only a copy would carry.
  const stored = await isolate.edgeEntryHeaders(slimKey(T1));
  assert.ok(Number(stored.age) < 90000, `age ${stored.age} is the slim entry's own`);
  assert.notEqual(stored.date, "Mon, 01 Jan 2024 00:00:00 GMT");
  for (const name of ["x-entry-only", "server-timing", "x-papers-cache"]) {
    assert.equal(stored[name], undefined, `${name} is not in the slim entry`);
  }
});

test("a tile the archive lacks is a 204 on the slim route too, and is not kept", async (t) => {
  const colo = await edge(bucket());
  t.after(() => colo.close());
  const isolate = await colo.isolate();
  for (let i = 0; i < 2; i++) {
    const r = await read(isolate, path("overture_places_slim", ABSENT));
    assert.deepEqual([r.status, r.cache, r.body.length], [204, "miss", 0]);
  }
  assert.equal(await isolate.edgeEntry(slimKey(ABSENT)), null);
});

test("the slim tileset's description and README row name every property it keeps", async (t) => {
  const colo = await edge(bucket());
  t.after(() => colo.close());
  const isolate = await colo.isolate();
  const tileset = await (await isolate.get("/tileset?id=overture_places_slim")).json();
  assert.deepEqual(Object.keys(tileset.variant.fields).sort(), [...SLIM_FIELDS].sort());
  const readme = (await readFile(new URL("../README.md", import.meta.url), "utf8"))
    .split("\n")
    .find((line) => line.startsWith("| `overture_places_slim` |"));
  for (const [where, text] of [["description", tileset.description], ["README", readme]]) {
    assert.match(text, /keeping only/, `${where} says the list is all that is kept`);
    for (const field of SLIM_FIELDS) assert.ok(text.includes(field), `${where} names ${field}`);
  }
});
