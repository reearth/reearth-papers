import assert from "node:assert/strict";
import { test } from "node:test";

import { keepProperties, MalformedTile } from "../src/mvt_properties.ts";
import { vectorTile } from "./fakes.mjs";

/** A decoder written apart from the code under test: every layer's name,
 *  version and extent, and every feature's id, type, geometry commands and
 *  properties, each property with the Value field it was written in. */
function decode(bytes) {
  let at = 0;
  const varint = () => {
    let v = 0n;
    let shift = 0n;
    for (;;) {
      const b = bytes[at++];
      v |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return v;
      shift += 7n;
    }
  };
  const fields = (end, onField) => {
    while (at < end) {
      const tag = Number(varint());
      const number = tag >> 3;
      const wire = tag & 7;
      if (wire === 0) onField(number, varint());
      else if (wire === 1) onField(number, bytes.slice(at, (at += 8)));
      else if (wire === 2) {
        const length = Number(varint());
        const start = at;
        onField(number, { start, end: start + length });
        at = start + length;
      } else throw new Error(`wire type ${wire}`);
    }
  };
  const text = ({ start, end }) => new TextDecoder().decode(bytes.subarray(start, end));
  const packed = ({ start, end }) => {
    const saved = at;
    at = start;
    const out = [];
    while (at < end) out.push(Number(varint()));
    at = saved;
    return out;
  };

  const layers = [];
  fields(bytes.length, (n, span) => {
    if (n !== 3) return;
    const layer = { name: null, version: 1n, extent: 4096n, keys: [], values: [], raw: [] };
    const saved = at;
    at = span.start;
    fields(span.end, (ln, lv) => {
      if (ln === 1) layer.name = text(lv);
      else if (ln === 15) layer.version = lv;
      else if (ln === 5) layer.extent = lv;
      else if (ln === 3) layer.keys.push(text(lv));
      else if (ln === 4) {
        const inner = at;
        at = lv.start;
        let value;
        fields(lv.end, (vn, vv) => {
          value = { field: vn, value: vn === 1 ? text(vv) : vv instanceof Uint8Array ? [...vv] : vv };
        });
        at = inner;
        layer.values.push(value);
      } else if (ln === 2) {
        const inner = at;
        at = lv.start;
        const feature = { id: undefined, type: 0n, geometry: [], tags: [] };
        fields(lv.end, (fn, fv) => {
          if (fn === 1) feature.id = fv;
          else if (fn === 3) feature.type = fv;
          else if (fn === 4) feature.geometry = packed(fv);
          else if (fn === 2) feature.tags.push(...(typeof fv === "bigint" ? [Number(fv)] : packed(fv)));
        });
        at = inner;
        layer.raw.push(feature);
      }
    });
    at = saved;
    layers.push(layer);
  });

  return layers.map((l) => ({
    name: l.name,
    version: l.version,
    extent: l.extent,
    features: l.raw.map((f) => {
      const properties = {};
      for (let i = 0; i < f.tags.length; i += 2) properties[l.keys[f.tags[i]]] = l.values[f.tags[i + 1]];
      return { id: f.id, type: f.type, geometry: f.geometry, properties };
    }),
  }));
}

const KEEP = new Set(["id", "names", "confidence", "open"]);

/** A layer shaped like an Overture places layer: kept and dropped keys
 *  interleaved, one value shared by a kept and a dropped key, a value only a
 *  dropped key names, and every Value type. */
const places = {
  name: "place",
  version: 2,
  extent: 4096,
  keys: ["sources", "id", "phones", "names", "confidence", "open", "emails"],
  values: [
    { string: '[{"property":"","dataset":"meta"}]' },
    { string: "08f2f5a3" },
    { string: '["+1 305 555 0100"]' },
    { string: '{"primary":"Café"}' },
    { double: 0.77 },
    { bool: true },
    { string: "shared" },
    { uint: 3 },
    { sint: -4 },
  ],
  features: [
    // An id past 2^53, which a decoder into a JS number would round.
    { id: 18446744073709551615n, type: 1, geometry: [9, 50, 34], tags: [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5] },
    { id: 7, type: 1, geometry: [9, 4000, 4094], tags: [6, 6, 1, 6, 4, 8], unpackedTags: true },
    { type: 1, geometry: [9, 2, 2], tags: [0, 0, 2, 2, 6, 7] },
    { id: 9, type: 2, geometry: [9, 0, 0, 10, 2, 2], tags: [] },
  ],
};

const second = {
  name: "other",
  version: 2,
  extent: 512,
  keys: ["names", "sources"],
  values: [{ string: "a" }, { string: "b" }],
  features: [{ id: 1, type: 3, geometry: [9, 0, 0, 26, 2, 0, 0, 2, 3, 0, 15], tags: [0, 0, 1, 1] }],
};

test("only the dropped properties leave; everything else decodes to the same values", () => {
  const source = vectorTile([places, second]);
  const slim = keepProperties(source, KEEP);
  const before = decode(source);
  const after = decode(slim);

  assert.equal(after.length, before.length);
  for (const [i, layer] of before.entries()) {
    const cut = after[i];
    assert.deepEqual([cut.name, cut.version, cut.extent], [layer.name, layer.version, layer.extent]);
    assert.equal(cut.features.length, layer.features.length);
    for (const [j, f] of layer.features.entries()) {
      const g = cut.features[j];
      assert.deepEqual([g.id, g.type, g.geometry], [f.id, f.type, f.geometry], `${layer.name}[${j}]`);
      const kept = Object.fromEntries(Object.entries(f.properties).filter(([k]) => KEEP.has(k)));
      assert.deepEqual(g.properties, kept, `${layer.name}[${j}] properties`);
    }
  }
  assert.equal(after[0].features[0].id, 18446744073709551615n);
  assert.deepEqual(after[0].features[1].properties, {
    id: { field: 1, value: "shared" },
    confidence: { field: 6, value: 7n },
  });
});

test("keys and values that only dropped properties named are gone from the tables", () => {
  const slim = keepProperties(vectorTile([places]), KEEP);
  const text = new TextDecoder().decode(slim);
  for (const gone of ["sources", "phones", "emails", "+1 305 555 0100", "dataset"]) {
    assert.ok(!text.includes(gone), `${gone} is not in the tile`);
  }
  assert.ok(text.includes("shared"), "a value a kept key also names stays");
});

test("a tile with nothing to drop comes back byte for byte", () => {
  const tile = vectorTile([{ ...second, keys: ["names"], values: [{ string: "a" }], features: [{ ...second.features[0], tags: [0, 0] }] }]);
  assert.deepEqual(keepProperties(tile, new Set(["names", "unused"])), tile);
});

test("an empty tile stays empty", () => {
  assert.deepEqual(keepProperties(new Uint8Array(0), KEEP), new Uint8Array(0));
});

const good = vectorTile([places]);
for (const [name, bytes] of [
  ["a truncated tile", good.subarray(0, good.length - 3)],
  ["a length past the end", Uint8Array.of(0x1a, 0x7f, 0x0a)],
  ["a group wire type", Uint8Array.of(0x1b)],
  ["an endless varint", new Uint8Array(12).fill(0xff)],
  ["a tag naming a key the layer lacks", vectorTile([{ ...second, features: [{ ...second.features[0], tags: [5, 0] }] }])],
  ["a tag naming a value the layer lacks", vectorTile([{ ...second, features: [{ ...second.features[0], tags: [0, 9] }] }])],
  ["an odd number of tags", vectorTile([{ ...second, features: [{ ...second.features[0], tags: [0, 0, 1] }] }])],
  ["a key that is not UTF-8", Uint8Array.of(0x1a, 0x04, 0x1a, 0x02, 0xc3, 0x28)],
  // Values A, a varint where a Value message belongs, then C, and a tag
  // (id, 1): a reader that skips the varint takes the tag to name C.
  [
    "a value that is not a message",
    (() => {
      const feature = [0x12, 0x02, 0x00, 0x01, 0x18, 0x01, 0x22, 0x03, 0x09, 0x02, 0x02];
      const layer = [
        0x0a, 0x05, ...new TextEncoder().encode("place"),
        0x12, feature.length, ...feature,
        0x1a, 0x02, ...new TextEncoder().encode("id"),
        0x22, 0x03, 0x0a, 0x01, 0x41,
        0x20, 0x05,
        0x22, 0x03, 0x0a, 0x01, 0x43,
        0x78, 0x02,
      ];
      return Uint8Array.of(0x1a, layer.length, ...layer);
    })(),
  ],
]) {
  test(`${name} is refused as malformed`, () => {
    assert.throws(() => keepProperties(bytes, KEEP), MalformedTile);
  });
}
