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

/** Where the newest release is kept, so a cold isolate need not list the
 *  bucket before it can look a tile up. */
export const RELEASE_CACHE_KEY = `${CACHE_ORIGIN}/release`;

function rangeCacheKey(archiveUrl: string, offset: number, length: number): Request {
  const { host, pathname } = new URL(archiveUrl);
  return new Request(`${CACHE_ORIGIN}/range/${host}${pathname}/${offset}-${length}`);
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

/** Wraps an archive's `FetchSource` so its header and directory reads go
 *  through the edge cache, and times its tile reads.
 *
 *  The pmtiles library keeps the header and directories per isolate, but
 *  an isolate is short-lived and every new one read them again from the
 *  bucket: a second or more before the first tile. Here they come from
 *  the edge instead, keyed on the archive URL (which carries the release)
 *  and the byte range.
 *
 *  Tile reads are told apart by the `AbortSignal`: the library passes the
 *  request's signal down for the tile read only, never for the header or a
 *  directory. Those are not cached here, since `serveCachedTile` keeps the
 *  tile itself, and their time is filed under the signal so the caller can
 *  report it. One instance serves every request on the isolate, hence the
 *  map rather than a field.
 *
 *  The write is awaited rather than handed to `waitUntil`: this object
 *  outlives the request that made it, and a directory is written once per
 *  isolate at most, so the wait is a local write against a bucket read. */
export class ArchiveSource implements Source {
  readonly #inner: Source;
  readonly #cache: Cache;
  readonly #tileReadMs = new WeakMap<AbortSignal, number>();

  constructor(inner: Source, cache: Cache) {
    this.#inner = inner;
    this.#cache = cache;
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
    if (signal) {
      const startedAt = Date.now();
      const res = await this.#inner.getBytes(offset, length, signal, etag);
      this.#tileReadMs.set(signal, (this.#tileReadMs.get(signal) ?? 0) + Date.now() - startedAt);
      return res;
    }

    const key = rangeCacheKey(this.getKey(), offset, length);
    const hit = await this.#cache.match(key);
    if (hit) {
      return { data: await hit.arrayBuffer(), etag: hit.headers.get("x-archive-etag") ?? undefined };
    }

    const res = await this.#inner.getBytes(offset, length, undefined, etag);
    // Only a full read is kept. The header read asks for more than it
    // needs and could come back short on a small archive, which is right
    // to use but wrong to file under the length that was asked for.
    if (res.data.byteLength === length) {
      const headers: Record<string, string> = { "cache-control": `public, max-age=${EDGE_TTL_S}` };
      if (res.etag) headers["x-archive-etag"] = res.etag;
      try {
        await this.#cache.put(key, new Response(res.data.slice(0), { headers }));
      } catch (e) {
        console.warn(`overture: range cache write failed (${String(e)})`);
      }
    }
    return res;
  }

  /** Time spent reading tile bytes for the request that owns `signal`. */
  tileReadMs(signal: AbortSignal): number {
    return this.#tileReadMs.get(signal) ?? 0;
  }
}
