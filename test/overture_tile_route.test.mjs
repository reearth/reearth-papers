// The /overture_* tile route end to end in workerd: release resolution,
// the tile cache, the archive range cache and the bucket, with the bucket
// answered from this process.

import assert from "node:assert/strict";
import { test } from "node:test";

import { zxyToTileId } from "pmtiles";

import { RELEASE_CACHE_KEY } from "../src/overture_cache.ts";
import { bucketFetch, pmtilesArchive } from "./fakes.mjs";
import { edge } from "./worker.mjs";

const BUCKET = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com";
const OLD = "2026-10-21.0";
const NEW = "2026-11-18.0";
const archiveUrl = (release) => `${BUCKET}/tiles/${release}/buildings.pmtiles`;

const T1 = { z: 14, x: 14552, y: 6451 };
const T2 = { z: 14, x: 14553, y: 6451 };
const ABSENT = { z: 14, x: 0, y: 0 };
const path = (t) => `/buildings/${t.z}/${t.x}/${t.y}`;

/** One release's buildings archive, its tiles' bytes tagged with `mark`. */
function release(mark) {
  return {
    bytes: pmtilesArchive([
      { tileId: zxyToTileId(T1.z, T1.x, T1.y), bytes: new Uint8Array([mark, 1]) },
      { tileId: zxyToTileId(T2.z, T2.x, T2.y), bytes: new Uint8Array([mark, 2]) },
    ]),
    etag: `"${mark}"`,
  };
}

async function read(isolate, tile, headers) {
  const res = await isolate.get(path(tile), headers);
  return {
    status: res.status,
    cache: res.headers.get("x-cache"),
    release: res.headers.get("x-overture-release"),
    timing: res.headers.get("server-timing"),
    length: res.headers.get("content-length"),
    body: [...new Uint8Array(await res.arrayBuffer())],
  };
}

const lists = (bucket) => bucket.requests.filter((r) => r.url.includes("list-type=2")).length;

test("a tile is read from the bucket once per colo, then answered from the edge", async (t) => {
  const bucket = bucketFetch(new Map([[archiveUrl(OLD), release(1)]]));
  const colo = await edge(bucket);
  t.after(() => colo.close());

  const first = await read(await colo.isolate(), T1);
  assert.deepEqual([first.status, first.cache, first.release, first.body], [200, "miss", OLD, [1, 1]]);

  bucket.requests.length = 0;
  const second = await read(await colo.isolate(), T1);
  assert.deepEqual([second.status, second.cache, second.release, second.body], [200, "edge-hit", OLD, [1, 1]]);
  assert.deepEqual(bucket.requests, [], "nothing read from the bucket");
  assert.deepEqual([first.length, second.length], ["2", "2"], "both carry the tile's length");
});

test("a new release is a new tile key", async (t) => {
  const objects = new Map([[archiveUrl(OLD), release(1)]]);
  const bucket = bucketFetch(objects);
  const colo = await edge(bucket);
  t.after(() => colo.close());
  await read(await colo.isolate(), T1);

  objects.set(archiveUrl(NEW), release(2));
  const later = await colo.isolate();
  await later.setEdgeEntry(RELEASE_CACHE_KEY, NEW); // the hour is up and another isolate listed
  const fresh = await read(later, T1);
  assert.deepEqual([fresh.cache, fresh.release, fresh.body], ["miss", NEW, [2, 1]]);
});

test("an absent tile is a 204 and is not kept", async (t) => {
  const colo = await edge(bucketFetch(new Map([[archiveUrl(OLD), release(1)]])));
  t.after(() => colo.close());
  const isolate = await colo.isolate();
  for (let i = 0; i < 2; i++) {
    const absent = await read(isolate, ABSENT);
    assert.deepEqual([absent.status, absent.cache, absent.body], [204, "miss", []]);
  }
});

test("a release that left the bucket is replaced even when its header is at the edge", async (t) => {
  const objects = new Map([[archiveUrl(OLD), release(1)]]);
  const bucket = bucketFetch(objects);
  const colo = await edge(bucket);
  t.after(() => colo.close());
  await read(await colo.isolate(), T1); // OLD's header and directories are now at the edge

  objects.delete(archiveUrl(OLD));
  objects.set(archiveUrl(NEW), release(2));
  bucket.requests.length = 0;
  // A new isolate within the hour still resolves OLD from the edge.
  const next = await read(await colo.isolate(), T2);
  assert.deepEqual([next.status, next.release, next.body], [200, NEW, [2, 2]]);
  const oldReads = bucket.requests.filter((r) => r.url === archiveUrl(OLD)).map((r) => r.range);
  assert.equal(oldReads.length, 1, "of OLD, only the tile's own bytes are read from the bucket");
  assert.notEqual(oldReads[0], "bytes=0-16383", "OLD's header comes from the edge");
});

test("after replacing a gone release, the next isolate does not list the bucket again", async (t) => {
  const bucket = bucketFetch(new Map([[archiveUrl(NEW), release(2)]]));
  const colo = await edge(bucket);
  t.after(() => colo.close());
  const first = await colo.isolate();
  await first.setEdgeEntry(RELEASE_CACHE_KEY, OLD); // resolved before OLD left the bucket
  assert.equal((await read(first, T1)).release, NEW);
  assert.equal(await first.edgeEntry(RELEASE_CACHE_KEY), NEW);

  const listed = lists(bucket);
  const second = await read(await colo.isolate(), T2);
  assert.deepEqual([second.status, second.release], [200, NEW]);
  assert.equal(lists(bucket), listed, "no listing");
});

test("requests that find a release gone at once list the bucket once, and all read the new one", async (t) => {
  const objects = new Map([[archiveUrl(OLD), release(1)]]);
  const bucket = bucketFetch(objects);
  const colo = await edge(bucket);
  t.after(() => colo.close());
  const isolate = await colo.isolate();
  await read(isolate, ABSENT); // OLD's header and directories are now in the isolate

  objects.delete(archiveUrl(OLD));
  objects.set(archiveUrl(NEW), release(2));
  bucket.requests.length = 0;
  const answers = await Promise.all([T1, T2, T1, T2, T1].map((tile) => read(isolate, tile)));
  assert.deepEqual(
    answers.map((a) => [a.status, a.release, a.body]),
    [T1, T2, T1, T2, T1].map((tile) => [200, NEW, [2, tile === T1 ? 1 : 2]]),
  );
  assert.equal(lists(bucket), 1);
});

for (const status of [503, 403]) {
  test(`after one ${status} from the archive, the next request on the isolate reads it without listing`, async (t) => {
    const inner = bucketFetch(new Map([[archiveUrl(OLD), release(1)]]));
    let failures = 1;
    const bucket = {
      requests: inner.requests,
      fetch: async (request) => {
        if (failures > 0 && request.url === archiveUrl(OLD)) {
          failures--;
          return new Response("refused", { status });
        }
        return inner.fetch(request);
      },
    };
    const colo = await edge(bucket);
    t.after(() => colo.close());
    const isolate = await colo.isolate();
    assert.equal((await read(isolate, T1)).status, 500);

    const listed = lists(bucket);
    const next = await read(isolate, T1);
    assert.deepEqual([next.status, next.release, next.body], [200, OLD, [1, 1]]);
    assert.equal(lists(bucket), listed, "no listing");
  });
}

test("an archive missing from a listed release is listed for once, and read as soon as it is there", async (t) => {
  const objects = new Map([[`${BUCKET}/tiles/${OLD}/places.pmtiles`, release(1)]]);
  const bucket = bucketFetch(objects);
  const colo = await edge(bucket);
  t.after(() => colo.close());
  const isolate = await colo.isolate();
  for (let i = 0; i < 3; i++) assert.equal((await read(isolate, T1)).status, 500);
  assert.equal(lists(bucket), 2, "one to resolve the release, one when its archive was missing");

  objects.set(archiveUrl(OLD), release(1));
  const uploaded = await read(isolate, T1);
  assert.deepEqual([uploaded.status, uploaded.release, uploaded.body], [200, OLD, [1, 1]]);
  assert.equal(lists(bucket), 2, "no listing");
});

test("a listed name that is not a release reaches no archive URL or cache key", async (t) => {
  const junk = `${BUCKET}/tiles/latest/buildings.pmtiles`;
  const bucket = bucketFetch(new Map([[archiveUrl(OLD), release(1)], [junk, release(9)]]));
  const colo = await edge(bucket);
  t.after(() => colo.close());
  const tile = await read(await colo.isolate(), T1);
  assert.deepEqual([tile.status, tile.release, tile.body], [200, OLD, [1, 1]]);
  assert.deepEqual(bucket.requests.filter((r) => r.url === junk), [], "the other name is never read");
});

test("server-timing's header span does not include the tile cache lookup", async (t) => {
  const colo = await edge(bucketFetch(new Map([[archiveUrl(OLD), release(1)]])));
  t.after(() => colo.close());
  const { timing } = await read(await colo.isolate(), T1, { "x-test-tile-lookup-ms": "200" });
  const span = (name) => Number(timing.match(new RegExp(`${name};dur=(\\d+)`))[1]);
  assert.ok(span("total") >= 200, timing);
  assert.ok(span("header") < 200, timing);
});
