// Drops feature properties from a Mapbox Vector Tile without decoding it.
//
// A tile is rewritten at the protobuf level: each layer's key table keeps
// only the named keys, each feature's tags keep only the pairs whose key
// survived, and the value table keeps only the values a surviving tag
// still points at. Everything else (layer name, version, extent, feature
// ids, geometry types, geometry, fields this code does not know) is copied
// as the bytes it was, so it cannot change.
//
// The output is sized before it is written and written once, into one
// buffer: a city tile has tens of thousands of features, and a chunk or a
// small array per field cost more in garbage collection than the copying.
//
// Wire format: https://github.com/mapbox/vector-tile-spec/blob/master/2.1/vector_tile.proto

/** The bytes are not a well-formed vector tile. */
export class MalformedTile extends Error {}

const VARINT = 0;
const FIXED64 = 1;
const BYTES = 2;
const FIXED32 = 5;

const TILE_LAYER = 3;
const LAYER_FEATURE = 2;
const LAYER_KEY = 3;
const LAYER_VALUE = 4;
const FEATURE_TAGS = 2;

/** One field of a message, as offsets into the tile: the whole field
 *  (tag included) is `start..end`, a length-delimited payload `from..end`. */
interface Field {
  number: number;
  wireType: number;
  start: number;
  from: number;
  end: number;
}

/** Reads fields and varints of `buf` between `at` and `end`. */
class Reader {
  readonly buf: Uint8Array;
  at: number;
  readonly end: number;

  constructor(buf: Uint8Array, at: number, end: number) {
    this.buf = buf;
    this.at = at;
    this.end = end;
  }

  get done(): boolean {
    return this.at >= this.end;
  }

  varint(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.at >= this.end) throw new MalformedTile("truncated varint");
      const byte = this.buf[this.at++];
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 0x80;
    }
    throw new MalformedTile("varint longer than 10 bytes");
  }

  #skip(length: number): void {
    if (length > this.end - this.at) throw new MalformedTile("field runs past the end");
    this.at += length;
  }

  field(): Field {
    const start = this.at;
    const tag = this.varint();
    const number = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (number === 0) throw new MalformedTile("field number 0");
    let from = start;
    switch (wireType) {
      case VARINT:
        this.varint();
        break;
      case FIXED64:
        this.#skip(8);
        break;
      case BYTES: {
        const length = this.varint();
        from = this.at;
        this.#skip(length);
        break;
      }
      case FIXED32:
        this.#skip(4);
        break;
      default:
        throw new MalformedTile(`unsupported wire type ${wireType}`);
    }
    return { number, wireType, start, from, end: this.at };
  }
}

function fieldsOf(buf: Uint8Array, from: number, end: number): Field[] {
  const reader = new Reader(buf, from, end);
  const out: Field[] = [];
  while (!reader.done) out.push(reader.field());
  return out;
}

function varintLength(value: number): number {
  let n = 1;
  while (value >= 0x80) {
    value = Math.floor(value / 0x80);
    n++;
  }
  return n;
}

/** A length-delimited field's size on the wire, for a payload of `length`
 *  bytes. Every field number here is under 16, so its tag is one byte. */
const messageLength = (length: number) => 1 + varintLength(length) + length;

class Writer {
  readonly out: Uint8Array;
  at = 0;

  constructor(length: number) {
    this.out = new Uint8Array(length);
  }

  varint(value: number): void {
    while (value >= 0x80) {
      this.out[this.at++] = (value % 0x80) | 0x80;
      value = Math.floor(value / 0x80);
    }
    this.out[this.at++] = value;
  }

  header(number: number, length: number): void {
    this.varint(number * 8 + BYTES);
    this.varint(length);
  }

  copy(buf: Uint8Array, from: number, end: number): void {
    this.out.set(buf.subarray(from, end), this.at);
    this.at += end - from;
  }
}

/** One feature's rewrite: its kept tags as (new key, old value) pairs in
 *  `pairs[pairsFrom..pairsTo]`, and the sizes they come to. */
interface FeaturePlan {
  field: Field;
  pairsFrom: number;
  pairsTo: number;
  tagsLength: number;
  length: number;
}

interface LayerPlan {
  fields: Field[];
  keptKey: boolean[];
  /** Old value index → new one, or -1 for a value no kept tag names. */
  valueIndex: Int32Array;
  features: FeaturePlan[];
  pairs: number[];
  length: number;
}

function tagsOf(buf: Uint8Array, f: Field, into: number[]): void {
  if (f.wireType === VARINT) {
    const reader = new Reader(buf, f.start, f.end);
    reader.varint();
    into.push(reader.varint());
    return;
  }
  // Packed, as the spec has it; a proto2 reader accepts the one above too.
  if (f.wireType !== BYTES) throw new MalformedTile("tags of an unexpected wire type");
  const reader = new Reader(buf, f.from, f.end);
  while (!reader.done) into.push(reader.varint());
}

function planLayer(buf: Uint8Array, layer: Field, keep: ReadonlySet<string>): LayerPlan {
  const fields = fieldsOf(buf, layer.from, layer.end);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  const keptKey: boolean[] = [];
  const newKey: number[] = [];
  let keptKeys = 0;
  let valueCount = 0;
  for (const f of fields) {
    if (f.number === LAYER_KEY) {
      if (f.wireType !== BYTES) throw new MalformedTile("key of an unexpected wire type");
      let name: string;
      try {
        name = decoder.decode(buf.subarray(f.from, f.end));
      } catch {
        throw new MalformedTile("key is not UTF-8");
      }
      const kept = keep.has(name);
      newKey.push(kept ? keptKeys++ : -1);
      keptKey.push(kept);
    } else if (f.number === LAYER_VALUE) {
      if (f.wireType !== BYTES) throw new MalformedTile("value of an unexpected wire type");
      valueCount++;
    }
  }

  const used = new Uint8Array(valueCount);
  const pairs: number[] = [];
  const features: FeaturePlan[] = [];
  const tags: number[] = [];
  for (const f of fields) {
    if (f.number !== LAYER_FEATURE) continue;
    if (f.wireType !== BYTES) throw new MalformedTile("feature of an unexpected wire type");
    tags.length = 0;
    for (const t of fieldsOf(buf, f.from, f.end)) if (t.number === FEATURE_TAGS) tagsOf(buf, t, tags);
    if (tags.length % 2 !== 0) throw new MalformedTile("odd number of tags");
    const pairsFrom = pairs.length;
    for (let i = 0; i < tags.length; i += 2) {
      const key = tags[i];
      const value = tags[i + 1];
      if (key >= newKey.length) throw new MalformedTile(`tag names key ${key} of ${newKey.length}`);
      if (value >= valueCount) throw new MalformedTile(`tag names value ${value} of ${valueCount}`);
      if (newKey[key] < 0) continue;
      pairs.push(newKey[key], value);
      used[value] = 1;
    }
    features.push({ field: f, pairsFrom, pairsTo: pairs.length, tagsLength: 0, length: 0 });
  }

  // Values keep their order, so a value's new index is its rank among the kept.
  const valueIndex = new Int32Array(valueCount).fill(-1);
  let rank = 0;
  for (let v = 0; v < valueCount; v++) if (used[v]) valueIndex[v] = rank++;

  for (const p of features) {
    let tagsLength = 0;
    for (let i = p.pairsFrom; i < p.pairsTo; i += 2) {
      tagsLength += varintLength(pairs[i]) + varintLength(valueIndex[pairs[i + 1]]);
    }
    let length = tagsLength > 0 ? messageLength(tagsLength) : 0;
    for (const t of fieldsOf(buf, p.field.from, p.field.end)) {
      if (t.number !== FEATURE_TAGS) length += t.end - t.start;
    }
    p.tagsLength = tagsLength;
    p.length = length;
  }

  let length = 0;
  let keyAt = 0;
  let valueAt = 0;
  let featureAt = 0;
  for (const f of fields) {
    if (f.number === LAYER_FEATURE) length += messageLength(features[featureAt++].length);
    else if (f.number === LAYER_KEY) length += keptKey[keyAt++] ? f.end - f.start : 0;
    else if (f.number === LAYER_VALUE) length += valueIndex[valueAt++] >= 0 ? f.end - f.start : 0;
    else length += f.end - f.start;
  }
  return { fields, keptKey, valueIndex, features, pairs, length };
}

function writeFeature(w: Writer, buf: Uint8Array, p: FeaturePlan, plan: LayerPlan): void {
  w.header(LAYER_FEATURE, p.length);
  let wroteTags = false;
  for (const t of fieldsOf(buf, p.field.from, p.field.end)) {
    if (t.number !== FEATURE_TAGS) {
      w.copy(buf, t.start, t.end);
      continue;
    }
    if (wroteTags || p.tagsLength === 0) continue;
    wroteTags = true;
    w.header(FEATURE_TAGS, p.tagsLength);
    for (let i = p.pairsFrom; i < p.pairsTo; i += 2) {
      w.varint(plan.pairs[i]);
      w.varint(plan.valueIndex[plan.pairs[i + 1]]);
    }
  }
}

function writeLayer(w: Writer, buf: Uint8Array, plan: LayerPlan): void {
  w.header(TILE_LAYER, plan.length);
  let keyAt = 0;
  let valueAt = 0;
  let featureAt = 0;
  for (const f of plan.fields) {
    if (f.number === LAYER_FEATURE) writeFeature(w, buf, plan.features[featureAt++], plan);
    else if (f.number === LAYER_KEY) {
      if (plan.keptKey[keyAt++]) w.copy(buf, f.start, f.end);
    } else if (f.number === LAYER_VALUE) {
      if (plan.valueIndex[valueAt++] >= 0) w.copy(buf, f.start, f.end);
    } else w.copy(buf, f.start, f.end);
  }
}

/** `tile` with only the properties named in `keep`, in every layer. Throws
 *  `MalformedTile` if `tile` cannot be read as a vector tile. */
export function keepProperties(tile: Uint8Array, keep: ReadonlySet<string>): Uint8Array {
  const parts = fieldsOf(tile, 0, tile.length).map((f) => {
    if (f.number !== TILE_LAYER) return { field: f, layer: null };
    if (f.wireType !== BYTES) throw new MalformedTile("layer of an unexpected wire type");
    return { field: f, layer: planLayer(tile, f, keep) };
  });
  let length = 0;
  for (const p of parts) length += p.layer ? messageLength(p.layer.length) : p.field.end - p.field.start;

  const w = new Writer(length);
  for (const p of parts) {
    if (p.layer) writeLayer(w, tile, p.layer);
    else w.copy(tile, p.field.start, p.field.end);
  }
  return w.out;
}
