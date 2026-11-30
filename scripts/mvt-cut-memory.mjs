#!/usr/bin/env node
// Measures how much JS heap `keepProperties` (src/mvt_properties.ts) needs
// to cut the slim fields from a large places-shaped tile.
//
// It writes two synthetic tiles, the same every run: 50,000 features with
// 15 properties and a ~500-byte `sources` (about 45 MB, the size of the
// largest city tiles), and 200,000 small features (about 65 MB). For each
// it finds, by bisection, the smallest `--max-old-space-size` at which a
// child node reads the tile and cuts it, and the smallest at which the
// child only reads it. The difference is the cut's own heap; the tile and
// the output are ArrayBuffers, outside the old space.
//
// Usage: node scripts/mvt-cut-memory.mjs [--module=src/mvt_properties.ts] [--sizes]
//
// `--sizes` prints the two tiles' sizes and stops.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SLIM = [
  "id", "version", "@name", "names", "basic_category", "taxonomy",
  "confidence", "operating_status", "addresses", "websites", "brand",
];
const KEYS = [
  "id", "sources", "version", "@name", "names", "phones", "basic_category", "taxonomy",
  "emails", "confidence", "socials", "operating_status", "addresses", "websites", "brand",
];

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ""), true];
  }),
);
const here = fileURLToPath(new URL(".", import.meta.url));
const modulePath = resolve(args.module ?? join(here, "../src/mvt_properties.ts"));

if (args.child) {
  const tile = new Uint8Array(readFileSync(args.tile));
  if (!args["read-only"]) {
    const { keepProperties } = await import(pathToFileURL(modulePath).href);
    const out = keepProperties(tile, new Set(SLIM));
    if (!(out.length > 0 && out.length < tile.length)) throw new Error(`cut came to ${out.length} bytes`);
    process.stdout.write(String(out.length));
  }
  process.exit(0);
}

/** A deterministic stream of numbers in [0, 1). */
function random(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

class Bytes {
  buf = new Uint8Array(64);
  at = 0;
  #room(n) {
    if (this.at + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.at + n));
    next.set(this.buf.subarray(0, this.at));
    this.buf = next;
  }
  varint(v) {
    this.#room(10);
    while (v >= 0x80) {
      this.buf[this.at++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.buf[this.at++] = v;
  }
  bytes(b) {
    this.#room(b.length);
    this.buf.set(b, this.at);
    this.at += b.length;
  }
  field(number, payload) {
    this.varint(number * 8 + 2);
    this.varint(payload.length);
    this.bytes(payload);
  }
  get out() {
    return this.buf.subarray(0, this.at);
  }
}

const utf8 = (s) => new TextEncoder().encode(s);
const text = (rand, n) => {
  let s = "";
  while (s.length < n) s += rand().toString(36).slice(2);
  return s.slice(0, n);
};

/** A one-layer tile of `features` points with the 15 places properties.
 *  Each string property is `length[name]` random characters, unique per
 *  feature as ids, names and sources are; a version, a confidence, a
 *  category and a status are drawn from a few values, so shared. */
function placesTile({ features, length, seed }) {
  const rand = random(seed);
  const values = new Bytes();
  const valueIndex = new Map();
  let valueCount = 0;
  const value = (kind, v) => {
    const id = `${kind}:${v}`;
    let i = valueIndex.get(id);
    if (i !== undefined) return i;
    const m = new Bytes();
    if (kind === "s") m.field(1, utf8(v));
    else if (kind === "d") {
      m.varint(3 * 8 + 1);
      const b = new Uint8Array(8);
      new DataView(b.buffer).setFloat64(0, v, true);
      m.bytes(b);
    } else {
      m.varint(5 * 8);
      m.varint(v);
    }
    values.field(4, m.out);
    valueIndex.set(id, (i = valueCount++));
    return i;
  };

  const body = new Bytes();
  body.field(1, utf8("place"));
  for (let f = 0; f < features; f++) {
    const props = {
      version: value("u", Math.floor(rand() * 4)),
      basic_category: value("s", `cat${Math.floor(rand() * 60)}`),
      confidence: value("d", Math.floor(rand() * 100) / 100),
      operating_status: value("s", ["open", "closed", "temporarily_closed"][Math.floor(rand() * 3)]),
    };
    for (const [name, n] of Object.entries(length)) props[name] = value("s", text(rand, n));
    const tags = new Bytes();
    for (const [k, name] of KEYS.entries()) {
      tags.varint(k);
      tags.varint(props[name]);
    }
    const geometry = new Bytes();
    for (const v of [9, Math.floor(rand() * 8192), Math.floor(rand() * 8192)]) geometry.varint(v);
    const feature = new Bytes();
    feature.varint(1 * 8);
    feature.varint(f + 1);
    feature.field(2, tags.out);
    feature.varint(3 * 8);
    feature.varint(1);
    feature.field(4, geometry.out);
    body.field(2, feature.out);
  }
  for (const k of KEYS) body.field(3, utf8(k));
  body.bytes(values.out);
  body.varint(5 * 8);
  body.varint(4096);
  body.varint(15 * 8);
  body.varint(2);
  const tile = new Bytes();
  tile.field(3, body.out);
  return tile.out;
}

const SHAPES = [
  {
    name: "45 MB, 50,000 features",
    features: 50_000,
    seed: 1,
    length: {
      id: 32, sources: 480, "@name": 20, names: 30, phones: 15, taxonomy: 40,
      emails: 22, socials: 35, addresses: 60, websites: 25, brand: 20,
    },
  },
  {
    name: "65 MB, 200,000 small features",
    features: 200_000,
    seed: 2,
    length: {
      id: 16, sources: 100, "@name": 8, names: 10, phones: 8, taxonomy: 12,
      emails: 10, socials: 10, addresses: 20, websites: 10, brand: 6,
    },
  },
];

function runs(tilePath, heapMb, readOnly) {
  const r = spawnSync(
    process.execPath,
    [
      `--max-old-space-size=${heapMb}`,
      fileURLToPath(import.meta.url),
      "--child",
      `--tile=${tilePath}`,
      `--module=${modulePath}`,
      ...(readOnly ? ["--read-only"] : []),
    ],
    { encoding: "utf8" },
  );
  return r.status === 0;
}

/** The smallest heap in MB, between 1 and 512, that `ok` accepts. */
function smallest(ok) {
  let lo = 1;
  let hi = 512;
  if (!ok(hi)) return null;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (ok(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

const dir = mkdtempSync(join(tmpdir(), "mvt-cut-memory-"));
try {
  console.log(`module: ${modulePath}`);
  console.log("tile | tile MB | slim MB | read-only heap MB | cut heap MB | cut's own MB");
  for (const shape of SHAPES) {
    const tile = placesTile(shape);
    const path = join(dir, `${shape.seed}.mvt`);
    writeFileSync(path, tile);
    const { keepProperties } = await import(pathToFileURL(modulePath).href);
    const slim = keepProperties(tile, new Set(SLIM)).length;
    if (args.sizes) {
      console.log(`${shape.name} | ${tile.length} | ${slim}`);
      continue;
    }
    const base = smallest((mb) => runs(path, mb, true));
    const cut = smallest((mb) => runs(path, mb, false));
    const mb = (n) => (n / 1e6).toFixed(1);
    console.log(
      `${shape.name} | ${mb(tile.length)} | ${mb(slim)} | ${base} | ${cut ?? "> 512"} | ${cut === null ? "?" : cut - base}`,
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
