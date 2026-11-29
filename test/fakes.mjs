// Stand-ins for the Workers runtime pieces the cache code is handed.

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
  };
}

/** An ExecutionContext whose waitUntil work can be awaited. */
export function fakeCtx() {
  const pending = [];
  return {
    waitUntil: (p) => pending.push(p),
    settle: () => Promise.all(pending.splice(0)),
  };
}
