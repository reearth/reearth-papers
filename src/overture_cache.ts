// The range source the Overture routes read archives through (see
// src/overture.ts).

import type { RangeResponse, Source } from "pmtiles";

/** Wraps the archive's `FetchSource` and times the tile reads.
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
