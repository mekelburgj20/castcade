/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §2): the VPX fork's state stream as the companion speaks it.
 * The companion never decodes a table's state; it frames and splits messages, reads the HELLO, and reads the two
 * numbers every FRAME and KEYFRAME begins with. Byte for byte after the fork's own code (castcade-vpx
 * `src/castcade/CastcadeWire.h`, `CastcadeWire.cpp` `FrameMessage` / `SocketPeer::Parse`, `CastcadeStream.cpp`
 * `BuildHello` / `ParseHello` / `BuildFrame` / `BuildKeyframe`).
 *
 * All integers little endian. `varu` is unsigned LEB128 over a u32 (at most 5 bytes); a `blob` is a `varu` byte
 * count and the bytes; a `str` is a blob of text.
 *
 * A message on the wire: `u32 length` (of everything after this field), `u8 type`, `u8 flags`, payload. Flag bit 0:
 * the payload is `u32 raw length` and a raw deflate stream. The fork deflates payloads of 512 bytes or more when that
 * is smaller; this side never deflates what it writes (its own messages are a HELLO and a BYE), and what it records
 * and replays it passes on as it arrived, still deflated.
 *
 * What the fork's reader treats as a broken connection, the splitter does too: a length under 2 or above 64 MiB, a
 * flag bit other than bit 0, a deflated payload with no room for its length, a raw length above 64 MiB.
 *
 * Pure: no I/O (`node:zlib` only inflates).
 */
import { constants as zlib, inflateRawSync } from 'node:zlib';
import { asBuffer } from './bytes.js';

export const MSG_HELLO = 1;
export const MSG_KEYFRAME = 2;
export const MSG_FRAME = 3;
export const MSG_BYE = 4;

export const ROLE_PLAY = 1;
export const ROLE_WATCH = 2;

/** The stream protocol version in every HELLO (the fork's `PROTOCOL_VERSION`). */
export const STREAM_PROTOCOL = 1;
/** HELLO features bit 0: the player stamps each frame with its physics clock. A player sends it, a watcher sends 0. */
export const HELLO_PHYSICS_STAMPS = 1;
/** Flag bit 0 of a framed message: the payload is deflated. */
export const FLAG_DEFLATED = 1;
/** The largest length field, and the largest inflated payload, either end accepts. */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

const HELLO_MAGIC = Buffer.from('CCST', 'latin1');
const EMPTY = Buffer.alloc(0);

/** A message that cannot be framed, or a payload that does not inflate to what it says. */
export class StreamWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamWireError';
  }
}

// ----------------------------------------------------------------------------------- bytes --

/** Appends little-endian values; the fork's `ByteWriter`. */
export class ByteWriter {
  private readonly parts: Buffer[] = [];
  private length = 0;

  get size(): number {
    return this.length;
  }

  u8(v: number): this {
    return this.fixed(1, (b) => b.writeUInt8(v & 0xff, 0));
  }

  u16(v: number): this {
    return this.fixed(2, (b) => b.writeUInt16LE(v & 0xffff, 0));
  }

  u32(v: number): this {
    return this.fixed(4, (b) => b.writeUInt32LE(v >>> 0, 0));
  }

  u64(v: bigint | number): this {
    return this.fixed(8, (b) => b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(v)), 0));
  }

  /** Unsigned LEB128 of a u32. */
  varu(v: number): this {
    return this.raw(varuBytes(v));
  }

  raw(bytes: Uint8Array): this {
    if (bytes.length > 0) {
      this.parts.push(Buffer.from(bytes));
      this.length += bytes.length;
    }
    return this;
  }

  /** `varu` byte count, then the bytes. */
  blob(bytes: Uint8Array): this {
    return this.varu(bytes.length).raw(bytes);
  }

  /** A blob of the text's UTF-8 bytes. */
  str(text: string): this {
    return this.blob(Buffer.from(text, 'utf8'));
  }

  bytes(): Buffer {
    return Buffer.concat(this.parts, this.length);
  }

  private fixed(n: number, put: (b: Buffer) => void): this {
    const b = Buffer.allocUnsafe(n);
    put(b);
    this.parts.push(b);
    this.length += n;
    return this;
  }
}

/**
 * Reads little-endian values and never runs past the end: the first read that would sets `ok` to false and returns
 * zero, and so does every read after it. Check `ok` once after reading a whole structure (the fork's `ByteReader`).
 */
export class ByteReader {
  private readonly buf: Buffer;
  private at = 0;
  private good = true;

  constructor(bytes: Uint8Array) {
    this.buf = asBuffer(bytes);
  }

  get ok(): boolean {
    return this.good;
  }

  get remaining(): number {
    return this.buf.length - this.at;
  }

  u8(): number {
    const p = this.take(1);
    return p === null ? 0 : this.buf.readUInt8(p);
  }

  u16(): number {
    const p = this.take(2);
    return p === null ? 0 : this.buf.readUInt16LE(p);
  }

  u32(): number {
    const p = this.take(4);
    return p === null ? 0 : this.buf.readUInt32LE(p);
  }

  u64(): bigint {
    const p = this.take(8);
    return p === null ? 0n : this.buf.readBigUInt64LE(p);
  }

  /** Unsigned LEB128, 5 bytes at most; bits above the 32nd are dropped, as the fork's u32 arithmetic drops them. */
  varu(): number {
    let v = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.u8();
      v = (v | ((b & 0x7f) << shift)) >>> 0;
      if (!(b & 0x80)) return this.good ? v : 0;
    }
    this.good = false;
    return 0;
  }

  /** The next `n` bytes as a view of the source, or null. */
  span(n: number): Buffer | null {
    const p = this.take(n);
    return p === null ? null : this.buf.subarray(p, p + n);
  }

  /** Counterpart of `ByteWriter.blob`: the bytes (a view), or null. */
  blob(): Buffer | null {
    return this.span(this.varu());
  }

  /** A blob read as UTF-8; the empty string when it cannot be read. */
  str(): string {
    return this.blob()?.toString('utf8') ?? '';
  }

  private take(n: number): number | null {
    if (!this.good || n > this.remaining) {
      this.good = false;
      return null;
    }
    const p = this.at;
    this.at += n;
    return p;
  }
}

/** Unsigned LEB128 of a u32: 1 to 5 bytes. */
export function varuBytes(v: number): Buffer {
  if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new RangeError(`varu takes a u32, got ${v}`);
  const out: number[] = [];
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}

/** The `varu` at `at`: its value and where the next byte is; null when it runs past the end or past 5 bytes. */
export function readVaru(bytes: Uint8Array, at = 0): { value: number; next: number } | null {
  const r = new ByteReader(asBuffer(bytes).subarray(at));
  const before = r.remaining;
  const value = r.varu();
  return r.ok ? { value, next: at + (before - r.remaining) } : null;
}

// -------------------------------------------------------------------------------- messages --

/** One message as it travels: `bytes` is all of it, `payload` the part after the flags (a view of `bytes`). */
export interface WireMessage {
  type: number;
  flags: number;
  /** As sent: still deflated when flag bit 0 is set (`inflatePayload`). */
  payload: Buffer;
  /** The whole framed message, length field included: what a recording stores and a replay sends. */
  bytes: Buffer;
}

/** One message framed for the wire, never deflated (the format allows that for any payload). */
export function frameMessage(type: number, payload: Uint8Array = EMPTY): Buffer {
  if (!Number.isInteger(type) || type < 0 || type > 0xff) throw new StreamWireError(`a message type is one byte, got ${type}`);
  if (payload.length > MAX_MESSAGE_BYTES - 16) throw new StreamWireError(`a payload of ${payload.length} bytes is too large to frame`);
  const out = Buffer.allocUnsafe(6 + payload.length);
  out.writeUInt32LE(payload.length + 2, 0);
  out[4] = type;
  out[5] = 0;
  out.set(payload, 6);
  return out;
}

/** Why a message's first 6 bytes (and, deflated, the 4 after them) cannot begin a message; null when they can. */
function headProblem(length: number, flags: number): string | null {
  if (length < 2) return `a message length of ${length} is too short to hold a type and flags`;
  if (length > MAX_MESSAGE_BYTES) return `a message length of ${length} bytes is above the limit of ${MAX_MESSAGE_BYTES}`;
  if (flags & ~FLAG_DEFLATED) return `message flags ${flags} have a bit this version does not know`;
  if ((flags & FLAG_DEFLATED) !== 0 && length - 2 < 4) return 'a deflated message has no room for its raw length';
  return null;
}

/** `bytes` as one whole framed message, or null when it is not exactly one (a recording's chunk is). */
export function parseMessage(bytes: Uint8Array): WireMessage | null {
  const buf = asBuffer(bytes);
  if (buf.length < 6) return null;
  const length = buf.readUInt32LE(0);
  const flags = buf.readUInt8(5);
  if (length !== buf.length - 4 || headProblem(length, flags) !== null) return null;
  if ((flags & FLAG_DEFLATED) !== 0 && buf.readUInt32LE(6) > MAX_MESSAGE_BYTES) return null;
  return { type: buf.readUInt8(4), flags, payload: buf.subarray(6), bytes: buf };
}

/**
 * Bytes in, as a socket delivers them (any sizes), whole messages out. Each message owns its bytes (a copy), so it
 * may be kept or handed to another thread while the splitter goes on.
 *
 * A stream that breaks the framing stops the splitter: the messages before the break are still returned, `error`
 * says what was wrong, and every later `push` returns nothing. The connection is then closed by its owner, as the
 * fork closes one.
 */
export class MessageSplitter {
  private buf: Buffer = Buffer.allocUnsafe(64 * 1024);
  private start = 0;
  private end = 0;
  private broken: string | null = null;

  /** What broke the stream, in words for a log; null while it is whole. */
  get error(): string | null {
    return this.broken;
  }

  /** Bytes taken in that are not yet a whole message. */
  get buffered(): number {
    return this.end - this.start;
  }

  push(chunk: Uint8Array): WireMessage[] {
    if (this.broken !== null) return [];
    this.append(chunk);
    const out: WireMessage[] = [];
    while (this.end - this.start >= 4) {
      const length = this.buf.readUInt32LE(this.start);
      // The length alone decides the first two; the flags need 2 more bytes, the raw length 4 more.
      if (length < 2 || length > MAX_MESSAGE_BYTES) {
        this.broken = headProblem(length, 0);
        break;
      }
      if (this.end - this.start < 6) break;
      const flags = this.buf.readUInt8(this.start + 5);
      const problem = headProblem(length, flags);
      if (problem !== null) {
        this.broken = problem;
        break;
      }
      if (this.end - this.start - 4 < length) break;
      const bytes = Buffer.from(this.buf.subarray(this.start, this.start + 4 + length));
      if ((flags & FLAG_DEFLATED) !== 0 && bytes.readUInt32LE(6) > MAX_MESSAGE_BYTES) {
        this.broken = `a deflated message says it inflates to ${bytes.readUInt32LE(6)} bytes, above the limit of ${MAX_MESSAGE_BYTES}`;
        break;
      }
      out.push({ type: bytes.readUInt8(4), flags, payload: bytes.subarray(6), bytes });
      this.start += 4 + length;
    }
    if (this.broken !== null || this.start === this.end) this.start = this.end = 0;
    return out;
  }

  private append(chunk: Uint8Array): void {
    const held = this.end - this.start;
    if (this.end + chunk.length > this.buf.length) {
      if (held + chunk.length <= this.buf.length) {
        this.buf.copy(this.buf, 0, this.start, this.end);
      } else {
        let size = this.buf.length;
        while (size < held + chunk.length) size *= 2;
        const next = Buffer.allocUnsafe(size);
        this.buf.copy(next, 0, this.start, this.end);
        this.buf = next;
      }
      this.start = 0;
      this.end = held;
    }
    this.buf.set(chunk, this.end);
    this.end += chunk.length;
  }
}

/**
 * A message's payload as the sender built it: inflated when flag bit 0 is set (the raw length must be what comes
 * out), else the payload itself. Throws `StreamWireError` for a payload that does not inflate to its length.
 */
export function inflatePayload(msg: Pick<WireMessage, 'flags' | 'payload'>): Buffer {
  if (!(msg.flags & FLAG_DEFLATED)) return msg.payload;
  if (msg.payload.length < 4) throw new StreamWireError('a deflated message has no room for its raw length');
  const rawLength = msg.payload.readUInt32LE(0);
  if (rawLength > MAX_MESSAGE_BYTES) throw new StreamWireError(`a deflated message says it inflates to ${rawLength} bytes, above the limit of ${MAX_MESSAGE_BYTES}`);
  let out: Buffer;
  try {
    out = inflateRawSync(msg.payload.subarray(4), { maxOutputLength: Math.max(1, rawLength) });
  } catch (e) {
    throw new StreamWireError(`a deflated message does not inflate: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (out.length !== rawLength) throw new StreamWireError(`a deflated message inflates to ${out.length} bytes, not the ${rawLength} it says`);
  return out;
}

/** How much of a deflated payload `peekStampSeq` inflates before it gives up and inflates the whole. */
const PEEK_INPUT_BYTES = 512;

/** The first `want` bytes of a deflated payload from its first `PEEK_INPUT_BYTES`, or null when they do not yield that many. */
function inflateHead(deflated: Buffer, want: number): Buffer | null {
  try {
    // Z_SYNC_FLUSH as the last flush: an input that stops mid-stream gives what it holds and is not an error.
    const out = inflateRawSync(deflated.subarray(0, PEEK_INPUT_BYTES), { finishFlush: zlib.Z_SYNC_FLUSH });
    return out.length >= want ? out : null;
  } catch {
    return null;
  }
}

/**
 * The two numbers a FRAME and a KEYFRAME begin with: `u64 stamp` (microseconds on the player's physics clock) and
 * `u32 seq`. Null for any other message, and for one too short or too damaged to hold them. A deflated payload is
 * inflated only at its start (a KEYFRAME can be megabytes; its first 12 bytes are in the first few of the stream).
 *
 * `stamp` is a number: a stamp counts microseconds since the player's PC started, far below 2^53.
 *
 * What the fork does with `seq` (CastcadeStream.cpp, `PlayFrame`): `EmitFrame` adds 1 and then builds the FRAME; a
 * KEYFRAME is built before that, in the same tick, with the counter as it stands. So a KEYFRAME carries the `seq` of
 * the last FRAME sent before it, and the FRAME that follows it on its connection is `seq + 1`.
 */
export function peekStampSeq(msg: Pick<WireMessage, 'type' | 'flags' | 'payload'>): { stamp: number; seq: number } | null {
  if (msg.type !== MSG_FRAME && msg.type !== MSG_KEYFRAME) return null;
  let head: Buffer | null;
  if (msg.flags & FLAG_DEFLATED) {
    if (msg.payload.length < 4 || msg.payload.readUInt32LE(0) < 12) return null;
    head = inflateHead(msg.payload.subarray(4), 12);
    if (head === null) {
      try {
        head = inflatePayload(msg);
      } catch {
        return null;
      }
    }
  } else {
    head = msg.payload;
  }
  if (head.length < 12) return null;
  const stamp = head.readBigUInt64LE(0);
  if (stamp > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { stamp: Number(stamp), seq: head.readUInt32LE(8) };
}

// ----------------------------------------------------------------------------------- HELLO --

/** A table's part-name hash as text: the u64 as 16 lower-case hex digits, as the fork's control line prints it. */
export function hashToHex(hash: bigint): string {
  return BigInt.asUintN(64, hash).toString(16).padStart(16, '0');
}

/** The u64 of a 16-hex-digit hash; throws `StreamWireError` for anything else. */
export function hashFromHex(hash: string): bigint {
  if (!/^[0-9a-f]{16}$/i.test(hash)) throw new StreamWireError(`a table hash is 16 hex digits, got '${hash}'`);
  return BigInt(`0x${hash}`);
}

export interface StreamHello {
  version: number;
  /** `ROLE_PLAY` or `ROLE_WATCH`. */
  role: number;
  /** The table's part count (the fork's "editables"). */
  partCount: number;
  /** The table's part-name hash: 16 lower-case hex digits. */
  hash: string;
  /**
   * The table's file name, no folder, read as UTF-8. The fork sends the bytes VPX holds, which are in the PC's ANSI
   * code page: a name with a letter outside ASCII reads wrong here. Neither end compares it; `tableFileBytes` are
   * the bytes as sent.
   */
  tableFile: string;
  tableFileBytes: Buffer;
  build: string;
  /** The features byte after the build string; null when the sender's build has none (the fork then takes 0). */
  features: number | null;
}

export interface HelloInput {
  role: number;
  partCount: number;
  /** 16 hex digits. */
  hash: string;
  /** Text goes out as UTF-8; bytes go out as they are (a HELLO rebuilt from a parsed one). */
  tableFile: string | Uint8Array;
  build: string;
  /** Omitted or null: no features byte, as a build before the byte existed sends it. */
  features?: number | null;
  /** `STREAM_PROTOCOL` unless said. */
  version?: number;
}

/** A HELLO's payload (frame it with `frameMessage(MSG_HELLO, …)`). */
export function buildHello(h: HelloInput): Buffer {
  const w = new ByteWriter();
  w.raw(HELLO_MAGIC).u16(h.version ?? STREAM_PROTOCOL).u8(h.role).u32(h.partCount).u64(hashFromHex(h.hash));
  if (typeof h.tableFile === 'string') w.str(h.tableFile);
  else w.blob(h.tableFile);
  w.str(h.build);
  if (h.features !== undefined && h.features !== null) w.u8(h.features);
  return w.bytes();
}

/** A HELLO's (inflated) payload read; null when a field is cut off or the magic is not `CCST`. Bytes after the features byte are ignored. */
export function parseHello(payload: Uint8Array): StreamHello | null {
  const r = new ByteReader(payload);
  const magic = r.span(4);
  const version = r.u16();
  const role = r.u8();
  const partCount = r.u32();
  const hash = r.u64();
  const table = r.blob();
  const build = r.str();
  const features = r.ok && r.remaining >= 1 ? r.u8() : null;
  if (!r.ok || magic === null || table === null || !magic.equals(HELLO_MAGIC)) return null;
  return { version, role, partCount, hash: hashToHex(hash), tableFile: table.toString('utf8'), tableFileBytes: Buffer.from(table), build, features };
}
