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
// buffer. Besides the input and that buffer, a layer's rewrite holds one
// integer per key and one per value: its features are read again on each
// pass rather than kept, since the largest city tiles have hundreds of
// thousands of them and the Worker running this has 128 MB in all.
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

/** Walks the fields of one message of `buf`. After `next()` the field is
 *  `start..to` with its tag, a length-delimited payload is `from..to`, and
 *  a varint's value is `value`. Reset per message, so reading a field
 *  makes no object. */
class Fields {
  readonly buf: Uint8Array;
  at = 0;
  end = 0;
  number = 0;
  wireType = 0;
  start = 0;
  from = 0;
  to = 0;
  value = 0;

  constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  reset(at: number, end: number): this {
    this.at = at;
    this.end = end;
    return this;
  }

  get done(): boolean {
    return this.at >= this.end;
  }

  get length(): number {
    return this.to - this.start;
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

  /** Reads the next field; false at the end of the message. */
  next(): boolean {
    if (this.done) return false;
    this.start = this.at;
    const tag = this.varint();
    this.number = Math.floor(tag / 8);
    this.wireType = tag % 8;
    if (this.number === 0) throw new MalformedTile("field number 0");
    this.from = this.start;
    switch (this.wireType) {
      case VARINT:
        this.value = this.varint();
        break;
      case FIXED64:
        this.#skip(8);
        break;
      case BYTES: {
        const length = this.varint();
        this.from = this.at;
        this.#skip(length);
        break;
      }
      case FIXED32:
        this.#skip(4);
        break;
      default:
        throw new MalformedTile(`unsupported wire type ${this.wireType}`);
    }
    this.to = this.at;
    return true;
  }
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

/** One layer's rewrite: the layer's span in the tile and two tables. */
class LayerCut {
  readonly #buf: Uint8Array;
  readonly #from: number;
  readonly #end: number;
  readonly #feature: Fields;
  readonly #packed: Fields;
  /** Old key index → new one, or -1 for a dropped key. */
  readonly #newKey: Int32Array;
  /** Old value index → new one, or -1 for a value no kept tag names. */
  readonly #newValue: Int32Array;
  /** The layer's payload length once cut. */
  readonly length: number;

  constructor(buf: Uint8Array, from: number, end: number, keep: ReadonlySet<string>) {
    this.#buf = buf;
    this.#from = from;
    this.#end = end;
    this.#feature = new Fields(buf);
    this.#packed = new Fields(buf);
    const layer = new Fields(buf);

    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const newKey: number[] = [];
    let keptKeys = 0;
    let valueCount = 0;
    for (layer.reset(from, end); layer.next(); ) {
      if (layer.number === LAYER_KEY) {
        if (layer.wireType !== BYTES) throw new MalformedTile("key of an unexpected wire type");
        let name: string;
        try {
          name = decoder.decode(buf.subarray(layer.from, layer.to));
        } catch {
          throw new MalformedTile("key is not UTF-8");
        }
        newKey.push(keep.has(name) ? keptKeys++ : -1);
      } else if (layer.number === LAYER_VALUE) {
        if (layer.wireType !== BYTES) throw new MalformedTile("value of an unexpected wire type");
        valueCount++;
      } else if (layer.number === LAYER_FEATURE && layer.wireType !== BYTES) {
        throw new MalformedTile("feature of an unexpected wire type");
      }
    }
    this.#newKey = Int32Array.from(newKey);

    // A value a kept tag names is marked 0, then the marked are numbered
    // in order: values keep their order, so a new index is a rank.
    this.#newValue = new Int32Array(valueCount).fill(-1);
    const keyCount = newKey.length;
    const mark = (key: number, value: number) => {
      if (key >= keyCount) throw new MalformedTile(`tag names key ${key} of ${keyCount}`);
      if (value >= valueCount) throw new MalformedTile(`tag names value ${value} of ${valueCount}`);
      if (this.#newKey[key] >= 0) this.#newValue[value] = 0;
    };
    for (layer.reset(from, end); layer.next(); ) {
      if (layer.number === LAYER_FEATURE) this.#eachTag(layer.from, layer.to, mark);
    }
    let rank = 0;
    for (let v = 0; v < valueCount; v++) if (this.#newValue[v] === 0) this.#newValue[v] = rank++;

    let length = 0;
    let keyAt = 0;
    let valueAt = 0;
    for (layer.reset(from, end); layer.next(); ) {
      if (layer.number === LAYER_FEATURE) {
        const tagsLength = this.#tagsLength(layer.from, layer.to);
        length += messageLength(this.#featureLength(layer.from, layer.to, tagsLength));
      }
      else if (layer.number === LAYER_KEY) length += this.#newKey[keyAt++] >= 0 ? layer.length : 0;
      else if (layer.number === LAYER_VALUE) length += this.#newValue[valueAt++] >= 0 ? layer.length : 0;
      else length += layer.length;
    }
    this.length = length;
  }

  /** Calls `visit` with each (key, value) pair of the feature at
   *  `from..to`, across however many tags fields it has. */
  #eachTag(from: number, to: number, visit: (key: number, value: number) => void): void {
    const feature = this.#feature.reset(from, to);
    let key = -1;
    const take = (n: number) => {
      if (key < 0) key = n;
      else {
        visit(key, n);
        key = -1;
      }
    };
    while (feature.next()) {
      if (feature.number !== FEATURE_TAGS) continue;
      if (feature.wireType === VARINT) take(feature.value);
      // Packed, as the spec has it; a proto2 reader accepts the one above too.
      else if (feature.wireType === BYTES) {
        for (const packed = this.#packed.reset(feature.from, feature.to); !packed.done; ) take(packed.varint());
      } else throw new MalformedTile("tags of an unexpected wire type");
    }
    if (key >= 0) throw new MalformedTile("odd number of tags");
  }

  #tagsLength(from: number, to: number): number {
    let length = 0;
    this.#eachTag(from, to, (key, value) => {
      const k = this.#newKey[key];
      if (k >= 0) length += varintLength(k) + varintLength(this.#newValue[value]);
    });
    return length;
  }

  #featureLength(from: number, to: number, tagsLength: number): number {
    let length = tagsLength > 0 ? messageLength(tagsLength) : 0;
    for (const feature = this.#feature.reset(from, to); feature.next(); ) {
      if (feature.number !== FEATURE_TAGS) length += feature.length;
    }
    return length;
  }

  write(w: Writer): void {
    w.header(TILE_LAYER, this.length);
    const layer = new Fields(this.#buf);
    let keyAt = 0;
    let valueAt = 0;
    for (layer.reset(this.#from, this.#end); layer.next(); ) {
      if (layer.number === LAYER_FEATURE) this.#writeFeature(w, layer.from, layer.to);
      else if (layer.number === LAYER_KEY) {
        if (this.#newKey[keyAt++] >= 0) w.copy(this.#buf, layer.start, layer.to);
      } else if (layer.number === LAYER_VALUE) {
        if (this.#newValue[valueAt++] >= 0) w.copy(this.#buf, layer.start, layer.to);
      } else w.copy(this.#buf, layer.start, layer.to);
    }
  }

  /** The kept tags go where the feature's first tags field was. */
  #writeFeature(w: Writer, from: number, to: number): void {
    const tagsLength = this.#tagsLength(from, to);
    w.header(LAYER_FEATURE, this.#featureLength(from, to, tagsLength));
    let wroteTags = false;
    // Its own walker: #eachTag below resets the shared one.
    for (const feature = new Fields(this.#buf).reset(from, to); feature.next(); ) {
      if (feature.number !== FEATURE_TAGS) w.copy(this.#buf, feature.start, feature.to);
      else if (!wroteTags && tagsLength > 0) {
        wroteTags = true;
        w.header(FEATURE_TAGS, tagsLength);
        this.#eachTag(from, to, (key, value) => {
          const k = this.#newKey[key];
          if (k < 0) return;
          w.varint(k);
          w.varint(this.#newValue[value]);
        });
      }
    }
  }
}

/** `tile` with only the properties named in `keep`, in every layer. Throws
 *  `MalformedTile` if `tile` cannot be read as a vector tile. */
export function keepProperties(tile: Uint8Array, keep: ReadonlySet<string>): Uint8Array {
  const top = new Fields(tile);
  const layers: LayerCut[] = [];
  let length = 0;
  for (top.reset(0, tile.length); top.next(); ) {
    if (top.number !== TILE_LAYER) {
      length += top.length;
      continue;
    }
    if (top.wireType !== BYTES) throw new MalformedTile("layer of an unexpected wire type");
    const layer = new LayerCut(tile, top.from, top.to, keep);
    layers.push(layer);
    length += messageLength(layer.length);
  }

  const w = new Writer(length);
  let layerAt = 0;
  for (top.reset(0, tile.length); top.next(); ) {
    if (top.number === TILE_LAYER) layers[layerAt++].write(w);
    else w.copy(tile, top.start, top.to);
  }
  return w.out;
}
