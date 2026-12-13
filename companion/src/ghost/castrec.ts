/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §2): the fork's `.castrec` recording file, written and read
 * unchanged (castcade-vpx `src/castcade/CastcadeWire.h` 300-361, `CastcadeWire.cpp` `FileRecorder`; the reader
 * follows the one in `tools/castcade/launchers/castcade-replay.ps1`). Little endian:
 *
 * ```
 *  0  8 bytes  "CCSTREC" 0x1A              24  u64  duration, usec (0 until closed)
 *  8  u16      file format version (1)     32  u32  chunk count (0 until closed)
 * 10  u16      header size                 36  u32  table part count
 * 12  u16      stream protocol version     40  u64  table hash
 * 14  u16      reserved, 0                 48  u16 n + table file name; u16 n + build string (UTF-8)
 * 16  u64      start, FILETIME UTC
 * chunks, from the header size on: u64 usec since the first chunk, u32 n, n bytes = one framed message
 * ```
 *
 * A recorder that did not close (VPX or the companion crashed) leaves duration and count at 0 and may leave a partial
 * last chunk. So a reader never trusts the two header fields: it scans the chunks, and stops, without an error, at
 * the first one that is incomplete or damaged; `problem` then says where and why in plain words.
 *
 * A recording is 2 to 8 MB a minute. The index needs only each chunk's first 18 bytes, and reads the file in
 * windows through a `RandomAccessReader` (`indexCastrecFrom`); `indexCastrec` is the same over bytes in memory. A
 * turn's bytes are then read on their own (`CastrecTurnReader`).
 *
 * The writer is pure over a sink (`MemoryCastrecSink` in tests); `FdCastrecSink` is the one piece of I/O here.
 */
import { writeSync } from 'node:fs';
import { asBuffer, type RandomAccessReader } from './bytes.js';
import { hashFromHex, hashToHex, MSG_BYE, MSG_HELLO, MSG_KEYFRAME } from './stream-wire.js';

export const CASTREC_FORMAT = 1;
/** The header up to the table name. */
export const CASTREC_HEADER_FIXED = 48;
/** The most bytes of the table name, and of the build string, a header keeps. */
export const CASTREC_MAX_STRING = 4096;
/** Enough of a file's start to hold any header (what the fork's replay tool reads too). */
export const CASTREC_HEADER_READ = 16384;

const MAGIC = Buffer.from('CCSTREC\x1a', 'latin1');
/** A chunk's time and size (12 bytes), then the message's own length, type and flags (6). */
const CHUNK_HEAD = 12;
const CHUNK_PEEK = 18;
/** A chunk time beyond a week is damage, not a recording (the replay tool's limit). */
const MAX_CHUNK_TIME_US = 7 * 24 * 3600 * 1_000_000;
/** FILETIME counts 100 ns units from 1601-01-01; the Unix epoch is this many milliseconds later. */
const FILETIME_UNIX_MS = 11_644_473_600_000n;
const INDEX_WINDOW_BYTES = 1024 * 1024;
const TURN_BLOCK_BYTES = 4 * 1024 * 1024;

/** A file that is not a recording this version reads, or a turn a recording does not hold. The message is for a person. */
export class CastrecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CastrecError';
  }
}

/** What a recording says about its table: the same identity as the stream's HELLO. */
export interface CastrecInfo {
  /** The stream protocol version, as in the HELLO. */
  protocol: number;
  partCount: number;
  /** 16 hex digits. */
  hash: string;
  /** The table's file name, no folder. */
  tableFile: string;
  /** The recording VPX's build string. */
  build: string;
}

export interface CastrecHeader extends CastrecInfo {
  format: number;
  /** Where the first chunk starts. */
  headerSize: number;
  /** Wall-clock time of the first chunk: FILETIME (100 ns units since 1601, UTC), and the same as Unix milliseconds. */
  startFileTime: bigint;
  startMs: number;
  /** The last chunk's time as the recorder wrote it at its close; 0 in a recording that was never closed. */
  durationUs: number;
  /** As the recorder wrote it at its close; 0 in a recording that was never closed. */
  chunkCount: number;
  /** The recorder completed the header. */
  closed: boolean;
}

function fileTimeOf(unixMs: number): bigint {
  return (BigInt(Math.round(unixMs)) + FILETIME_UNIX_MS) * 10_000n;
}

function headerString(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  return bytes.length <= CASTREC_MAX_STRING ? bytes : bytes.subarray(0, CASTREC_MAX_STRING);
}

/** A header's bytes. `durationUs` and `chunkCount` are 0 while a recording runs (`CastrecWriter.close` fills them). */
export function buildCastrecHeader(info: CastrecInfo, startFileTime: bigint, durationUs = 0, chunkCount = 0): Buffer {
  const table = headerString(info.tableFile);
  const build = headerString(info.build);
  const size = CASTREC_HEADER_FIXED + 2 + table.length + 2 + build.length;
  const h = Buffer.alloc(size);
  MAGIC.copy(h, 0);
  h.writeUInt16LE(CASTREC_FORMAT, 8);
  h.writeUInt16LE(size, 10);
  h.writeUInt16LE(info.protocol & 0xffff, 12);
  h.writeBigUInt64LE(BigInt.asUintN(64, startFileTime), 16);
  h.writeBigUInt64LE(BigInt(durationUs), 24);
  h.writeUInt32LE(chunkCount >>> 0, 32);
  h.writeUInt32LE(info.partCount >>> 0, 36);
  h.writeBigUInt64LE(hashFromHex(info.hash), 40);
  h.writeUInt16LE(table.length, 48);
  table.copy(h, 50);
  h.writeUInt16LE(build.length, 50 + table.length);
  build.copy(h, 52 + table.length);
  return h;
}

/**
 * The header at the start of `bytes` (the file's first `CASTREC_HEADER_READ` bytes are enough). `fileBytes` is the
 * file's size when `bytes` is only its start. Throws `CastrecError` for anything that is not a recording this
 * version reads. A duration and a count of 0 are an unclosed recording, not an error.
 */
export function readCastrecHeader(bytes: Uint8Array, fileBytes: number = bytes.length): CastrecHeader {
  const h = asBuffer(bytes);
  if (fileBytes === 0) throw new CastrecError('The recording is empty: it was closed before anything was written.');
  if (h.length < 16 || !h.subarray(0, 8).equals(MAGIC)) throw new CastrecError('This file is not a Castcade recording.');
  const format = h.readUInt16LE(8);
  if (format < 1 || format > CASTREC_FORMAT) throw new CastrecError(`This recording is in format ${format}; this version of Castcade reads format ${CASTREC_FORMAT}.`);
  if (h.length < CASTREC_HEADER_FIXED) throw new CastrecError('The recording is cut off inside its header.');
  const headerSize = h.readUInt16LE(10);
  let at = CASTREC_HEADER_FIXED;
  const text = (): string => {
    if (at + 2 > h.length) throw new CastrecError(at + 2 > fileBytes ? 'The recording is cut off inside its header.' : "The recording's header is damaged.");
    const n = h.readUInt16LE(at);
    at += 2;
    if (at + n > h.length) throw new CastrecError(at + n > fileBytes ? 'The recording is cut off inside its header.' : "The recording's header is damaged.");
    const s = h.toString('utf8', at, at + n);
    at += n;
    return s;
  };
  const tableFile = text();
  const build = text();
  if (headerSize > fileBytes) throw new CastrecError('The recording is cut off inside its header.');
  const startFileTime = h.readBigUInt64LE(16);
  const duration = h.readBigUInt64LE(24);
  const startMs = Number(startFileTime / 10_000n - FILETIME_UNIX_MS);
  if (headerSize < at || duration > BigInt(Number.MAX_SAFE_INTEGER) || !Number.isFinite(new Date(startMs).getTime())) throw new CastrecError("The recording's header is damaged.");
  const chunkCount = h.readUInt32LE(32);
  return {
    format,
    headerSize,
    protocol: h.readUInt16LE(12),
    startFileTime,
    startMs,
    durationUs: Number(duration),
    chunkCount,
    closed: chunkCount !== 0,
    partCount: h.readUInt32LE(36),
    hash: hashToHex(h.readBigUInt64LE(40)),
    tableFile,
    build,
  };
}

// ------------------------------------------------------------------------------------ write --

/** Where a writer puts its bytes. Calls are synchronous: the writer runs where a file write may wait (a worker). */
export interface CastrecSink {
  /** Add bytes at the end. */
  append(bytes: Uint8Array): void;
  /** Overwrite bytes written before, at `offset` from the start (the header's duration and count, at the close). */
  writeAt(offset: number, bytes: Uint8Array): void;
}

/** A sink in memory: tests, and a recording small enough to hold. */
export class MemoryCastrecSink implements CastrecSink {
  private parts: Buffer[] = [];

  append(bytes: Uint8Array): void {
    this.parts.push(Buffer.from(bytes));
  }

  writeAt(offset: number, bytes: Uint8Array): void {
    this.joined().set(bytes, offset);
  }

  /** Everything written so far (a copy). */
  bytes(): Buffer {
    return Buffer.from(this.joined());
  }

  private joined(): Buffer {
    if (this.parts.length !== 1) this.parts = [Buffer.concat(this.parts)];
    return this.parts[0]!;
  }
}

/** A sink on an open file descriptor that this sink alone writes, from its start. The descriptor stays the caller's to close. */
export class FdCastrecSink implements CastrecSink {
  private end = 0;

  constructor(private readonly fd: number) {}

  append(bytes: Uint8Array): void {
    this.put(bytes, this.end);
    this.end += bytes.length;
  }

  writeAt(offset: number, bytes: Uint8Array): void {
    this.put(bytes, offset);
  }

  private put(bytes: Uint8Array, at: number): void {
    for (let done = 0; done < bytes.length; ) done += writeSync(this.fd, bytes, done, bytes.length - done, at + done);
  }
}

export interface CastrecWriterOptions {
  /** The header's start time, exactly (a recording written again from another). Default: `now()` at the first chunk. */
  startFileTime?: bigint;
  /** Wall clock, Unix milliseconds. Default `Date.now`. */
  now?: () => number;
}

/**
 * Writes one recording. Nothing reaches the sink before the first chunk, which takes the header with it; a writer
 * closed with no chunk leaves the sink empty (its owner deletes the file, as the fork does).
 *
 * Chunk times are the caller's (the companion's recorder takes them from each message's own stamp, design §3.2). A
 * reader takes a chunk earlier than the one before it for damage, so a time that goes back is written as the time
 * before it and counted in `timesHeld`.
 */
export class CastrecWriter {
  private count = 0;
  private bytes = 0;
  private lastUs = 0;
  private held = 0;
  private done = false;

  constructor(
    private readonly sink: CastrecSink,
    private readonly info: CastrecInfo,
    private readonly opts: CastrecWriterOptions = {},
  ) {}

  /** Chunks written. */
  get chunks(): number {
    return this.count;
  }

  /** Header and chunks written, in bytes. */
  get fileBytes(): number {
    return this.bytes;
  }

  /** The last chunk's time. */
  get durationUs(): number {
    return this.lastUs;
  }

  /** Chunks whose time was earlier than the chunk before and was written as that chunk's time. */
  get timesHeld(): number {
    return this.held;
  }

  get closed(): boolean {
    return this.done;
  }

  /**
   * Append one message, exactly as framed on the wire (`WireMessage.bytes`), at `timeUs` microseconds since the
   * first chunk. Throws for a call after `close`, a time that is not a whole number of microseconds from 0 up, and
   * bytes that are not one framed message of a known type: each would make a file no reader takes.
   */
  write(timeUs: number, framed: Uint8Array): void {
    if (this.done) throw new Error('the recording is closed');
    if (!Number.isSafeInteger(timeUs) || timeUs < 0 || timeUs > MAX_CHUNK_TIME_US) throw new RangeError(`a chunk time is whole microseconds from 0 to a week, got ${timeUs}`);
    const msg = asBuffer(framed);
    const type = msg.length >= 6 ? msg.readUInt8(4) : 0;
    if (msg.length < 6 || msg.readUInt32LE(0) !== msg.length - 4 || type < MSG_HELLO || type > MSG_BYE || msg.readUInt8(5) > 1) throw new RangeError('a chunk is one framed stream message');
    let t = timeUs;
    if (t < this.lastUs) {
      t = this.lastUs;
      this.held++;
    }
    const head = Buffer.allocUnsafe(CHUNK_HEAD);
    head.writeBigUInt64LE(BigInt(t), 0);
    head.writeUInt32LE(msg.length, 8);
    const parts = this.count === 0 ? [buildCastrecHeader(this.info, this.opts.startFileTime ?? fileTimeOf((this.opts.now ?? Date.now)())), head, msg] : [head, msg];
    const out = Buffer.concat(parts);
    this.sink.append(out);
    this.count++;
    this.bytes += out.length;
    this.lastUs = t;
  }

  /** Complete the header: the duration and the chunk count, at their fixed offsets. Safe to call twice. */
  close(): void {
    if (this.done) return;
    this.done = true;
    if (this.count === 0) return;
    const tail = Buffer.allocUnsafe(12);
    tail.writeBigUInt64LE(BigInt(this.lastUs), 0);
    tail.writeUInt32LE(Math.min(this.count, 0xffffffff), 8);
    this.sink.writeAt(24, tail);
  }
}

// ------------------------------------------------------------------------------------- read --

export interface CastrecChunk {
  /** Position among the recording's chunks, from 0. */
  index: number;
  /** Where the chunk's message starts in the file (its 12-byte time and size come just before). */
  offset: number;
  /** Bytes of the message, its length field included. */
  length: number;
  /** Microseconds since the first chunk. */
  timeUs: number;
  /** The message's type (`MSG_HELLO` …) and flags, read from the message itself. */
  type: number;
  flags: number;
}

export interface CastrecIndex {
  header: CastrecHeader;
  /** Every whole chunk, in file order. Times never go back. */
  chunks: CastrecChunk[];
  /** The last chunk's time: the recording's length, whatever the header says. */
  durationUs: number;
  fileBytes: number;
  /** Where the readable part ends: the file's size unless `problem` says otherwise. */
  endOffset: number;
  /** Why the readable part ends before the file does (a crashed recorder, damage), or that it holds nothing; else null. */
  problem: string | null;
}

/** `m:ss`, for the place a recording breaks off. */
function clock(us: number): string {
  const s = Math.floor(us / 1_000_000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The scan both indexers share: where the next chunk is, and one chunk's 18 bytes checked as the replay tool checks them. */
class ChunkScan {
  readonly chunks: CastrecChunk[] = [];
  pos: number;
  problem: string | null = null;
  private prevUs = 0;

  constructor(
    headerSize: number,
    private readonly end: number,
  ) {
    this.pos = headerSize;
  }

  /** Whether a chunk begins at `pos`; false at the end of the file, and at a tail too short to be one. */
  more(): boolean {
    if (this.problem !== null || this.pos >= this.end) return false;
    if (this.end - this.pos < CHUNK_PEEK) {
      this.problem = this.cutOff();
      return false;
    }
    return true;
  }

  /** Take the chunk whose first 18 bytes are at `at` in `buf`; false when the scan ends here. */
  take(buf: Buffer, at: number): boolean {
    const time = buf.readBigUInt64LE(at);
    const n = buf.readUInt32LE(at + 8);
    const length = buf.readUInt32LE(at + 12);
    const type = buf.readUInt8(at + 16);
    const flags = buf.readUInt8(at + 17);
    if (n < 6 || length !== n - 4 || type < MSG_HELLO || type > MSG_BYE || flags > 1 || time < BigInt(this.prevUs) || time > BigInt(MAX_CHUNK_TIME_US)) {
      this.problem = this.chunks.length === 0 ? 'This file is not a Castcade recording: its first message is damaged.' : `The recording is damaged after ${clock(this.prevUs)} (message ${this.chunks.length + 1}).`;
      return false;
    }
    if (this.pos + CHUNK_HEAD + n > this.end) {
      this.problem = this.cutOff();
      return false;
    }
    if (this.chunks.length === 0 && type !== MSG_HELLO) {
      this.problem = "This file is not a Castcade recording: it does not start with the player's HELLO.";
      return false;
    }
    this.prevUs = Number(time);
    this.chunks.push({ index: this.chunks.length, offset: this.pos + CHUNK_HEAD, length: n, timeUs: this.prevUs, type, flags });
    this.pos += CHUNK_HEAD + n;
    return true;
  }

  result(header: CastrecHeader, fileBytes: number): CastrecIndex {
    const last = this.chunks[this.chunks.length - 1];
    return {
      header,
      chunks: this.chunks,
      durationUs: last ? last.timeUs : 0,
      fileBytes,
      endOffset: this.pos,
      problem: this.problem ?? (this.chunks.length === 0 ? 'The recording holds no messages.' : null),
    };
  }

  private cutOff(): string {
    return this.chunks.length === 0 ? 'The recording is cut off inside its first message.' : `The recording is cut off at ${clock(this.prevUs)}: the file ends inside a message.`;
  }
}

/** The index of a recording held in memory. Throws `CastrecError` for a file that is not a recording. */
export function indexCastrec(bytes: Uint8Array): CastrecIndex {
  const buf = asBuffer(bytes);
  const header = readCastrecHeader(buf.subarray(0, CASTREC_HEADER_READ), buf.length);
  const scan = new ChunkScan(header.headerSize, buf.length);
  while (scan.more()) {
    if (!scan.take(buf, scan.pos)) break;
  }
  return scan.result(header, buf.length);
}

/**
 * The index of a recording behind a reader (a file of any size, a member of a package): the file is read in windows
 * of 1 MiB and only looked at where a chunk begins. Throws `CastrecError` for a file that is not a recording.
 */
export async function indexCastrecFrom(source: RandomAccessReader): Promise<CastrecIndex> {
  const header = readCastrecHeader(await source.read(0, Math.min(source.size, CASTREC_HEADER_READ)), source.size);
  const scan = new ChunkScan(header.headerSize, source.size);
  let window: Buffer = Buffer.alloc(0);
  let windowAt = 0;
  while (scan.more()) {
    if (scan.pos < windowAt || scan.pos + CHUNK_PEEK > windowAt + window.length) {
      windowAt = scan.pos;
      window = await source.read(windowAt, Math.min(INDEX_WINDOW_BYTES, source.size - windowAt));
      if (window.length < CHUNK_PEEK) throw new CastrecError('The recording could not be read to its end.');
    }
    if (!scan.take(window, scan.pos - windowAt)) break;
  }
  return scan.result(header, source.size);
}

// ------------------------------------------------------------------------------------ turns --

/** A turn's place in a recording, as the package's manifest holds it (`GhostTurn`). */
export interface TurnRange {
  /** Chunk time of the turn's KEYFRAME. */
  startUs: number;
  /** Chunk time at which the turn ended: the next turn's `startUs`, or the last chunk's time. */
  endUs: number;
}

export interface TurnChunks {
  /** The recording's one HELLO: what a replay sends first on a new connection. */
  hello: CastrecChunk;
  /** The turn's chunks in order: its KEYFRAME, then its FRAMEs. Never a BYE. */
  chunks: CastrecChunk[];
}

/**
 * The chunks of one turn: from the KEYFRAME whose chunk time is `startUs`, up to the next turn. A chunk at `endUs`
 * belongs to this turn unless it is a KEYFRAME (the next turn's first chunk); nothing later than `endUs` does, and a
 * BYE ends the turn wherever it stands (a replay never sends the player's goodbye). Throws `CastrecError` when the
 * recording has no HELLO or no KEYFRAME at `startUs`.
 */
export function turnChunks(index: CastrecIndex, range: TurnRange): TurnChunks {
  const hello = index.chunks[0];
  if (!hello || hello.type !== MSG_HELLO) throw new CastrecError("The recording does not start with the player's HELLO.");
  const first = index.chunks.findIndex((c) => c.type === MSG_KEYFRAME && c.timeUs === range.startUs);
  if (first < 0) throw new CastrecError(`The recording has no full picture (keyframe) at ${clock(range.startUs)}, where this turn should start.`);
  const chunks: CastrecChunk[] = [];
  for (let i = first; i < index.chunks.length; i++) {
    const c = index.chunks[i]!;
    if (i > first && (c.timeUs > range.endUs || c.type === MSG_BYE || (c.type === MSG_KEYFRAME && c.timeUs >= range.endUs))) break;
    chunks.push(c);
  }
  return { hello, chunks };
}

/** A chunk with its message's bytes. */
export interface LoadedChunk extends CastrecChunk {
  /** The framed message, as it goes on the wire. */
  bytes: Buffer;
}

export interface LoadedTurn {
  hello: LoadedChunk;
  chunks: LoadedChunk[];
}

/** Reads the turns of one indexed recording from wherever it lies. */
export class CastrecTurnReader {
  constructor(
    readonly index: CastrecIndex,
    private readonly source: RandomAccessReader,
  ) {}

  /** Which chunks a turn is (`turnChunks`); nothing is read. */
  select(range: TurnRange): TurnChunks {
    return turnChunks(this.index, range);
  }

  /** One chunk's message. */
  async read(chunk: CastrecChunk): Promise<Buffer> {
    const bytes = await this.source.read(chunk.offset, chunk.length);
    if (bytes.length !== chunk.length) throw new CastrecError('The recording could not be read to its end.');
    return bytes;
  }

  /** The HELLO, then the turn's chunks in order, read a block (4 MiB unless said) at a time: a turn of any length in bounded memory. */
  async *messages(range: TurnRange, blockBytes = TURN_BLOCK_BYTES): AsyncGenerator<LoadedChunk> {
    const { hello, chunks } = this.select(range);
    yield { ...hello, bytes: await this.read(hello) };
    for (let i = 0; i < chunks.length; ) {
      // Chunks lie one after another, 12 bytes apart: as many as fit a block come in one read.
      const from = chunks[i]!;
      let j = i + 1;
      while (j < chunks.length && chunks[j]!.offset + chunks[j]!.length - from.offset <= blockBytes) j++;
      const last = chunks[j - 1]!;
      const block = await this.source.read(from.offset, last.offset + last.length - from.offset);
      if (block.length !== last.offset + last.length - from.offset) throw new CastrecError('The recording could not be read to its end.');
      for (; i < j; i++) {
        const c = chunks[i]!;
        yield { ...c, bytes: block.subarray(c.offset - from.offset, c.offset - from.offset + c.length) };
      }
    }
  }

  /** A whole turn in memory, in one read: what a replay holds before it says it is ready (design §5.4). */
  async load(range: TurnRange): Promise<LoadedTurn> {
    const out: LoadedChunk[] = [];
    for await (const c of this.messages(range, Number.MAX_SAFE_INTEGER)) out.push(c);
    const hello = out.shift();
    if (!hello) throw new CastrecError("The recording does not start with the player's HELLO.");
    return { hello, chunks: out };
  }
}
