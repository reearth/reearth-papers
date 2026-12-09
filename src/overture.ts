// Vector tile endpoints backed by Overture Maps' official PMTiles
// archives — read straight from S3 over HTTP Range, no R2 mirror.
//
// Overture publishes no XYZ tile server: the only ready-to-serve tiles
// it ships are per-theme PMTiles archives in the public
// `overturemaps-extras-us-west-2` bucket (the GeoParquet release is the
// real product; these tiles are a convenience). So we can't register
// Overture as a plain passthrough (`upstreamTiles` needs a {z}/{x}/{y}
// upstream). Instead the worker acts as the origin: it range-reads the
// remote PMTiles directory + tile bytes with the pmtiles library's
// `FetchSource` and re-serves them at /<id>/{z}/{x}/{y}.mvt. The browser
// only ever talks to us (same origin), so S3 needs no CORS — only HTTP
// Range, which it has.
//
// Caching: the bucket is far from most users, so every read of it is
// slow (CONTRIBUTING.md section 9 has the numbers). Tile answers, the
// archives' header and directory ranges, and the resolved release are
// kept in the edge cache, which this worker writes itself
// (src/overture_cache.ts): a Worker's own response is not cached at the
// edge by its cache-control alone. The edge is per colo, so the first
// request for a tile in each colo still reads the bucket. Nothing goes
// to R2.
//
// Registry-driven, mirroring naturalearth_vector.ts: the central
// registry (src/tilesets.ts) maps over OVERTURE_TILESETS. The MVT layer
// ids + zoom ranges below were read from the live archives' metadata —
// keep them in sync when bumping OVERTURE_RELEASE.

import { attributionOf } from "./credits.js";
import { FetchSource, PMTiles } from "pmtiles";

import {
  ArchiveGone,
  ArchiveSource,
  deriveFromCachedTile,
  GoneReleaseCheck,
  type Produced,
  RELEASE_CACHE_KEY,
  serveCachedTile,
  TILE_CACHE_CONTROL,
  tileCacheKey,
  type TileBytes,
  tileHeaders,
} from "./overture_cache.js";
import { keepProperties, MalformedTile } from "./mvt_properties.js";
import { headerSafeHtml } from "./render_cache.js";

// Overture ships monthly releases and the version is part of the S3
// path, but nothing here pins one. Overture holds a rolling window of
// releases in that bucket — usually two — and deletes what falls out of
// it, so a pinned version is a dated bomb: `2026-06-17.0` was simply
// gone one day, and every tile on these five routes became a 500.
//
// So the release is *resolved* instead — `currentRelease` below lists
// the bucket and takes the newest, cached per isolate and at the edge for
// an hour each. Every tile and range key carries the release, so a new
// one starts from an empty namespace and nothing is purged. The route path
// (/overture_*/{z}/{x}/{y}.mvt) doesn't change when the release does,
// and tiles go out to clients with a one-hour TTL, so a new release
// reaches them within the day on its own.
//
// This constant is what's left of the pin: the release the layer ids and
// zoom ranges below were read from, and the release we fall back to if
// the bucket can't be listed. Refresh it with
// `node scripts/overture-release.mjs --bump`, which also rewrites those
// zoom numbers from the new archives' metadata — they do move (Overture
// dropped `building`'s minzoom from 6 to 4 in `2026-08-19.0`).
export const OVERTURE_RELEASE = "2026-08-19.0";

const S3_BUCKET = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com";
const S3_BASE = `${S3_BUCKET}/tiles`;

const archiveUrl = (release: string, theme: string) =>
  `${S3_BASE}/${release}/${theme}.pmtiles`;

// Overture data licensing differs per theme (e.g. transportation and
// divisions are ODbL/OSM-derived, places is CDLA Permissive 2.0). We
// surface a single shared credit covering the foundation and the OSM
// contributors behind the OSM-derived themes.
export const OVERTURE_ATTRIBUTION = attributionOf("overture");

/** One MVT layer of an Overture theme archive. `geometry` is the
 *  viewer-inspector hint (fill / line / circle). A few Overture layers
 *  carry mixed geometries; the hint picks the dominant one. */
export interface OvertureLayer {
  id: string;
  description: string;
  geometry: "polygon" | "line" | "point";
  /** Coarsest zoom this layer carries data at (from archive metadata). */
  minzoom: number;
}

export interface OvertureTileset {
  /** Route id: `/<id>/{z}/{x}/{y}.mvt`. */
  id: string;
  /** Public catalog id. */
  catalogId: string;
  name: string;
  catalogName: string;
  description: string;
  /** S3 archive basename (`<theme>.pmtiles`). */
  theme: string;
  minzoom: number;
  /** Native max zoom (the archive's header maxZoom); clients overzoom. */
  maxzoom: number;
  layers: readonly OvertureLayer[];
  /** Set on a tileset that serves `theme`'s tiles with fewer properties. */
  variant?: OvertureVariant;
}

/** A fixed cut of a theme's tiles that keeps only `fields`, in every
 *  layer. Its tiles are cached under `name`, beside the theme's full ones.
 *  `fields` also goes out as each layer's TileJSON `fields`, so the
 *  document says exactly what the tiles hold. */
export interface OvertureVariant {
  name: string;
  fields: Readonly<Record<string, "String" | "Number">>;
}

/** What a map needs to draw and label a place and open its card: its
 *  GERS id and version, names, category, confidence, whether it is open,
 *  its address, website and brand. A JSON-encoded property is a String.
 *
 *  Only these are kept: any other property, including one a later release
 *  adds, is dropped. Of today's, that is `sources` (Overture's provenance
 *  per property, two thirds of a city tile's bytes) and the contact
 *  details `phones`, `emails` and `socials`; measured over ten z14 city
 *  tiles of 2026-11-18.0, those four were 71% of the bytes. */
const PLACES_SLIM: OvertureVariant = {
  name: "slim",
  fields: {
    id: "String",
    version: "Number",
    "@name": "String",
    names: "String",
    basic_category: "String",
    taxonomy: "String",
    confidence: "Number",
    operating_status: "String",
    addresses: "String",
    websites: "String",
    brand: "String",
  },
};

// Layer ids, zoom ranges and theme zoom caps were read from the live
// 2026-06-17.0 archives' PMTiles metadata. The `addresses` theme (z14
// only, hundreds of millions of points) is intentionally omitted.
const THEME_TILESETS: readonly OvertureTileset[] = [
  {
    id: "overture_base",
    catalogId: "overture-base",
    name: "Overture — base",
    catalogName: "Overture Base",
    description:
      "Overture Maps base theme — land, land cover, land use, water, " +
      "bathymetry and infrastructure polygons/lines, served from " +
      "Overture's official PMTiles. z0–13.",
    theme: "base",
    minzoom: 0,
    maxzoom: 13,
    layers: [
      { id: "land", description: "Land polygons", geometry: "polygon", minzoom: 0 },
      { id: "land_cover", description: "Land cover polygons", geometry: "polygon", minzoom: 0 },
      { id: "land_use", description: "Land use polygons", geometry: "polygon", minzoom: 6 },
      { id: "water", description: "Water polygons and waterways", geometry: "polygon", minzoom: 0 },
      { id: "bathymetry", description: "Bathymetry depth polygons", geometry: "polygon", minzoom: 0 },
      {
        id: "infrastructure",
        description: "Infrastructure (mixed point/line/polygon)",
        geometry: "point",
        minzoom: 13,
      },
    ],
  },
  {
    id: "overture_buildings",
    catalogId: "overture-buildings",
    name: "Overture — buildings",
    catalogName: "Overture Buildings",
    description:
      "Overture Maps buildings theme — building footprints and 3D " +
      "building parts, served from Overture's official PMTiles. z6–14.",
    theme: "buildings",
    minzoom: 0,
    maxzoom: 14,
    layers: [
      { id: "building", description: "Building footprint polygons", geometry: "polygon", minzoom: 4 },
      {
        id: "building_part",
        description: "Building part polygons (3D detail)",
        geometry: "polygon",
        minzoom: 8,
      },
    ],
  },
  {
    id: "overture_places",
    catalogId: "overture-places",
    name: "Overture — places",
    catalogName: "Overture Places",
    description:
      "Overture Maps places theme — points of interest (businesses, " +
      "landmarks, amenities), served from Overture's official PMTiles. " +
      "z14 only.",
    theme: "places",
    minzoom: 0,
    maxzoom: 14,
    layers: [{ id: "place", description: "Place points (POIs)", geometry: "point", minzoom: 14 }],
  },
  {
    id: "overture_transportation",
    catalogId: "overture-transportation",
    name: "Overture — transportation",
    catalogName: "Overture Transportation",
    description:
      "Overture Maps transportation theme — road/rail/path segments and " +
      "their connectors, served from Overture's official PMTiles. z4–14.",
    theme: "transportation",
    minzoom: 0,
    maxzoom: 14,
    layers: [
      { id: "segment", description: "Transportation segments (roads, rail, paths)", geometry: "line", minzoom: 4 },
      { id: "connector", description: "Segment connectors", geometry: "point", minzoom: 13 },
    ],
  },
  {
    id: "overture_divisions",
    catalogId: "overture-divisions",
    name: "Overture — divisions",
    catalogName: "Overture Divisions",
    description:
      "Overture Maps divisions theme — administrative division points, " +
      "area polygons and boundary lines, served from Overture's official " +
      "PMTiles. z0–12.",
    theme: "divisions",
    minzoom: 0,
    maxzoom: 12,
    layers: [
      { id: "division", description: "Division label points", geometry: "point", minzoom: 0 },
      { id: "division_area", description: "Division area polygons", geometry: "polygon", minzoom: 0 },
      {
        id: "division_boundary",
        description: "Division boundary lines",
        geometry: "line",
        minzoom: 0,
      },
    ],
  },
];

// The variants are derived from their theme's entry rather than written
// out, so `scripts/overture-release.mjs` keeps finding one literal per theme
// and a bump moves the variant's zooms with the theme's.
export const OVERTURE_TILESETS: readonly OvertureTileset[] = [
  ...THEME_TILESETS,
  ...THEME_TILESETS.filter((t) => t.theme === "places").map(
    (places): OvertureTileset => ({
      ...places,
      id: "overture_places_slim",
      catalogId: "overture-places-slim",
      name: "Overture — places (slim)",
      catalogName: "Overture Places (slim)",
      description:
        "The Overture places tiles keeping only these properties: " +
        `${Object.keys(PLACES_SLIM.fields).join(", ")}. ` +
        "About 29% of the bytes. z14 only.",
      variant: PLACES_SLIM,
    }),
  ),
];

export const OVERTURE_TILESETS_BY_ID: ReadonlyMap<string, OvertureTileset> = new Map(
  OVERTURE_TILESETS.map((t) => [t.id, t]),
);

// -- serving ---------------------------------------------------------------

// One PMTiles wrapper per release+theme, kept at module scope so the
// pmtiles library's header/directory cache survives between requests on
// the same isolate. A new isolate gets those from the edge cache through
// `ArchiveSource` instead of the bucket.
interface Archive {
  pmtiles: PMTiles;
  source: ArchiveSource;
}

const archiveCache = new Map<string, Archive>();

function getArchive(release: string, theme: string): Archive {
  const key = `${release}/${theme}`;
  let archive = archiveCache.get(key);
  if (!archive) {
    const url = archiveUrl(release, theme);
    const source = new ArchiveSource(() => new FetchSource(url), caches.default);
    archive = { pmtiles: new PMTiles(source), source };
    archiveCache.set(key, archive);
  }
  return archive;
}

/** How long a resolved release is trusted before the bucket is listed
 *  again. Overture publishes monthly, so this only has to be short
 *  enough that a new release is picked up promptly — and long enough
 *  that the listing is nowhere near the per-tile path. */
const RELEASE_TTL_MS = 60 * 60 * 1000;

/** The newest release this isolate has seen, and when it saw it. Two
 *  requests racing here both list and both write the same answer, which
 *  is fine once an hour. */
let resolved: { release: string; at: number } | null = null;

/** Newest release still in the bucket, or null if it can't be listed.
 *
 *  Names are `YYYY-MM-DD.N`; compare the date and the number separately
 *  rather than betting that N never reaches double digits. */
async function newestRelease(): Promise<string | null> {
  const res = await fetch(`${S3_BUCKET}/?list-type=2&delimiter=/&prefix=tiles%2F`);
  if (!res.ok) return null;
  const xml = await res.text();
  const names = [...xml.matchAll(/<Prefix>tiles\/(\d{4}-\d{2}-\d{2}\.\d+)\/<\/Prefix>/g)].map(
    (m) => m[1],
  );
  let best: string | null = null;
  for (const name of names) {
    if (best === null || compareReleases(name, best) > 0) best = name;
  }
  return best;
}

function compareReleases(a: string, b: string): number {
  const [da, na] = a.split(".");
  const [db, nb] = b.split(".");
  if (da !== db) return da < db ? -1 : 1;
  return Number(na ?? 0) - Number(nb ?? 0);
}

/** The release to serve from. A failed listing keeps the last answer if
 *  we have one, and `OVERTURE_RELEASE` if we don't — both beat failing
 *  the tile over a listing that will probably work next time. */
async function currentRelease(): Promise<string> {
  if (resolved && Date.now() - resolved.at < RELEASE_TTL_MS) return resolved.release;
  const newest = await sharedNewestRelease();
  if (!newest) return resolved?.release ?? OVERTURE_RELEASE;
  if (resolved && resolved.release !== newest) {
    console.log(`overture: release ${resolved.release} → ${newest}`);
  }
  resolved = { release: newest, at: Date.now() };
  return newest;
}

/** `newestRelease`, shared through the edge cache for as long as one
 *  isolate trusts it. A listing is a bucket round trip, which on a cold
 *  isolate was most of the wait for a tile the edge already held. A new
 *  release can therefore take two TTLs to reach a colo. */
async function sharedNewestRelease(): Promise<string | null> {
  const hit = await caches.default.match(RELEASE_CACHE_KEY);
  if (hit) return hit.text();
  const newest = await newestRelease();
  if (newest) await shareRelease(newest);
  return newest;
}

async function shareRelease(release: string): Promise<void> {
  const headers = { "cache-control": `public, max-age=${RELEASE_TTL_MS / 1000}` };
  await caches.default
    .put(RELEASE_CACHE_KEY, new Response(release, { headers }))
    .catch((e) => console.warn(`overture: release cache write failed (${String(e)})`));
}

/** A release that has gone from the bucket shows up as a 404 on whichever
 *  read of its archive first misses every cache: the header, a directory
 *  or the tile. The listing that named it may be an hour old in this
 *  isolate and another hour at the edge, so list the bucket itself, and on
 *  a newer answer tell both before reading from it. Every request that
 *  finds the release gone meanwhile waits on the same listing. */
const goneReleases = new GoneReleaseCheck(async (gone) => {
  const fresh = await newestRelease().catch((e) => {
    console.warn(`overture: listing the bucket failed (${String(e)})`);
    return null;
  });
  if (!fresh || fresh === gone) return null;
  resolved = { release: fresh, at: Date.now() };
  await shareRelease(fresh);
  return fresh;
});

/** The answer for one tile from one release's archive. Throws
 *  `ArchiveGone` if the release is no longer in the bucket.
 *
 *  A failed read drops the archive's wrapper: the pmtiles library keeps
 *  the promise of each header and directory read, a rejected one too, so
 *  an archive that failed a read once would fail every later request on
 *  this isolate. The next request makes a new wrapper and reads again. */
async function readTile(
  theme: string,
  release: string,
  match: { z: number; x: number; y: number },
): Promise<Produced> {
  const archive = getArchive(release, theme);
  try {
    return await readFrom(archive, release, match);
  } catch (e) {
    const key = `${release}/${theme}`;
    if (archiveCache.get(key) === archive) archiveCache.delete(key);
    throw e;
  }
}

async function readFrom(
  archive: Archive,
  release: string,
  match: { z: number; x: number; y: number },
): Promise<Produced> {
  const t1 = Date.now();
  const header = await archive.pmtiles.getHeader();
  if (match.z < header.minZoom || match.z > header.maxZoom) {
    return new Response("zoom out of range", { status: 404 });
  }
  const t2 = Date.now();

  const signal = new AbortController().signal;
  const tile = await archive.pmtiles.getZxy(match.z, match.x, match.y, signal);
  const t3 = Date.now();
  const tileMs = archive.source.tileReadMs(signal);
  // `header` is the header and root directory read, `dir` the leaf
  // directory reads, `tile` the tile's own bytes.
  const timing = `header;dur=${t2 - t1}, dir;dur=${t3 - t2 - tileMs}, tile;dur=${tileMs}`;

  // 204 (not 404) for an absent tile: MapLibre's vector source treats it
  // as a successful empty tile, correct for sparse coverage. Same
  // rationale as pmtiles.ts / naturalearth_vector.ts. Not kept: with the
  // directories at the edge, answering it again costs no bucket read.
  if (!tile) return new Response(null, { status: 204, headers: { "server-timing": timing } });

  // The archives are gzip-compressed, but `getZxy` returns
  // already-decompressed bytes (it consults the header's tileCompression
  // internally). Send raw with no Content-Encoding — see pmtiles.ts.
  return {
    bytes: new Uint8Array(tile.data),
    headers: new Headers({
      "content-type": "application/vnd.mapbox-vector-tile",
      "cache-control": TILE_CACHE_CONTROL,
      // Which release actually served this tile. Nothing pins it, so
      // this is the only way to see from outside what the routes are
      // currently reading.
      "x-overture-release": release,
      "x-attribution": headerSafeHtml(OVERTURE_ATTRIBUTION),
      "server-timing": timing,
    }),
  };
}

export async function handleOvertureTile(
  ctx: ExecutionContext,
  tileset: Pick<OvertureTileset, "theme" | "variant">,
  match: { z: number; x: number; y: number },
): Promise<Response> {
  const { theme, variant } = tileset;
  // A Worker's clock only moves on I/O, and every step timed here is I/O,
  // so these spans are real. Tile decompression is CPU and lands in none.
  const t0 = Date.now();
  const listed = await currentRelease();
  const tr = Date.now();
  // Keyed on the release this isolate resolved. If that release has gone
  // and the answer comes from a newer one, it is stored under the old key,
  // which only an isolate still resolving the old release looks up, and
  // that isolate would fall over to the same answer.
  const address = { theme, release: listed, ...match };
  const read = async () => {
    try {
      return await readTile(theme, listed, match);
    } catch (e) {
      if (!(e instanceof ArchiveGone)) throw e;
      // The listing is shared with other requests, so it must outlive this
      // one if its client goes away.
      const replacing = goneReleases.replacement(listed);
      ctx.waitUntil(replacing);
      const fresh = await replacing;
      if (!fresh) throw e;
      console.warn(`overture: ${listed} unreadable (${e.message}); serving ${fresh}`);
      return readTile(theme, fresh, match); // if this fails too, the failure is real
    }
  };
  // A variant is cut from the full tile, which comes from the edge when it
  // is there, so the bucket is read once for both.
  const response = variant
    ? await serveCachedTile(caches.default, ctx, tileCacheKey({ ...address, variant: variant.name }), () =>
        deriveFromCachedTile(caches.default, ctx, tileCacheKey(address), read, (full) => cut(full, variant)),
      )
    : await serveCachedTile(caches.default, ctx, tileCacheKey(address), read);

  const produced = response.headers.get("server-timing");
  response.headers.set(
    "server-timing",
    `release;dur=${tr - t0}${produced ? `, ${produced}` : ""}, total;dur=${Date.now() - t0}`,
  );
  return response;
}

/** The largest full tile a variant is cut from. A slim request that
 *  misses both entries peaks at the full tile twice plus the slim tile
 *  (CONTRIBUTING.md section 9): about 96 MB of the Worker's 128 MB at
 *  this bound, for a places tile whose slim tile is 29% of it. The largest
 *  of ten city-centre places tiles measured was 39.2 MB. */
const MAX_CUT_SOURCE_BYTES = 40 * 1024 * 1024;

/** The full tile with only `variant`'s fields. A tile that cannot be read,
 *  or is too large to cut safely, is a 502: an answer, so nothing is kept
 *  under the variant's key. */
function cut(full: TileBytes, variant: OvertureVariant): Produced {
  if (full.bytes.byteLength > MAX_CUT_SOURCE_BYTES) {
    console.warn(`overture: not cutting ${variant.name} from a ${full.bytes.byteLength}-byte tile`);
    return new Response("upstream tile too large to cut", { status: 502 });
  }
  let bytes: Uint8Array;
  try {
    bytes = keepProperties(full.bytes, new Set(Object.keys(variant.fields)));
  } catch (e) {
    if (!(e instanceof MalformedTile)) throw e;
    console.warn(`overture: cannot cut ${variant.name} from a malformed tile (${e.message})`);
    return new Response("malformed upstream tile", { status: 502 });
  }
  const headers = tileHeaders(full.headers);
  const timing = full.headers.get("server-timing");
  if (timing) headers.set("server-timing", timing);
  return { bytes, headers };
}
