import assert from "node:assert/strict";
import { test } from "node:test";

import { ArchiveSource } from "../src/overture_cache.ts";
import { fakeCache } from "./fakes.mjs";

const ARCHIVE = "https://bucket.example/tiles/2026-11-18.0/buildings.pmtiles";

/** A FetchSource stand-in that serves `size` bytes of a counting pattern
 *  and records every read it was asked for. */
function bucket({ size = 1 << 20, etag = '"abc"', fail = false, delayMs = 0 } = {}) {
  const reads = [];
  return {
    reads,
    getKey: () => ARCHIVE,
    async getBytes(offset, length, signal) {
      reads.push({ offset, length, signal: Boolean(signal) });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (fail) throw new Error("Bad response code: 503");
      const end = Math.min(size, offset + length);
      const data = new Uint8Array(Math.max(0, end - offset)).map((_, i) => (offset + i) % 251);
      return { data: data.buffer, etag };
    },
  };
}

test("a directory read by one isolate is not read from the bucket by the next", async () => {
  const cache = fakeCache();
  const upstream = bucket();

  const first = await new ArchiveSource(() => upstream, cache).getBytes(4096, 512, undefined, '"abc"');
  // A cold isolate builds its own source over the same edge cache.
  const second = await new ArchiveSource(() => upstream, cache).getBytes(4096, 512, undefined, '"abc"');

  assert.equal(upstream.reads.length, 1);
  assert.deepEqual(new Uint8Array(second.data), new Uint8Array(first.data));
  assert.equal(second.etag, '"abc"');
});

test("each archive and byte range is its own entry", async () => {
  const cache = fakeCache();
  const upstream = bucket();
  const source = new ArchiveSource(() => upstream, cache);
  await source.getBytes(0, 512);
  await source.getBytes(0, 1024);
  await source.getBytes(512, 512);
  const other = { ...bucket(), getKey: () => ARCHIVE.replace("2026-11-18.0", "2026-12-16.0") };
  await new ArchiveSource(() => other, cache).getBytes(0, 512);
  assert.equal(cache.entries.size, 4);
  assert.equal(upstream.reads.length, 3);
});

test("tile reads are passed through, timed, and not stored", async () => {
  const cache = fakeCache();
  const upstream = bucket({ delayMs: 30 });
  const source = new ArchiveSource(() => upstream, cache);
  const signal = new AbortController().signal;

  await source.getBytes(8192, 256, signal);
  await source.getBytes(8192, 256, signal);

  assert.equal(upstream.reads.length, 2);
  assert.equal(cache.entries.size, 0);
  // Both reads' time, filed under the request that made them and no other.
  assert.ok(source.tileReadMs(signal) >= 55, `tileReadMs ${source.tileReadMs(signal)}`);
  assert.equal(source.tileReadMs(new AbortController().signal), 0);
});

test("a short read is used but not stored", async () => {
  const cache = fakeCache();
  const upstream = bucket({ size: 1000 });
  const res = await new ArchiveSource(() => upstream, cache).getBytes(0, 16384);
  assert.equal(res.data.byteLength, 1000);
  assert.equal(cache.entries.size, 0);
});

test("a failed read is thrown and nothing is stored", async () => {
  const cache = fakeCache();
  await assert.rejects(new ArchiveSource(() => bucket({ fail: true }), cache).getBytes(0, 512), /503/);
  assert.equal(cache.entries.size, 0);
});

test("a range read against one ETag is not answered from another's entry", async () => {
  const cache = fakeCache();
  const upstream = bucket();
  const source = new ArchiveSource(() => upstream, cache);
  await source.getBytes(4096, 512, undefined, '"abc"');
  await source.getBytes(4096, 512, undefined, '"def"');
  assert.equal(upstream.reads.length, 2);
  assert.equal(cache.entries.size, 2);
});

test("the header is kept for an hour and a directory read against an ETag for 30 days", async () => {
  const cache = fakeCache();
  const source = new ArchiveSource(() => bucket(), cache);
  await source.getBytes(0, 16384);
  await source.getBytes(4096, 512, undefined, '"abc"');
  const ttls = [...cache.entries.values()].map((e) => e.headers.get("cache-control")).sort();
  assert.deepEqual(ttls, ["public, max-age=2592000", "public, max-age=3600"]);
});
