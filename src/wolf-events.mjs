// Read-only event inspection. Format references: Sinflower/WolfTL (MIT),
// WolfRPG/{CommonEvents,Map,Command,RouteCommand,FileCoder}.hpp.
// Parsing must finish successfully before any commands are used as evidence.
const MAX_BYTES = 256 * 1024 * 1024;

class Reader {
  constructor(bytes, encoding, position = 0, extended = false) {
    this.bytes = bytes;
    this.position = position;
    this.decoder = new TextDecoder(
      encoding === "utf8" ? "utf-8" : "shift_jis",
      { fatal: true },
    );
    this.extended = extended;
  }

  take(length) {
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > this.bytes.length - this.position
    )
      throw new Error(`Truncated event data at byte ${this.position}.`);
    const start = this.position;
    this.position += length;
    return this.bytes.subarray(start, this.position);
  }

  byte() {
    return this.take(1)[0];
  }
  int() {
    return this.take(4).readInt32LE();
  }

  count(minimumBytes = 1) {
    const count = this.int();
    if (count < 0 || count > (this.bytes.length - this.position) / minimumBytes)
      throw new Error(`Invalid event count at byte ${this.position - 4}.`);
    return count;
  }

  expect(value) {
    if (this.byte() !== value)
      throw new Error(
        `Unsupported event structure at byte ${this.position - 1}.`,
      );
  }

  string(decode = false) {
    const bytes = this.take(this.count());
    if (!bytes.length || bytes.at(-1) !== 0)
      throw new Error("Invalid event string.");
    if (decode) return this.decoder.decode(bytes.subarray(0, -1));
  }

  strings() {
    const count = this.count(5);
    for (let i = 0; i < count; i++) this.string();
  }

  route() {
    this.take(6);
    const count = this.count(4);
    for (let i = 0; i < count; i++) {
      this.byte();
      this.take(4 * this.byte());
      this.expect(1);
      this.expect(0);
    }
  }

  commands() {
    const count = this.count(8);
    const commands = [];
    for (let i = 0; i < count; i++) {
      const offset = this.position;
      const size = this.byte();
      if (!size) throw new Error("Missing event command code.");
      const code = this.int();
      const args = [];
      for (let j = 1; j < size; j++) args.push(this.int());
      const indent = this.byte();
      const strings = [];
      const stringCount = this.byte();
      for (let j = 0; j < stringCount; j++)
        strings.push(this.string(code === 122));
      const route = this.byte();
      if (route === 1) this.route();
      else if (route !== 0)
        throw new Error("Unsupported event command trailer.");
      if (this.extended) this.take(this.byte());
      commands.push({ code, args, strings, indent, line: i + 1, offset });
    }
    return commands;
  }

  finish() {
    if (this.position !== this.bytes.length)
      throw new Error("Unexpected trailing event data.");
  }
}

// WOLF stores an LZ4 block preceded by decompressed/compressed uint32 sizes.
function unpack(bytes, position) {
  const r = new Reader(bytes, "utf8", position);
  const size = r.int();
  const packed = r.take(r.count());
  r.finish();
  if (size < 0 || size > MAX_BYTES)
    throw new Error("Event data exceeds the inspection size limit.");
  const output = Buffer.alloc(size);
  let source = 0;
  let target = 0;
  const byte = () => {
    if (source >= packed.length) throw new Error("Truncated LZ4 event data.");
    return packed[source++];
  };
  const length = (initial) => {
    let total = initial;
    if (initial === 15) {
      let extra;
      do {
        extra = byte();
        total += extra;
      } while (extra === 255);
    }
    return total;
  };
  while (source < packed.length) {
    const token = byte();
    const literals = length(token >> 4);
    if (literals > packed.length - source || literals > size - target)
      throw new Error("Invalid LZ4 event literals.");
    packed.copy(output, target, source, source + literals);
    source += literals;
    target += literals;
    if (source === packed.length) break;
    const distance = byte() | (byte() << 8);
    const match = length(token & 15) + 4;
    if (!distance || distance > target || match > size - target)
      throw new Error("Invalid LZ4 event match.");
    for (let i = 0; i < match; i++)
      output[target + i] = output[target + i - distance];
    target += match;
  }
  if (target !== size) throw new Error("Incorrect LZ4 event size.");
  return Buffer.concat([bytes.subarray(0, position), output]);
}

function commonEvents(bytes) {
  if (
    !bytes.subarray(0, 6).equals(Buffer.from([0, 0x57, 0, 0, 0x4f, 0x4c])) ||
    ![0, 0x55].includes(bytes[6]) ||
    !bytes.subarray(7, 10).equals(Buffer.from([0x46, 0x43, 0]))
  )
    throw new Error("Encrypted or unsupported common-event header.");
  const version = bytes[10];
  const encoding = bytes[6] === 0x55 ? "utf8" : "cp932";
  const extended = [0x93, 0xcc].includes(version);
  if (![0x8f, 0x91, 0x93, 0xc9, 0xcc].includes(version))
    throw new Error(
      `Unsupported common-event version 0x${version?.toString(16)}.`,
    );
  const r = new Reader(
    extended ? unpack(bytes, 11) : bytes,
    encoding,
    11,
    extended,
  );
  const count = r.count(20);
  const streams = [];
  for (let i = 0; i < count; i++) {
    r.expect(0x8e);
    const event = r.int();
    r.take(11);
    r.string();
    streams.push({ event, commands: r.commands() });
    r.string();
    r.string();
    r.expect(0x8f);
    r.strings();
    r.take(r.count());
    const stringTables = r.count(4);
    for (let j = 0; j < stringTables; j++) r.strings();
    const numberTables = r.count(4);
    for (let j = 0; j < numberTables; j++) r.take(4 * r.count(4));
    r.take(4 * r.count(4));
    r.expect(0x90);
    r.int();
    for (let j = 0; j < 100; j++) r.string();
    r.expect(0x91);
    r.string();
    const end = r.byte();
    if (end === 0x92) {
      r.string();
      r.int();
      r.expect(0x92);
    } else if (end !== 0x91)
      throw new Error("Unsupported common-event trailer.");
  }
  if (r.byte() !== version)
    throw new Error("Incorrect common-event terminator.");
  r.finish();
  return { encoding, streams };
}

function mapEvents(bytes) {
  if (
    !bytes
      .subarray(0, 16)
      .equals(
        Buffer.from([...Array(10).fill(0), 0x57, 0x4f, 0x4c, 0x46, 0x4d, 0]),
      ) ||
    ![0, 0x55].includes(bytes[16])
  )
    throw new Error("Encrypted or unsupported map header.");
  const encoding = bytes[16] === 0x55 ? "utf8" : "cp932";
  if (bytes.length < 25) throw new Error("Truncated map header.");
  const version = bytes.readInt32LE(20);
  if (![0x64, 0x65, 0x66, 0x67].includes(version))
    throw new Error(`Unsupported map version 0x${version.toString(16)}.`);
  const r = new Reader(
    version >= 0x65 ? unpack(bytes, 25) : bytes,
    encoding,
    25,
    version >= 0x67,
  );
  r.string();
  r.int();
  const width = r.int();
  const height = r.int();
  const count = r.count();
  let layers = 3;
  if (version >= 0x67) {
    r.int();
    layers = r.int();
  }
  if (width < 0 || height < 0 || layers < 1)
    throw new Error("Invalid map dimensions.");
  if (r.position < r.bytes.length - 1) {
    const tileBytes = width * height * layers * 4;
    if (encoding === "utf8" && r.bytes.readInt32LE(r.position) === -1)
      r.take(4);
    else r.take(tileBytes);
  }
  const streams = [];
  for (let i = 0; i < count; i++) {
    r.expect(0x6f);
    if (r.int() !== 0x3039) throw new Error("Unsupported map event marker.");
    const event = r.int();
    r.string();
    r.take(8);
    const pages = r.count();
    if (r.int() !== 0) throw new Error("Unsupported map event separator.");
    for (let page = 1; page <= pages; page++) {
      r.expect(0x79);
      r.int();
      r.string();
      r.take(41);
      r.route();
      streams.push({ event, page, commands: r.commands() });
      const features = r.int();
      if (![3, 4].includes(features))
        throw new Error("Unsupported map page features.");
      r.take(features > 3 ? 4 : 3);
      r.expect(0x7a);
    }
    r.expect(0x70);
  }
  r.expect(0x66);
  r.finish();
  return { encoding, streams };
}

export function parseWolfEvents(bytes, type) {
  if (bytes.length > MAX_BYTES)
    throw new Error("Event data exceeds the inspection size limit.");
  if (type === "common") return commonEvents(bytes);
  if (type === "map") return mapEvents(bytes);
  throw new Error("Unknown event file type.");
}
