// The edge cache in front of the Overture routes (see src/overture.ts).
//
// Overture's archives sit in one US-west bucket, and every read of one is a
// Range GET across the Pacific or the Atlantic for most of our users: a
// cold tile measured 1 to 3 seconds from Japan, most of it the bucket. A
// release never changes once published, so everything read from it can be
// kept for as long as the release is served. The release is part of every
// key, so a new one starts a fresh namespace and nothing is ever purged.
//
// Keys are built from what the server resolved, never from the request:
// no query string, header or cookie reaches them, so a caller can neither
// split the cache nor plant an entry in it.

import type { RangeResponse, Source } from "pmtiles";

/** Never fetched; the Cache API only needs a URL to file entries under.
 *  On our own hostname so the entries sit in this worker's zone. */
const CACHE_ORIGIN = "https://papers.reearth.land/__cache/overture/v1";

/** How long the edge keeps a tile or a directory. Anything read from a
 *  release is valid for as long as that release is served, which is about
 *  a month, so the bound is the edge's own eviction more than this. */
const EDGE_TTL_S = 30 * 24 * 60 * 60;

/** What clients get. The route path doesn't change when the release does,
 *  so these tiles can't be immutable: a moderate TTL with SWR is what lets
 *  a new release reach clients within the day. */
export const TILE_CACHE_CONTROL = "public, max-age=3600, stale-while-revalidate=86400";

/** One tile of one theme's archive in one release: everything that decides
 *  its bytes. `theme` comes from the tileset registry and z/x/y from the
 *  route's digit groups. */
export interface TileAddress {
  theme: string;
  release: string;
  z: number;
  x: number;
  y: number;
}

export function tileCacheKey(a: TileAddress): Request {
  return new Request(`${CACHE_ORIGIN}/tile/${a.release}/${a.theme}/${a.z}/${a.x}/${a.y}.mvt`);
}

/** The answer for `key` from the edge, or `produce`'s, kept for next time
 *  if it is a tile.
 *
 *  Only a 200 with bytes is stored. Errors (thrown or answered), the 204
 *  for a tile the archive doesn't have and the 404 for a zoom it doesn't
 *  carry all go out as they are and are produced again next time. `x-papers-cache`
 *  says which way the answer came. */
export async function serveCachedTile(
  cache: Cache,
  ctx: Pick<ExecutionContext, "waitUntil">,
  key: Request,
  produce: () => Promise<Response>,
): Promise<Response> {
  const hit = await cache.match(key);
  if (hit) {
    const response = new Response(hit.body, hit);
    response.headers.set("cache-control", TILE_CACHE_CONTROL);
    response.headers.set("x-papers-cache", "hit");
    return response;
  }

  const produced = await produce();
  if (produced.status !== 200) {
    const response = new Response(produced.body, produced);
    response.headers.set("x-papers-cache", "miss");
    return response;
  }
  const bytes = await produced.arrayBuffer();
  const response = new Response(bytes, produced);
  response.headers.set("x-papers-cache", "miss");
  if (bytes.byteLength > 0) {
    const stored = new Response(bytes, produced);
    stored.headers.set("cache-control", `public, max-age=${EDGE_TTL_S}`);
    stored.headers.delete("server-timing");
    ctx.waitUntil(cache.put(key, stored));
  }
  return response;
}

/** Wraps an archive's `FetchSource` and times its tile reads.
 *
 *  One instance serves every request on the isolate, so the time is filed
 *  under the `AbortSignal` the request handed `getZxy`: the pmtiles library
 *  passes it down for the tile read only, never for the header or directory
 *  reads, which is what lets the caller tell the two apart. */
export class ArchiveSource implements Source {
  readonly #inner: Source;
  readonly #tileReadMs = new WeakMap<AbortSignal, number>();

  constructor(inner: Source) {
    this.#inner = inner;
  }

  getKey(): string {
    return this.#inner.getKey();
  }

  async getBytes(
    offset: number,
    length: number,
    signal?: AbortSignal,
    etag?: string,
  ): Promise<RangeResponse> {
    const startedAt = Date.now();
    const res = await this.#inner.getBytes(offset, length, signal, etag);
    if (signal) {
      this.#tileReadMs.set(signal, (this.#tileReadMs.get(signal) ?? 0) + Date.now() - startedAt);
    }
    return res;
  }

  /** Time spent reading tile bytes for the request that owns `signal`. */
  tileReadMs(signal: AbortSignal): number {
    return this.#tileReadMs.get(signal) ?? 0;
  }
}
