// Stand-ins for the Workers runtime pieces the cache code is handed.

import { Compression, TileType } from "pmtiles";

/** The Cache API as far as the code uses it: entries by URL, a copy out on
 *  every match. */
export function fakeCache() {
  const entries = new Map();
  return {
    entries,
    async match(request) {
      const hit = entries.get(new Request(request).url);
      return hit ? new Response(hit.bytes, { status: hit.status, headers: hit.headers }) : undefined;
    },
    async put(request, response) {
      entries.set(new Request(request).url, {
        status: response.status,
        headers: new Headers(response.headers),
        bytes: await response.arrayBuffer(),
      });
    },
    async delete(request) {
      return entries.delete(new Request(request).url);
    },
  };
}

/** workerd's `FixedLengthStream`: what is written comes out unchanged, and
 *  it errors unless exactly `length` bytes went through. */
export class FixedLengthStream extends TransformStream {
  constructor(length) {
    let written = 0;
    super({
      transform(chunk, controller) {
        written += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (written !== length) controller.error(new TypeError(`wrote ${written} of ${length} bytes`));
      },
    });
  }
}

export function fakeCtx() {
  const pending = [];
  return {
    waitUntil: (p) => pending.push(p),
    settle: () => Promise.all(pending.splice(0)),
  };
}

function varints(values) {
  const out = [];
  for (let v of values) {
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 0x80);
    }
    out.push(v);
  }
  return out;
}

function directory(entries) {
  let lastId = 0;
  const ids = entries.map((e) => {
    const delta = e.tileId - lastId;
    lastId = e.tileId;
    return delta;
  });
  return new Uint8Array(
    varints([
      entries.length,
      ...ids,
      ...entries.map((e) => e.runLength),
      ...entries.map((e) => e.length),
      ...entries.map((e) => e.offset + 1),
    ]),
  );
}

/** A valid, uncompressed PMTiles v3 archive holding `tiles`, with one root
 *  entry pointing at one leaf directory, so reading a tile takes a header
 *  read, a leaf directory read and a tile read. Padded past the library's
 *  16 KiB header read, as a real archive is. */
export function pmtilesArchive(tiles, { minZoom = 0, maxZoom = 14 } = {}) {
  const entries = [];
  let dataLength = 0;
  tiles = [...tiles].sort((a, b) => a.tileId - b.tileId);
  for (const t of tiles) {
    entries.push({ tileId: t.tileId, offset: dataLength, length: t.bytes.length, runLength: 1 });
    dataLength += t.bytes.length;
  }
  const leaf = directory(entries);
  const root = directory([{ tileId: 0, offset: 0, length: leaf.length, runLength: 0 }]);
  const rootOffset = 127;
  const leafOffset = rootOffset + root.length;
  const dataOffset = leafOffset + leaf.length;

  const archive = new Uint8Array(Math.max(dataOffset + dataLength, 32768));
  const v = new DataView(archive.buffer);
  archive.set(new TextEncoder().encode("PMTiles"), 0);
  v.setUint8(7, 3);
  const u64 = (at, n) => v.setBigUint64(at, BigInt(n), true);
  u64(8, rootOffset);
  u64(16, root.length);
  u64(24, dataOffset); // no metadata
  u64(32, 0);
  u64(40, leafOffset);
  u64(48, leaf.length);
  u64(56, dataOffset);
  u64(64, dataLength);
  u64(72, tiles.length);
  u64(80, tiles.length);
  u64(88, tiles.length);
  v.setUint8(96, 1); // clustered
  v.setUint8(97, Compression.None);
  v.setUint8(98, Compression.None);
  v.setUint8(99, TileType.Mvt);
  v.setUint8(100, minZoom);
  v.setUint8(101, maxZoom);
  archive.set(root, rootOffset);
  archive.set(leaf, leafOffset);
  let at = dataOffset;
  for (const t of tiles) {
    archive.set(t.bytes, at);
    at += t.bytes.length;
  }
  return archive;
}

/** A `fetch` for a bucket holding `objects` (URL → { bytes, etag }), which
 *  the test can rewrite or delete between reads. It answers Range GETs and
 *  `list-type=2` listings the way S3 does, and refuses `cache: "reload"`
 *  the way workerd does. Every request is recorded. */
export function bucketFetch(objects) {
  const requests = [];
  const fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const range = new Headers(init.headers ?? input.headers).get("range");
    requests.push({ url, range });
    if (init.cache === "reload") throw new TypeError("Unsupported cache mode: reload");
    const { origin, searchParams } = new URL(url);
    if (searchParams.get("list-type") === "2") {
      const prefix = `${origin}/${searchParams.get("prefix")}`;
      const names = new Set(
        [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).split("/")[0]),
      );
      const xml = [...names].map((n) => `<CommonPrefixes><Prefix>tiles/${n}/</Prefix></CommonPrefixes>`);
      return new Response(`<ListBucketResult>${xml.join("")}</ListBucketResult>`);
    }
    const object = objects.get(url);
    if (!object) return new Response("NoSuchKey", { status: 404 });
    const [, from, to] = range.match(/^bytes=(\d+)-(\d+)$/);
    const body = object.bytes.slice(Number(from), Number(to) + 1);
    return new Response(body, {
      status: 206,
      headers: { etag: object.etag, "content-length": String(body.length) },
    });
  };
  return { fetch, requests };
}

const bigVarint = (n) => {
  const out = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
};
const bytesField = (number, payload) => [...bigVarint(number * 8 + 2), ...bigVarint(payload.length), ...payload];
const varintField = (number, value) => [...bigVarint(number * 8), ...bigVarint(value)];
const utf8 = (s) => [...new TextEncoder().encode(s)];

/** One MVT `Value` message. `v` is `{ string }`, `{ double }`, `{ uint }`,
 *  `{ sint }` or `{ bool }`. */
function valueMessage(v) {
  if ("string" in v) return bytesField(1, utf8(v.string));
  if ("double" in v) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v.double, true);
    return [...bigVarint(3 * 8 + 1), ...b];
  }
  if ("uint" in v) return varintField(5, v.uint);
  if ("sint" in v) return varintField(6, (BigInt(v.sint) << 1n) ^ (BigInt(v.sint) >> 63n));
  if ("bool" in v) return varintField(7, v.bool ? 1 : 0);
  throw new Error(`unknown value ${JSON.stringify(v)}`);
}

/** A vector tile from `layers`, written field by field as the spec lays
 *  them out. Each feature names its tags as indices into its layer's `keys`
 *  and `values`; `unpackedTags` writes them one varint per field. */
export function vectorTile(layers) {
  const tile = [];
  for (const l of layers) {
    const body = [...bytesField(1, utf8(l.name))];
    for (const f of l.features) {
      const feature = [];
      if (f.id !== undefined) feature.push(...varintField(1, f.id));
      if (f.unpackedTags) for (const t of f.tags) feature.push(...varintField(2, t));
      else if (f.tags.length) feature.push(...bytesField(2, f.tags.flatMap(bigVarint)));
      feature.push(...varintField(3, f.type));
      feature.push(...bytesField(4, f.geometry.flatMap(bigVarint)));
      body.push(...bytesField(2, feature));
    }
    for (const k of l.keys) body.push(...bytesField(3, utf8(k)));
    for (const v of l.values) body.push(...bytesField(4, valueMessage(v)));
    body.push(...varintField(5, l.extent ?? 4096));
    body.push(...varintField(15, l.version ?? 2));
    tile.push(...bytesField(3, body));
  }
  return new Uint8Array(tile);
}
