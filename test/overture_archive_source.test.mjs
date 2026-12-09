// `ArchiveSource` under the real pmtiles library and its real `FetchSource`,
// over an in-memory bucket. These fail if a pmtiles update changes which
// reads carry a signal or an ETag, or how it retries a changed archive.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { FetchSource, PMTiles, zxyToTileId } from "pmtiles";

import { ArchiveSource } from "../src/overture_cache.ts";
import { bucketFetch, fakeCache, pmtilesArchive } from "./fakes.mjs";

const ARCHIVE = "https://bucket.example/tiles/2026-11-18.0/buildings.pmtiles";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const tileId = zxyToTileId(14, 14552, 6451);
const otherId = zxyToTileId(14, 14553, 6451);

function serve(objects) {
  const bucket = bucketFetch(objects);
  globalThis.fetch = bucket.fetch;
  return bucket;
}

/** A cold isolate: its own source and library cache over the shared edge. */
function isolate(cache) {
  const source = new ArchiveSource(() => new FetchSource(ARCHIVE), cache);
  return { source, pmtiles: new PMTiles(source) };
}

async function readTile(cache) {
  const tile = await isolate(cache).pmtiles.getZxy(14, 14552, 6451, new AbortController().signal);
  return tile && [...new Uint8Array(tile.data)];
}

test("header and directories come from the edge on a new isolate, the tile from the bucket", async () => {
  const cache = fakeCache();
  const bytes = pmtilesArchive([{ tileId, bytes: new Uint8Array([1, 2, 3]) }]);
  const bucket = serve(new Map([[ARCHIVE, { bytes, etag: '"v1"' }]]));

  assert.deepEqual(await readTile(cache), [1, 2, 3]);
  assert.equal(bucket.requests.length, 3, "header, leaf directory, tile");
  assert.equal(cache.entries.size, 2, "header and leaf directory kept, tile range not");

  bucket.requests.length = 0;
  assert.deepEqual(await readTile(cache), [1, 2, 3]);
  const tileRange = bucket.requests.map((r) => r.range);
  const [, start] = tileRange[0].match(/^bytes=(\d+)-/);
  assert.deepEqual(tileRange, [`bytes=${start}-${Number(start) + 2}`], "only the tile read");
});

test("an archive rewritten under a cached header is read again, not answered 500", async () => {
  const cache = fakeCache();
  const objects = new Map([
    [ARCHIVE, { bytes: pmtilesArchive([{ tileId, bytes: new Uint8Array([1, 2, 3]) }]), etag: '"v1"' }],
  ]);
  serve(objects);
  await isolate(cache).pmtiles.getHeader();

  objects.set(ARCHIVE, {
    bytes: pmtilesArchive([
      { tileId, bytes: new Uint8Array([7, 8, 9]) },
      { tileId: otherId, bytes: new Uint8Array([4, 5, 6, 0]) },
    ]),
    etag: '"v2"',
  });
  assert.deepEqual(await readTile(cache), [7, 8, 9]);
  // And the next isolate finds the new header, not the old one.
  assert.deepEqual(await readTile(cache), [7, 8, 9]);
});

test("a new header is never combined with an old archive's directories", async () => {
  const cache = fakeCache();
  // Same directory layout in both versions, so only the ETag tells the
  // two leaf directories apart.
  const objects = new Map([
    [
      ARCHIVE,
      {
        bytes: pmtilesArchive([
          { tileId: otherId, bytes: new Uint8Array([1, 1, 1]) },
          { tileId, bytes: new Uint8Array([1, 2, 3, 4]) },
        ]),
        etag: '"v1"',
      },
    ],
  ]);
  serve(objects);
  assert.deepEqual(await readTile(cache), [1, 2, 3, 4]);

  // The header entry has aged out; the directory entry has not.
  for (const url of cache.entries.keys()) if (url.endsWith("/0-16384")) cache.entries.delete(url);
  objects.set(ARCHIVE, {
    bytes: pmtilesArchive([
      { tileId: otherId, bytes: new Uint8Array([4, 5, 6, 0]) },
      { tileId, bytes: new Uint8Array([7, 8, 9]) },
    ]),
    etag: '"v2"',
  });
  assert.deepEqual(await readTile(cache), [7, 8, 9]);
});
