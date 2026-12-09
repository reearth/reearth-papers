// The edge cache in front of the Overture routes (see src/overture.ts).
//
// Overture's archives sit in one US-west bucket, and every read of one is a
// Range GET across the Pacific or the Atlantic for most of our users, slow
// enough to dominate a tile (CONTRIBUTING.md section 9 has the numbers).
// Tile answers are keyed on the release and directory ranges on the
// archive's ETag, so a new release or a rewritten archive starts a fresh
// namespace and nothing is ever purged. The header, which names the ETag,
// is kept for an hour.
//
// Keys are built from what the server resolved or the bucket answered,
// never from the request: no query string, header or cookie reaches them,
// so a caller can neither split the cache nor plant an entry in it.

import { EtagMismatch, type RangeResponse, type Source } from "pmtiles";

/** Never fetched; the Cache API only needs a URL to file entries under.
 *  On our own hostname so the entries sit in this worker's zone. */
const CACHE_ORIGIN = "https://papers.reearth.land/__cache/overture/v1";

/** How long the edge keeps a tile, or an archive range keyed on its ETag.
 *  Either is valid for as long as its release is served, which is about a
 *  month, so the bound is the edge's own eviction more than this. */
const EDGE_TTL_S = 30 * 24 * 60 * 60;

/** How long the edge keeps a range read before the archive's ETag is known,
 *  which is the header. It is what tells a new isolate which version of the
 *  archive to read, so it is kept no longer than the release name is. */
const UNVERSIONED_TTL_S = 60 * 60;

/** What clients get. The route path doesn't change when the release does,
 *  so these tiles can't be immutable: a moderate TTL with SWR is what lets
 *  a new release reach clients within the day. */
export const TILE_CACHE_CONTROL = "public, max-age=3600, stale-while-revalidate=86400";

/** One tile of one theme's archive in one release: everything that decides
 *  its bytes. `theme` and `variant` come from the tileset registry and
 *  z/x/y from the route's digit groups. */
export interface TileAddress {
  theme: string;
  /** The variant's name, for a tile cut from the theme's (see overture.ts). */
  variant?: string;
  release: string;
  z: number;
  x: number;
  y: number;
}

export function tileCacheKey(a: TileAddress): Request {
  const tileset = a.variant ? `${a.theme}/${a.variant}` : a.theme;
  return new Request(`${CACHE_ORIGIN}/tile/${a.release}/${tileset}/${a.z}/${a.x}/${a.y}.mvt`);
}

export const RELEASE_CACHE_KEY = `${CACHE_ORIGIN}/release`;

function rangeCacheKey(archiveUrl: string, offset: number, length: number, etag?: string): Request {
  const { host, pathname } = new URL(archiveUrl);
  const version = etag ? encodeURIComponent(etag) : "unversioned";
  return new Request(`${CACHE_ORIGIN}/range/${host}${pathname}/${version}/${offset}-${length}`);
}

/** The bucket answered 404 or 403 for a read of an archive: its release
 *  has rolled out of the bucket. */
export class ArchiveGone extends Error {}

/** How long a listing that named no newer release is trusted. A 404 or 403
 *  is not always a gone release: a theme's archive can be missing from a
 *  release that is listed, and then every tile of it answers so. This
 *  bounds those to one listing a minute per isolate. */
export const GONE_RELIST_MS = 60 * 1000;

/** What replaces a release the bucket no longer has, asked of `list` once
 *  per isolate: requests that find the same release gone, together or
 *  after the answer came, share one listing. `list` answers the newer
 *  release, or null if there is none, and a null is asked again after
 *  `GONE_RELIST_MS`. */
export class GoneReleaseCheck {
  readonly #list: (gone: string) => Promise<string | null>;
  readonly #now: () => number;
  #last: { gone: string; fresh: Promise<string | null>; until: number } | null = null;

  constructor(list: (gone: string) => Promise<string | null>, now: () => number = Date.now) {
    this.#list = list;
    this.#now = now;
  }

  replacement(gone: string): Promise<string | null> {
    if (this.#last?.gone === gone && this.#now() < this.#last.until) return this.#last.fresh;
    const last = { gone, fresh: this.#list(gone), until: Infinity };
    this.#last = last;
    const settled = (fresh: string | null) => {
      if (fresh === null) last.until = this.#now() + GONE_RELIST_MS;
    };
    last.fresh.then(settled, () => settled(null));
    return last.fresh;
  }
}

/** The headers of a tile answer that describe its bytes. A match also
 *  carries the edge's own (`age`, `date`, `cf-cache-status`) and the
 *  entry's TTL, and an `age` past the client's max-age would make the
 *  tile stale on arrival. */
const TILE_HEADERS = ["content-type", "x-overture-release", "x-attribution"];

export function tileHeaders(from: Headers): Headers {
  const headers = new Headers({ "cache-control": TILE_CACHE_CONTROL });
  for (const name of TILE_HEADERS) {
    const value = from.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

/** A tile, as a 200 answer's bytes and headers. The bytes are held once
 *  and handed on, not read out of a Response: the largest are tens of MB,
 *  and each Response made from them is a copy. */
export interface TileBytes {
  bytes: Uint8Array;
  headers: Headers;
}

/** What makes a tile: the tile, or an answer that is not one (a 204, a
 *  404, a 502), which goes out as it is and is never stored. */
export type Produced = TileBytes | Response;

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** `tile` as the miss it went out as, kept under `key` if it has bytes.
 *
 *  The answer streams the bytes, and the entry is made from them only once
 *  the client has read them all. A Response made from a buffer is a copy
 *  of it, and so is what a clone buffers while the edge write lags the
 *  client, so either way of storing it alongside held the tile once more
 *  at the peak. A client that goes away before the end stores nothing. */
function sendAndKeep(cache: Cache, ctx: Ctx, key: Request, tile: TileBytes): Response {
  const headers = new Headers(tile.headers);
  headers.set("x-cache", "miss");
  if (tile.bytes.byteLength === 0) return new Response(tile.bytes, { headers });
  const { readable, writable } = new FixedLengthStream(tile.bytes.byteLength);
  ctx.waitUntil(keepOnceSent(cache, key, tile, writable.getWriter()));
  return new Response(readable, { headers });
}

async function keepOnceSent(
  cache: Cache,
  key: Request,
  tile: TileBytes,
  writer: WritableStreamDefaultWriter<Uint8Array>,
): Promise<void> {
  try {
    await writer.write(tile.bytes);
    await writer.close();
  } catch {
    return;
  }
  await cache.put(key, edgeEntry(tile));
}

/** `tile` as the edge keeps it. A Response made from the bytes is a copy
 *  of them. */
function edgeEntry(tile: TileBytes): Response {
  const headers = new Headers(tile.headers);
  headers.set("cache-control", `public, max-age=${EDGE_TTL_S}`);
  headers.delete("server-timing");
  return new Response(tile.bytes, { headers });
}

function passOn(answer: Response): Response {
  const response = new Response(answer.body, answer);
  response.headers.set("x-cache", "miss");
  return response;
}

/** The answer for `key` from the edge, or `produce`'s, kept for next time
 *  if it is a tile.
 *
 *  Only a tile with bytes is stored. Errors (thrown or answered), the 204
 *  for a tile the archive doesn't have and the 404 for a zoom it doesn't
 *  carry all go out as they are and are produced again next time.
 *  `x-cache` says which way the answer came, `edge-hit` or `miss`, as it
 *  does on the render routes. */
export async function serveCachedTile(
  cache: Cache,
  ctx: Ctx,
  key: Request,
  produce: () => Promise<Produced>,
): Promise<Response> {
  const hit = await cache.match(key);
  if (hit) {
    const headers = tileHeaders(hit.headers);
    headers.set("x-cache", "edge-hit");
    return new Response(hit.body, { headers });
  }
  const produced = await produce();
  return produced instanceof Response ? passOn(produced) : sendAndKeep(cache, ctx, key, produced);
}

/** `derive` of `key`'s tile, which comes from the edge or from `produce`
 *  and is then kept as `serveCachedTile` would keep it, whatever `derive`
 *  answers. It is kept after `derive` has run, so the copy the store makes
 *  is not alive beside `derive`'s work. */
export async function deriveFromCachedTile(
  cache: Cache,
  ctx: Ctx,
  key: Request,
  produce: () => Promise<Produced>,
  derive: (tile: TileBytes) => Produced,
): Promise<Produced> {
  const hit = await cache.match(key);
  if (hit) return derive({ bytes: new Uint8Array(await hit.arrayBuffer()), headers: tileHeaders(hit.headers) });
  const produced = await produce();
  if (produced instanceof Response) return produced;
  try {
    return derive(produced);
  } finally {
    if (produced.bytes.byteLength > 0) ctx.waitUntil(cache.put(key, edgeEntry(produced)));
  }
}

/** Wraps an archive's `FetchSource` so its header and directory reads go
 *  through the edge cache, and times its tile reads.
 *
 *  The pmtiles library keeps the header and directories per isolate, but
 *  an isolate is short-lived and every new one read them again from the
 *  bucket: a second or more before the first tile. Here they come from
 *  the edge instead, keyed on the archive URL, the byte range and the ETag
 *  the library asks for, so ranges of two versions of an archive are
 *  never mixed. The header is read before the ETag is known; it is kept
 *  for an hour, and dropped when a read against the ETag it carries finds
 *  the archive changed, so the library's retry reads the new header.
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
  readonly #open: () => Source;
  #inner: Source;
  readonly #cache: Cache;
  readonly #tileReadMs = new WeakMap<AbortSignal, number>();
  readonly #unversionedKeys = new Set<string>();

  /** `open` makes the source that reads the bucket. It is called again
   *  after an ETag mismatch: a `FetchSource` that saw one asks every later
   *  fetch for `cache: "reload"`, which workerd rejects. */
  constructor(open: () => Source, cache: Cache) {
    this.#open = open;
    this.#inner = open();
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
      const res = await this.#read(offset, length, signal, etag);
      this.#tileReadMs.set(signal, (this.#tileReadMs.get(signal) ?? 0) + Date.now() - startedAt);
      return res;
    }

    const key = rangeCacheKey(this.getKey(), offset, length, etag);
    if (!etag) this.#unversionedKeys.add(key.url);
    const hit = await this.#cache.match(key);
    if (hit) {
      return { data: await hit.arrayBuffer(), etag: hit.headers.get("x-archive-etag") ?? undefined };
    }

    const res = await this.#read(offset, length, undefined, etag);
    // Only a full read is kept. The header read asks for more than it
    // needs and could come back short on a small archive, which is right
    // to use but wrong to file under the length that was asked for.
    if (res.data.byteLength === length) {
      const ttl = etag ? EDGE_TTL_S : UNVERSIONED_TTL_S;
      const headers: Record<string, string> = { "cache-control": `public, max-age=${ttl}` };
      if (res.etag) headers["x-archive-etag"] = res.etag;
      try {
        await this.#cache.put(key, new Response(res.data.slice(0), { headers }));
      } catch (e) {
        console.warn(`overture: range cache write failed (${String(e)})`);
      }
    }
    return res;
  }

  async #read(
    offset: number,
    length: number,
    signal: AbortSignal | undefined,
    etag: string | undefined,
  ): Promise<RangeResponse> {
    try {
      return await this.#inner.getBytes(offset, length, signal, etag);
    } catch (e) {
      if (e instanceof EtagMismatch) {
        this.#inner = this.#open();
        // Before rethrowing: the library retries on this error by reading
        // the header again, and that read must not find the stale one.
        await Promise.all(
          [...this.#unversionedKeys].map((url) =>
            this.#cache
              .delete(url)
              .catch((e) => console.warn(`overture: range cache delete failed (${String(e)})`)),
          ),
        );
      } else if (e instanceof Error && /^Bad response code: 40[34]$/.test(e.message)) {
        // FetchSource's only report of the status.
        throw new ArchiveGone(`${this.getKey()}: ${e.message}`, { cause: e });
      }
      throw e;
    }
  }

  tileReadMs(signal: AbortSignal): number {
    return this.#tileReadMs.get(signal) ?? 0;
  }
}
