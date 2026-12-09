#!/usr/bin/env node
// Checks the edge cache in front of the /overture_* routes against a
// running worker: local `wrangler dev` or the deployed one. Exits non-zero
// on any failure.
//
//   - A tile asked for twice is a miss, then a hit with the same bytes,
//     and the second ask carries a query string, a cookie and forwarding
//     headers, none of which may reach the cache key.
//   - A slim places tile asked for twice is a miss, then a hit, though the
//     second ask names fields in its query, and it is smaller than the
//     full tile.
//   - A zoom the archive doesn't carry (404), a tile it doesn't have (204)
//     and a tile that cannot exist (500) are never answered from the cache.
//
// The tile is random so the first ask is a miss on any colo that has not
// seen it. On the deployed worker the two asks must land on the same colo,
// which they do from one machine.
//
// Usage: node scripts/overture-cache-check.mjs [--base=http://127.0.0.1:8787]

import { createHash } from "node:crypto";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ""), true];
  }),
);
const BASE = args.base ?? "http://127.0.0.1:8787";

const failures = [];
const ok = (label) => console.log(`ok      ${label}`);
const fail = (label, why) => {
  console.error(`FAIL    ${label} — ${why}`);
  failures.push(label);
};

async function get(path, headers = {}) {
  const started = performance.now();
  const res = await fetch(`${BASE}${path}`, { headers, signal: AbortSignal.timeout(60_000) });
  const body = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    cache: res.headers.get("x-cache"),
    timing: res.headers.get("server-timing"),
    sha: createHash("sha256").update(body).digest("hex").slice(0, 16),
    bytes: body.length,
    ms: Math.round(performance.now() - started),
  };
}

const show = (r) => `${r.status} ${r.cache ?? "-"} ${r.bytes} B ${r.ms} ms [${r.timing ?? ""}]`;

// Central Tokyo at z14: dense enough that every tile has buildings.
const x = 14549 + Math.floor(Math.random() * 8);
const y = 6448 + Math.floor(Math.random() * 8);
const tile = `/overture_buildings/14/${x}/${y}.mvt`;

const first = await get(tile);
console.log(`        ${tile} first:  ${show(first)}`);
// The entry is written after the answer goes out.
await new Promise((r) => setTimeout(r, 1000));
const second = await get(`${tile}?cache-buster=${Date.now()}&__v=9&z=0`, {
  cookie: "session=not-a-cache-key",
  "x-forwarded-host": "attacker.example",
  "x-forwarded-proto": "http",
  "accept-encoding": "identity",
  "user-agent": "overture-cache-check",
});
console.log(`        ${tile} second: ${show(second)}`);

if (first.status !== 200 || first.bytes === 0) fail("first ask", `expected a 200 tile, got ${show(first)}`);
else if (first.cache !== "miss") fail("first ask", `expected a miss on a random tile, got ${first.cache}`);
else ok("first ask is a miss");

if (second.cache !== "edge-hit") fail("second ask", `query and headers changed the entry: ${show(second)}`);
else if (second.sha !== first.sha) fail("second ask", `bytes differ (${first.sha} vs ${second.sha})`);
else ok("second ask, with query, cookie and forwarding headers, is a hit with the same bytes");

// Central Miami at z14, where every tile has places.
const px = 4542 + Math.floor(Math.random() * 4);
const py = 6975 + Math.floor(Math.random() * 3);
const slimTile = `/overture_places_slim/14/${px}/${py}.mvt`;
const slimFirst = await get(slimTile);
console.log(`        ${slimTile} first:  ${show(slimFirst)}`);
await new Promise((r) => setTimeout(r, 1000));
const slimSecond = await get(`${slimTile}?fields=sources,phones&cache-buster=${Date.now()}`, {
  cookie: "session=not-a-cache-key",
  "x-forwarded-host": "attacker.example",
});
console.log(`        ${slimTile} second: ${show(slimSecond)}`);
const fullPlaces = await get(`/overture_places/14/${px}/${py}.mvt`);
console.log(`        full places tile:   ${show(fullPlaces)}`);

if (slimFirst.status !== 200 || slimFirst.bytes === 0 || slimFirst.cache !== "miss") {
  fail("slim first ask", `expected a 200 miss, got ${show(slimFirst)}`);
} else if (slimSecond.cache !== "edge-hit" || slimSecond.sha !== slimFirst.sha) {
  fail("slim second ask", `query and headers changed the entry: ${show(slimSecond)}`);
} else if (fullPlaces.status !== 200 || fullPlaces.bytes <= slimFirst.bytes) {
  fail("slim is smaller", `full ${show(fullPlaces)} against slim ${slimFirst.bytes} B`);
} else {
  ok(`slim places: a miss, then a hit with query and headers; ${slimFirst.bytes} of ${fullPlaces.bytes} B`);
}

for (const [label, path, status] of [
  ["zoom the archive lacks", "/overture_divisions/13/7276/3225.mvt", 404],
  ["tile the archive lacks (mid-Pacific)", "/overture_buildings/14/1820/7957.mvt", 204],
  ["tile that cannot exist", "/overture_buildings/1/5/5.mvt", 500],
]) {
  const a = await get(path);
  await new Promise((r) => setTimeout(r, 1000));
  const b = await get(path);
  if (a.status !== status || b.status !== status) {
    fail(label, `expected ${status} twice, got ${a.status} then ${b.status}`);
  } else if (b.cache === "edge-hit") {
    fail(label, `a ${status} was answered from the cache`);
  } else {
    ok(`${label}: ${status} twice, never from the cache`);
  }
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
