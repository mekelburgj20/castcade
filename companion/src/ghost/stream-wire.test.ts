import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { indexCastrec } from './castrec.js';
import {
  buildHello,
  ByteReader,
  ByteWriter,
  FLAG_DEFLATED,
  frameMessage,
  hashFromHex,
  hashToHex,
  HELLO_PHYSICS_STAMPS,
  inflatePayload,
  MAX_MESSAGE_BYTES,
  MessageSplitter,
  MSG_BYE,
  MSG_FRAME,
  MSG_HELLO,
  MSG_KEYFRAME,
  parseHello,
  parseMessage,
  peekStampSeq,
  readVaru,
  ROLE_PLAY,
  ROLE_WATCH,
  STREAM_PROTOCOL,
  StreamWireError,
  varuBytes,
  type WireMessage,
} from './stream-wire.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const fixture = (): Buffer => readFileSync(repo('fixtures/ghost/nudge-test.castrec'));

/** A FRAME or KEYFRAME payload as the fork begins one: stamp, seq, then whatever. */
function statePayload(stamp: number, seq: number, rest: Uint8Array): Buffer {
  return new ByteWriter().u64(stamp).u32(seq).raw(rest).bytes();
}

/** A message framed with its payload deflated, as the fork's `FrameMessage` writes one of 512 bytes or more. */
function frameDeflated(type: number, raw: Uint8Array, saysRawLength = raw.length): Buffer {
  const deflated = deflateRawSync(raw, { level: 1 });
  const out = Buffer.alloc(10 + deflated.length);
  out.writeUInt32LE(6 + deflated.length, 0);
  out[4] = type;
  out[5] = FLAG_DEFLATED;
  out.writeUInt32LE(saysRawLength, 6);
  deflated.copy(out, 10);
  return out;
}

describe('varu, blob, str', () => {
  it('varu: the edges of every byte count, as unsigned LEB128', () => {
    const cases: Array<[number, number[]]> = [
      [0, [0x00]],
      [1, [0x01]],
      [127, [0x7f]],
      [128, [0x80, 0x01]],
      [300, [0xac, 0x02]],
      [16383, [0xff, 0x7f]],
      [16384, [0x80, 0x80, 0x01]],
      [2097151, [0xff, 0xff, 0x7f]],
      [2097152, [0x80, 0x80, 0x80, 0x01]],
      [268435455, [0xff, 0xff, 0xff, 0x7f]],
      [268435456, [0x80, 0x80, 0x80, 0x80, 0x01]],
      [0x7fffffff, [0xff, 0xff, 0xff, 0xff, 0x07]],
      [0x80000000, [0x80, 0x80, 0x80, 0x80, 0x08]],
      [0xffffffff, [0xff, 0xff, 0xff, 0xff, 0x0f]],
    ];
    for (const [value, bytes] of cases) {
      expect([...varuBytes(value)], String(value)).toEqual(bytes);
      expect(readVaru(Buffer.from(bytes)), String(value)).toEqual({ value, next: bytes.length });
      expect(new ByteReader(new ByteWriter().varu(value).bytes()).varu()).toBe(value);
    }
  });

  it('varu: only a u32 is written; a read stops at 5 bytes, at the end of the bytes, and where it is told to start', () => {
    for (const bad of [-1, 0x100000000, 1.5, Number.NaN]) expect(() => varuBytes(bad)).toThrow(RangeError);
    expect(readVaru(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01]))).toBeNull(); // a sixth byte
    expect(readVaru(Buffer.from([0x80, 0x80]))).toBeNull(); // cut off
    expect(readVaru(Buffer.alloc(0))).toBeNull();
    expect(readVaru(Buffer.from([0xaa, 0xbb, 0xac, 0x02, 0x07]), 2)).toEqual({ value: 300, next: 4 });
    // The fork's reader keeps 32 bits and drops what the fifth byte holds above them.
    expect(readVaru(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x7f]))).toEqual({ value: 0xffffffff, next: 5 });
  });

  it('blob and str round trip; fixed-width values are little endian', () => {
    const blob = Buffer.from([0, 1, 2, 253, 254, 255]);
    const long = Buffer.alloc(200, 7);
    const bytes = new ByteWriter().u8(0xab).u16(0x1234).u32(0xdeadbeef).u64(0x0102030405060708n).blob(blob).str('Jäws 🎱').blob(long).str('').bytes();
    expect([...bytes.subarray(0, 15)]).toEqual([0xab, 0x34, 0x12, 0xef, 0xbe, 0xad, 0xde, 0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01]);
    expect(bytes[15]).toBe(6); // the blob's varu count
    const r = new ByteReader(bytes);
    expect(r.u8()).toBe(0xab);
    expect(r.u16()).toBe(0x1234);
    expect(r.u32()).toBe(0xdeadbeef);
    expect(r.u64()).toBe(0x0102030405060708n);
    expect(r.blob()).toEqual(blob);
    expect(r.str()).toBe('Jäws 🎱');
    expect(r.blob()).toEqual(long); // a two-byte count
    expect(r.str()).toBe('');
    expect(r.ok).toBe(true);
    expect(r.remaining).toBe(0);
  });

  it('a reader never runs past the end: the first read that would fails it, and every read after returns zero', () => {
    const r = new ByteReader(Buffer.from([5, 1, 2])); // a blob that says 5 bytes and has 2
    expect(r.blob()).toBeNull();
    expect(r.ok).toBe(false);
    expect(r.u8()).toBe(0);
    expect(r.u32()).toBe(0);
    expect(r.u64()).toBe(0n);
    expect(r.varu()).toBe(0);
    expect(r.str()).toBe('');
    const short = new ByteReader(Buffer.from([1, 2, 3]));
    expect(short.u32()).toBe(0);
    expect(short.ok).toBe(false);
  });
});

describe('framing', () => {
  it('frameMessage: length of everything after the length field, type, flags 0, the payload as it is', () => {
    expect([...frameMessage(MSG_BYE)]).toEqual([2, 0, 0, 0, 4, 0]);
    expect([...frameMessage(MSG_HELLO, Buffer.from('abc'))]).toEqual([5, 0, 0, 0, 1, 0, 0x61, 0x62, 0x63]);
    // Never deflated, whatever the size (the fork deflates from 512 bytes; a reader takes either).
    const big = Buffer.alloc(4096, 0);
    const framed = frameMessage(MSG_FRAME, big);
    expect(framed.length).toBe(6 + 4096);
    expect(framed[5]).toBe(0);
    expect(() => frameMessage(256)).toThrow(StreamWireError);
    expect(parseMessage(framed)).toMatchObject({ type: MSG_FRAME, flags: 0 });
    expect(parseMessage(framed.subarray(0, 100))).toBeNull();
    expect(parseMessage(Buffer.concat([framed, Buffer.from([0])]))).toBeNull();
  });

  it('the splitter, fed one byte at a time, gives the same whole messages', () => {
    const hello = frameMessage(MSG_HELLO, buildHello({ role: ROLE_WATCH, partCount: 111, hash: 'eea0345faf4f08de', tableFile: 'T.vpx', build: 'castcade-companion', features: 0 }));
    const raw = statePayload(1_145_619_660_487, 41, Buffer.alloc(3000, 0x5a));
    const keyframe = frameDeflated(MSG_KEYFRAME, raw);
    const frame = frameMessage(MSG_FRAME, statePayload(1_145_619_666_000, 42, Buffer.from([1, 2, 3])));
    const bye = frameMessage(MSG_BYE);
    const wire = Buffer.concat([hello, keyframe, frame, bye]);

    const splitter = new MessageSplitter();
    const got: WireMessage[] = [];
    for (const byte of wire) {
      const out = splitter.push(Buffer.from([byte]));
      expect(out.length).toBeLessThanOrEqual(1);
      got.push(...out);
    }
    expect(splitter.error).toBeNull();
    expect(splitter.buffered).toBe(0);
    expect(got.map((m) => m.type)).toEqual([MSG_HELLO, MSG_KEYFRAME, MSG_FRAME, MSG_BYE]);
    expect(got.map((m) => m.flags)).toEqual([0, FLAG_DEFLATED, 0, 0]);
    expect(got.map((m) => m.bytes)).toEqual([hello, keyframe, frame, bye]);
    for (const m of got) expect(m.payload).toEqual(m.bytes.subarray(6));
    expect(got[3]!.payload.length).toBe(0);
    // The deflated payload is passed on as it arrived, and inflates to what was sent.
    expect(got[1]!.payload).toEqual(keyframe.subarray(6));
    expect(inflatePayload(got[1]!)).toEqual(raw);
  });

  it('the splitter takes any chunking: many messages in one push, a message across pushes, a tail that waits', () => {
    const messages = Array.from({ length: 50 }, (_, i) => frameMessage(MSG_FRAME, statePayload(1000 + i, i, Buffer.alloc(i * 37, i))));
    const wire = Buffer.concat(messages);
    for (const size of [wire.length, 7, 64, 1000, 65536]) {
      const splitter = new MessageSplitter();
      const got: WireMessage[] = [];
      for (let at = 0; at < wire.length; at += size) got.push(...splitter.push(wire.subarray(at, at + size)));
      expect(got.map((m) => m.bytes), `chunks of ${size}`).toEqual(messages);
    }
    const splitter = new MessageSplitter();
    expect(splitter.push(wire.subarray(0, messages[0]!.length + 5))).toHaveLength(1);
    expect(splitter.buffered).toBe(5);
    // A message owns its bytes: the next push does not change one already handed out.
    const first = splitter.push(wire.subarray(messages[0]!.length + 5, messages[0]!.length + messages[1]!.length))[0]!;
    const copy = Buffer.from(first.bytes);
    splitter.push(Buffer.alloc(200_000, 0xff)); // garbage that goes through the splitter's own buffer
    expect(first.bytes).toEqual(copy);
  });

  it('a length above 64 MiB stops the splitter; the messages before it are still delivered', () => {
    const good = frameMessage(MSG_FRAME, statePayload(1, 1, Buffer.alloc(10)));
    const tooLong = Buffer.alloc(4);
    tooLong.writeUInt32LE(MAX_MESSAGE_BYTES + 1, 0);
    const splitter = new MessageSplitter();
    const out = splitter.push(Buffer.concat([good, tooLong, good]));
    expect(out.map((m) => m.bytes)).toEqual([good]);
    expect(splitter.error).toMatch(/above the limit/);
    expect(splitter.push(good)).toEqual([]);
    expect(splitter.buffered).toBe(0);

    // Exactly the limit is a message still to come, not an error.
    const atLimit = Buffer.from([0, 0, 0, 0, MSG_KEYFRAME, 0]);
    atLimit.writeUInt32LE(MAX_MESSAGE_BYTES, 0);
    const waiting = new MessageSplitter();
    expect(waiting.push(atLimit)).toEqual([]);
    expect(waiting.error).toBeNull();
    expect(waiting.buffered).toBe(6);
  });

  it('what the fork takes for a broken connection stops the splitter too', () => {
    const breaks: Array<[string, Buffer, RegExp]> = [
      ['a length with no room for type and flags', Buffer.from([1, 0, 0, 0, MSG_BYE]), /too short/],
      ['a flag bit other than bit 0', Buffer.from([2, 0, 0, 0, MSG_BYE, 2]), /flags/],
      ['a deflated payload shorter than its raw length field', Buffer.from([5, 0, 0, 0, MSG_FRAME, 1, 9, 9, 9]), /no room/],
      ['a raw length above 64 MiB', Buffer.from([7, 0, 0, 0, MSG_FRAME, 1, 0x01, 0x00, 0x00, 0x04, 0]), /inflates to/],
    ];
    for (const [what, bytes, error] of breaks) {
      const splitter = new MessageSplitter();
      expect(splitter.push(bytes), what).toEqual([]);
      expect(splitter.error, what).toMatch(error);
      expect(parseMessage(bytes), what).toBeNull();
    }
  });
});

describe('deflated payloads', () => {
  it('round trip: deflated here as the fork deflates, split, inflated to the same bytes', () => {
    const raw = statePayload(987_654_321, 7, Buffer.concat([Buffer.alloc(1500, 3), randomBytes(700)]));
    const framed = frameDeflated(MSG_FRAME, raw);
    const [msg] = new MessageSplitter().push(framed);
    expect(msg).toBeDefined();
    if (!msg) return;
    expect(msg.flags).toBe(FLAG_DEFLATED);
    expect(msg.payload.readUInt32LE(0)).toBe(raw.length);
    expect(inflatePayload(msg)).toEqual(raw);
    // A payload that was never deflated comes back as it is.
    const plain = parseMessage(frameMessage(MSG_FRAME, raw));
    expect(plain && inflatePayload(plain)).toEqual(raw);
  });

  it('a raw length that is not what comes out, and a stream that is not deflate, are errors', () => {
    const raw = Buffer.alloc(2000, 9);
    for (const lie of [raw.length - 1, raw.length + 1, 0]) {
      const msg = parseMessage(frameDeflated(MSG_FRAME, raw, lie));
      expect(msg).not.toBeNull();
      expect(() => inflatePayload(msg!), `says ${lie}`).toThrow(StreamWireError);
    }
    const junk = Buffer.concat([Buffer.from([20, 0, 0, 0, MSG_FRAME, 1, 100, 0, 0, 0]), Buffer.alloc(14, 0xff)]);
    const msg = parseMessage(junk);
    expect(msg).not.toBeNull();
    expect(() => inflatePayload(msg!)).toThrow(StreamWireError);
    expect(() => inflatePayload({ flags: FLAG_DEFLATED, payload: Buffer.from([1, 2]) })).toThrow(/no room/);
  });

  it('peekStampSeq: FRAME and KEYFRAME, plain and deflated, small and far larger than what it inflates; nothing else', () => {
    const stamp = 1_145_619_660_487;
    const small = statePayload(stamp, 3, Buffer.from([1, 2, 3]));
    const compressible = statePayload(stamp + 1, 4, Buffer.alloc(100_000, 0x11));
    const noise = statePayload(stamp + 2, 0xffffffff, randomBytes(50_000)); // deflates to far more than the peeked input
    for (const type of [MSG_FRAME, MSG_KEYFRAME]) {
      expect(peekStampSeq(parseMessage(frameMessage(type, small))!)).toEqual({ stamp, seq: 3 });
      expect(peekStampSeq(parseMessage(frameDeflated(type, small))!)).toEqual({ stamp, seq: 3 });
      expect(peekStampSeq(parseMessage(frameDeflated(type, compressible))!)).toEqual({ stamp: stamp + 1, seq: 4 });
      expect(peekStampSeq(parseMessage(frameDeflated(type, noise))!)).toEqual({ stamp: stamp + 2, seq: 0xffffffff });
    }
    expect(peekStampSeq(parseMessage(frameMessage(MSG_HELLO, small))!)).toBeNull();
    expect(peekStampSeq(parseMessage(frameMessage(MSG_BYE))!)).toBeNull();
    expect(peekStampSeq(parseMessage(frameMessage(MSG_FRAME, small.subarray(0, 11)))!)).toBeNull();
    expect(peekStampSeq(parseMessage(frameDeflated(MSG_FRAME, small.subarray(0, 11)))!)).toBeNull();
    expect(peekStampSeq({ type: MSG_FRAME, flags: FLAG_DEFLATED, payload: Buffer.concat([Buffer.from([100, 0, 0, 0]), Buffer.alloc(30, 0xff)]) })).toBeNull();
  });
});

describe('HELLO', () => {
  const base = { role: ROLE_PLAY, partCount: 1175, hash: '00ab34cd56ef7890', tableFile: 'Monster Bash (Williams 1998).vpx', build: '10.8.0.9999.castcade-9e78aef' };

  it('with the features byte: every field in its place, and read back', () => {
    const payload = buildHello({ ...base, features: HELLO_PHYSICS_STAMPS });
    const expected = Buffer.concat([
      Buffer.from('CCST', 'latin1'),
      Buffer.from([1, 0]), // version
      Buffer.from([ROLE_PLAY]),
      Buffer.from([0x97, 0x04, 0, 0]), // 1175
      Buffer.from([0x90, 0x78, 0xef, 0x56, 0xcd, 0x34, 0xab, 0x00]), // the hash, little endian
      Buffer.from([base.tableFile.length]),
      Buffer.from(base.tableFile, 'latin1'),
      Buffer.from([base.build.length]),
      Buffer.from(base.build, 'latin1'),
      Buffer.from([1]),
    ]);
    expect(payload).toEqual(expected);
    expect(parseHello(payload)).toEqual({ version: STREAM_PROTOCOL, ...base, tableFileBytes: Buffer.from(base.tableFile), features: 1 });
    expect(parseHello(buildHello({ ...base, role: ROLE_WATCH, features: 0 }))).toMatchObject({ role: ROLE_WATCH, features: 0 });
    // What a later build may add after the byte is ignored, as the fork ignores it.
    expect(parseHello(Buffer.concat([payload, Buffer.from([9, 9, 9])]))).toMatchObject({ features: 1, build: base.build });
  });

  it('without the features byte (a build before it existed): one byte shorter, features null, rebuilt the same', () => {
    const without = buildHello(base);
    expect(without.length).toBe(buildHello({ ...base, features: 0 }).length - 1);
    expect(buildHello({ ...base, features: null })).toEqual(without);
    const h = parseHello(without);
    expect(h).toMatchObject({ ...base, features: null });
    expect(h && buildHello(h)).toEqual(without);
  });

  it('a HELLO cut off anywhere, or with another magic, is not one', () => {
    const payload = buildHello({ ...base, features: 1 });
    // Every cut but the last (which only loses the features byte, and is a HELLO without one).
    for (let n = 0; n < payload.length - 1; n++) expect(parseHello(payload.subarray(0, n)), `cut at ${n}`).toBeNull();
    expect(parseHello(payload.subarray(0, payload.length - 1))).toMatchObject({ features: null });
    const wrong = Buffer.from(payload);
    wrong[3] = 0x58;
    expect(parseHello(wrong)).toBeNull();
  });

  it('the hash is 16 lower-case hex digits both ways; a table name that is not UTF-8 goes back out byte for byte', () => {
    expect(hashToHex(0xeea0345faf4f08den)).toBe('eea0345faf4f08de');
    expect(hashToHex(5n)).toBe('0000000000000005');
    expect(hashFromHex('EEA0345FAF4F08DE')).toBe(0xeea0345faf4f08den);
    for (const bad of ['', 'eea0345faf4f08d', 'eea0345faf4f08de0', 'zea0345faf4f08de', '0xea0345faf4f08de']) expect(() => hashFromHex(bad), bad).toThrow(StreamWireError);
    expect(() => buildHello({ ...base, hash: '5' })).toThrow(StreamWireError);
    // The fork sends the name in the PC's ANSI code page: 0xE4 is "ä" there and not UTF-8.
    const ansi = Buffer.from([0x4a, 0xe4, 0x77, 0x73, 0x2e, 0x76, 0x70, 0x78]);
    const payload = buildHello({ ...base, tableFile: ansi });
    const h = parseHello(payload);
    expect(h?.tableFileBytes).toEqual(ansi);
    expect(h && buildHello({ ...h, tableFile: h.tableFileBytes })).toEqual(payload);
  });
});

describe('the recorded fixture (fixtures/ghost/nudge-test.castrec)', () => {
  const bytes = fixture();
  const index = indexCastrec(bytes);
  const messages = index.chunks.map((c) => parseMessage(bytes.subarray(c.offset, c.offset + c.length)));

  it('every chunk is one framed message of the type its chunk says', () => {
    expect(messages.every((m) => m !== null)).toBe(true);
    expect(messages.map((m) => m?.type)).toEqual(index.chunks.map((c) => c.type));
  });

  it('the golden HELLO: parsed, rebuilt and framed again, it is the recorded bytes', () => {
    const recorded = messages[0];
    expect(recorded?.type).toBe(MSG_HELLO);
    if (!recorded) return;
    const hello = parseHello(inflatePayload(recorded));
    expect(hello).toEqual({
      version: 1,
      role: ROLE_PLAY,
      partCount: 111,
      hash: 'eea0345faf4f08de',
      tableFile: 'Nudge Test and Calibration.vpx',
      tableFileBytes: Buffer.from('Nudge Test and Calibration.vpx'),
      build: '10.8.0.9999.unknown',
      features: null, // recorded by a build from before the byte
    });
    if (!hello) return;
    expect(buildHello(hello)).toEqual(recorded.payload);
    expect(frameMessage(MSG_HELLO, buildHello(hello))).toEqual(recorded.bytes);
    // The recording's header carries the same identity.
    expect(index.header).toMatchObject({ partCount: hello.partCount, hash: hello.hash, tableFile: hello.tableFile, build: hello.build, protocol: hello.version });
  });

  it('every FRAME inflates, its stamp and seq read from its start alone, and neither ever goes back', () => {
    expect(messages[1]?.type).toBe(MSG_KEYFRAME);
    const keyframe = peekStampSeq(messages[1]!);
    expect(keyframe).toEqual({ stamp: 1_145_619_660_487, seq: 0 });
    let last = keyframe!;
    let frames = 0;
    for (const m of messages.slice(2)) {
      expect(m?.type).toBe(MSG_FRAME);
      if (!m) continue;
      const raw = inflatePayload(m);
      const peeked = peekStampSeq(m);
      expect(peeked).toEqual({ stamp: Number(raw.readBigUInt64LE(0)), seq: raw.readUInt32LE(8) });
      if (!peeked) continue;
      expect(peeked.stamp).toBeGreaterThanOrEqual(last.stamp);
      // The fork's own recording numbers its frames 1, 2, 3 … after a KEYFRAME numbered 0.
      expect(peeked.seq).toBe(last.seq + 1);
      last = peeked;
      frames++;
    }
    expect(frames).toBe(549);
    expect(messages.filter((m) => m && m.flags & FLAG_DEFLATED).length).toBeGreaterThan(500);
  });

  it('the messages sent as one stream in odd pieces split back into the recorded chunks', () => {
    const wire = Buffer.concat(index.chunks.map((c) => bytes.subarray(c.offset, c.offset + c.length)));
    const splitter = new MessageSplitter();
    const got: WireMessage[] = [];
    for (let at = 0, n = 1; at < wire.length; at += n, n = (n * 7 + 3) % 4099 || 1) got.push(...splitter.push(wire.subarray(at, at + n)));
    expect(splitter.error).toBeNull();
    expect(got.length).toBe(index.chunks.length);
    expect(got.every((m, i) => m.bytes.equals(messages[i]!.bytes))).toBe(true);
  });
});
