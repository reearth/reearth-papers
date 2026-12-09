import assert from "node:assert/strict";
import { test } from "node:test";

import { GONE_RELIST_MS, GoneReleaseCheck } from "../src/overture_cache.ts";

function listing(answer) {
  const calls = [];
  const clock = { now: 0 };
  let settle;
  const check = new GoneReleaseCheck(
    (gone) => {
      calls.push(gone);
      return new Promise((resolve) => (settle = () => resolve(answer)));
    },
    () => clock.now,
  );
  return { check, calls, clock, settle: () => settle() };
}

test("requests that find one release gone while it is being listed share the listing", async () => {
  const { check, calls, settle } = listing("2026-11-18.0");
  const waiting = [check.replacement("2026-10-21.0"), check.replacement("2026-10-21.0")];
  settle();
  assert.deepEqual(await Promise.all(waiting), ["2026-11-18.0", "2026-11-18.0"]);
  assert.deepEqual(calls, ["2026-10-21.0"]);
});

test("a request that finds the release gone after it was replaced does not list again", async () => {
  const { check, calls, clock, settle } = listing("2026-11-18.0");
  const first = check.replacement("2026-10-21.0");
  settle();
  await first;
  clock.now += 24 * 60 * 60 * 1000;
  assert.equal(await check.replacement("2026-10-21.0"), "2026-11-18.0");
  assert.equal(calls.length, 1);
});

test(`no newer release is trusted for ${GONE_RELIST_MS / 1000} s, then listed for again`, async () => {
  const { check, calls, clock, settle } = listing(null);
  const first = check.replacement("2026-11-18.0");
  clock.now = 5_000;
  settle();
  assert.equal(await first, null);

  clock.now = 5_000 + GONE_RELIST_MS - 1;
  assert.equal(await check.replacement("2026-11-18.0"), null);
  assert.equal(calls.length, 1, "within the interval of the answer");

  clock.now = 5_000 + GONE_RELIST_MS;
  check.replacement("2026-11-18.0");
  assert.equal(calls.length, 2);
});

test("another gone release is listed for on its own", async () => {
  const { check, calls } = listing(null);
  check.replacement("2026-10-21.0");
  check.replacement("2026-09-17.0");
  assert.deepEqual(calls, ["2026-10-21.0", "2026-09-17.0"]);
});
