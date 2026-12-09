import assert from "node:assert/strict";
import { test } from "node:test";

import { GoneReleaseCheck } from "../src/overture_cache.ts";

function listing(answer) {
  const calls = [];
  let settle;
  const check = new GoneReleaseCheck((gone) => {
    calls.push(gone);
    return new Promise((resolve) => (settle = () => resolve(answer)));
  });
  return { check, calls, settle: () => settle() };
}

test("requests that find one release gone while it is being listed share the listing", async () => {
  const { check, calls, settle } = listing("2026-11-18.0");
  const waiting = [check.replacement("2026-10-21.0"), check.replacement("2026-10-21.0")];
  settle();
  assert.deepEqual(await Promise.all(waiting), ["2026-11-18.0", "2026-11-18.0"]);
  assert.deepEqual(calls, ["2026-10-21.0"]);
});

test("a request that finds the release gone after it was replaced does not list again", async () => {
  const { check, calls, settle } = listing("2026-11-18.0");
  const first = check.replacement("2026-10-21.0");
  settle();
  await first;
  assert.equal(await check.replacement("2026-10-21.0"), "2026-11-18.0");
  assert.equal(calls.length, 1);
});

test("another gone release is listed for on its own", async () => {
  const { check, calls } = listing(null);
  check.replacement("2026-10-21.0");
  check.replacement("2026-09-17.0");
  assert.deepEqual(calls, ["2026-10-21.0", "2026-09-17.0"]);
});
