import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileReader, memoryReader, type RandomAccessReader } from './bytes.js';
import {
  buildCastrecHeader,
  CastrecError,
  CastrecTurnReader,
  CastrecWriter,
  FdCastrecSink,
  indexCastrec,
  indexCastrecFrom,
  MemoryCastrecSink,
  readCastrecHeader,
  turnChunks,
  type CastrecInfo,
} from './castrec.js';
import { ByteWriter, frameMessage, MSG_BYE, MSG_FRAME, MSG_HELLO, MSG_KEYFRAME } from './stream-wire.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const FIXTURE = repo('fixtures/ghost/nudge-test.castrec');
const fixture = (): Buffer => readFileSync(FIXTURE);

const INFO: CastrecInfo = { protocol: 1, partCount: 1175, hash: '0123456789abcdef', tableFile: 'Jäws (Original 2026).vpx', build: '10.8.0.9999.castcade-9e78aef' };
const START_MS = Date.UTC(2026, 10, 16, 17, 12, 34, 478);
/** The same moment as a FILETIME: 100 ns units since 1601. */
const START = (BigInt(START_MS) + 11_644_473_600_000n) * 10_000n;

const hello = (): Buffer => frameMessage(MSG_HELLO, Buffer.from('CCST-not-read-here'));
const state = (type: number, stamp: number, seq: number, size = 40): Buffer => frameMessage(type, new ByteWriter().u64(stamp).u32(seq).raw(Buffer.alloc(size, seq & 0xff)).bytes());

/** A recording of two turns as the companion's recorder stitches one: a KEYFRAME at each turn's start, the second at the time of the frame before it. */
function twoTurns(end?: Buffer): { bytes: Buffer; written: Array<[number, Buffer]> } {
  const written: Array<[number, Buffer]> = [
    [0, hello()],
    [0, state(MSG_KEYFRAME, 5000, 0)],
    [100, state(MSG_FRAME, 5100, 1)],
    [200, state(MSG_FRAME, 5200, 2)],
    [300, state(MSG_FRAME, 5300, 3)],
    [300, state(MSG_KEYFRAME, 5300, 3, 900)],
    [400, state(MSG_FRAME, 5400, 4)],
    [500, state(MSG_FRAME, 5500, 5)],
  ];
  if (end) written.push([500, end]);
  const sink = new MemoryCastrecSink();
  const writer = new CastrecWriter(sink, INFO, { startFileTime: START });
  for (const [t, m] of written) writer.write(t, m);
  writer.close();
  return { bytes: sink.bytes(), written };
}

describe('CastrecWriter', () => {
  it('write then read: the header, every chunk where and when it was written, and the close that fills duration and count', () => {
    const sink = new MemoryCastrecSink();
    const writer = new CastrecWriter(sink, INFO, { now: () => START_MS });
    expect(sink.bytes().length).toBe(0); // nothing before the first chunk
    const messages = [hello(), state(MSG_KEYFRAME, 9_000_000, 0, 5000), state(MSG_FRAME, 9_006_500, 1), state(MSG_FRAME, 9_013_000, 2)];
    const times = [0, 0, 6500, 13_000];
    messages.forEach((m, i) => writer.write(times[i]!, m));

    // Still open: a reader gets every chunk although the header says 0 and 0.
    const unclosed = sink.bytes();
    expect(readCastrecHeader(unclosed)).toMatchObject({ durationUs: 0, chunkCount: 0, closed: false });
    expect(indexCastrec(unclosed).chunks.map((c) => c.timeUs)).toEqual(times);
    expect(indexCastrec(unclosed).durationUs).toBe(13_000);

    writer.close();
    writer.close(); // safe twice
    const bytes = sink.bytes();
    expect(bytes.length).toBe(unclosed.length);
    expect(bytes.length).toBe(writer.fileBytes);
    expect(writer.chunks).toBe(4);
    expect(writer.durationUs).toBe(13_000);

    const header = readCastrecHeader(bytes);
    expect(header).toEqual({ format: 1, headerSize: 48 + 2 + Buffer.byteLength(INFO.tableFile) + 2 + INFO.build.length, startFileTime: START, startMs: START_MS, durationUs: 13_000, chunkCount: 4, closed: true, ...INFO });
    expect(bytes.subarray(0, 8).toString('latin1')).toBe('CCSTREC\x1a');
    expect(bytes.readUInt16LE(14)).toBe(0); // reserved

    const index = indexCastrec(bytes);
    expect(index.problem).toBeNull();
    expect(index.endOffset).toBe(bytes.length);
    expect(index.chunks.map((c) => [c.index, c.timeUs, c.length, c.type, c.flags])).toEqual(messages.map((m, i) => [i, times[i], m.length, m[4], 0]));
    let at = header.headerSize;
    index.chunks.forEach((c, i) => {
      expect(c.offset).toBe(at + 12);
      expect(bytes.subarray(c.offset, c.offset + c.length)).toEqual(messages[i]);
      at += 12 + c.length;
    });
  });

  it('a writer closed with no chunk leaves the sink empty; a write after the close, and bytes that are no message, throw', () => {
    const sink = new MemoryCastrecSink();
    const writer = new CastrecWriter(sink, INFO);
    writer.close();
    expect(sink.bytes().length).toBe(0);
    expect(() => writer.write(0, hello())).toThrow(/closed/);

    const open = new CastrecWriter(new MemoryCastrecSink(), INFO);
    const bad: Array<[number, Buffer]> = [
      [0, Buffer.from([1, 2, 3])],
      [0, hello().subarray(0, 10)], // its length field says more
      [0, frameMessage(9)], // no such type
      [-1, hello()],
      [1.5, hello()],
      [Number.NaN, hello()],
    ];
    for (const [t, m] of bad) expect(() => open.write(t, m)).toThrow(RangeError);
    expect(open.chunks).toBe(0);
  });

  it('a chunk time that goes back is written as the time before it, so the file stays one a reader takes', () => {
    const sink = new MemoryCastrecSink();
    const writer = new CastrecWriter(sink, INFO, { startFileTime: START });
    writer.write(0, hello());
    writer.write(1000, state(MSG_KEYFRAME, 1, 0));
    writer.write(900, state(MSG_FRAME, 2, 1));
    writer.write(1100, state(MSG_FRAME, 3, 2));
    writer.close();
    expect(writer.timesHeld).toBe(1);
    const index = indexCastrec(sink.bytes());
    expect(index.problem).toBeNull();
    expect(index.chunks.map((c) => c.timeUs)).toEqual([0, 1000, 1000, 1100]);
  });

  it('header strings are UTF-8 and cut at 4096 bytes', () => {
    const header = readCastrecHeader(buildCastrecHeader({ ...INFO, tableFile: 'x'.repeat(5000), build: 'ü'.repeat(10) }, START));
    expect(header.tableFile).toBe('x'.repeat(4096));
    expect(header.build).toBe('ü'.repeat(10));
    expect(header.headerSize).toBe(48 + 2 + 4096 + 2 + 20);
    expect(() => buildCastrecHeader({ ...INFO, hash: 'nope' }, START)).toThrow(/16 hex digits/);
  });

  describe('on a file', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'castcade-castrec-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('FdCastrecSink writes the same bytes as the sink in memory, the patched header included', async () => {
      const { bytes, written } = twoTurns();
      const path = join(dir, 'game.castrec');
      const fd = openSync(path, 'w');
      const writer = new CastrecWriter(new FdCastrecSink(fd), INFO, { startFileTime: START });
      for (const [t, m] of written) writer.write(t, m);
      writer.close();
      closeSync(fd);
      expect(readFileSync(path)).toEqual(bytes);

      // And the index through a file handle is the index of the bytes.
      const handle = await open(path, 'r');
      try {
        expect(await indexCastrecFrom(fileReader(handle, (await handle.stat()).size))).toEqual(indexCastrec(bytes));
      } finally {
        await handle.close();
      }
    });
  });
});

describe('reading', () => {
  it('the fixture: a closed recording of 551 chunks, HELLO, KEYFRAME, then FRAMEs', () => {
    const bytes = fixture();
    const index = indexCastrec(bytes);
    expect(index.header).toMatchObject({ format: 1, headerSize: 101, protocol: 1, partCount: 111, hash: 'eea0345faf4f08de', tableFile: 'Nudge Test and Calibration.vpx', build: '10.8.0.9999.unknown', closed: true, chunkCount: 551, durationUs: 3_561_408 });
    expect(new Date(index.header.startMs).toISOString().slice(0, 10)).toBe('2026-11-16');
    expect(index.problem).toBeNull();
    expect(index.chunks).toHaveLength(551);
    expect(index.durationUs).toBe(3_561_408);
    expect(index.fileBytes).toBe(bytes.length);
    expect(index.endOffset).toBe(bytes.length);
    expect(index.chunks.slice(0, 3).map((c) => [c.type, c.timeUs])).toEqual([[MSG_HELLO, 0], [MSG_KEYFRAME, 21], [MSG_FRAME, 2322]]);
    expect(index.chunks.slice(2).every((c) => c.type === MSG_FRAME)).toBe(true);
    expect(index.chunks.every((c, i) => i === 0 || c.timeUs >= index.chunks[i - 1]!.timeUs)).toBe(true);
  });

  it('a header whose duration and count are 0 (the recorder never closed): every chunk is still read', () => {
    const bytes = fixture();
    const closed = indexCastrec(bytes);
    bytes.fill(0, 24, 36);
    const header = readCastrecHeader(bytes);
    expect(header).toMatchObject({ durationUs: 0, chunkCount: 0, closed: false });
    const index = indexCastrec(bytes);
    expect(index.chunks).toEqual(closed.chunks);
    expect(index.durationUs).toBe(3_561_408);
    expect(index.problem).toBeNull();
  });

  it('a file cut off anywhere inside a chunk stops cleanly at the last whole one', async () => {
    const bytes = fixture();
    const whole = indexCastrec(bytes);
    const tenth = whole.chunks[10]!;
    const cuts: Array<[string, number, number]> = [
      ['inside a message', tenth.offset + 20, 10],
      ['one byte short of a message', tenth.offset + tenth.length - 1, 10],
      ["inside a chunk's time and size", tenth.offset - 5, 10],
      ['after the time and size, before the type and flags', tenth.offset + 3, 10],
      ['exactly between two chunks', tenth.offset + tenth.length, 11],
      ['inside the HELLO', whole.chunks[0]!.offset + 10, 0],
    ];
    for (const [what, at, chunks] of cuts) {
      const cut = bytes.subarray(0, at);
      const index = indexCastrec(cut);
      expect(index.chunks, what).toEqual(whole.chunks.slice(0, chunks));
      expect(index.endOffset, what).toBe(chunks === 0 ? whole.header.headerSize : whole.chunks[chunks - 1]!.offset + whole.chunks[chunks - 1]!.length);
      if (at === index.endOffset) expect(index.problem, what).toBeNull();
      else expect(index.problem, what).toMatch(/cut off/);
      expect(await indexCastrecFrom(memoryReader(cut)), what).toEqual(index);
    }
    // A file that ends with its header holds no messages, and says so.
    expect(indexCastrec(bytes.subarray(0, whole.header.headerSize))).toMatchObject({ chunks: [], problem: 'The recording holds no messages.' });
  });

  it('what is not a recording throws, in words a person can read', () => {
    const bytes = fixture();
    const not: Array<[string, Buffer, RegExp]> = [
      ['an empty file', Buffer.alloc(0), /empty/],
      ['another kind of file', Buffer.from('PK\x03\x04 this is a zip, or anything else at all'), /not a Castcade recording/],
      ['a few bytes', bytes.subarray(0, 6), /not a Castcade recording/],
      ['cut inside the fixed header', bytes.subarray(0, 40), /cut off inside its header/],
      ['cut inside the table name', bytes.subarray(0, 60), /cut off inside its header/],
      ['a later format', Buffer.concat([bytes.subarray(0, 8), Buffer.from([2, 0]), bytes.subarray(10)]), /format 2/],
      ['a header size before the end of its strings', Buffer.concat([bytes.subarray(0, 10), Buffer.from([50, 0]), bytes.subarray(12)]), /damaged/],
    ];
    for (const [what, file, error] of not) {
      expect(() => indexCastrec(file), what).toThrow(CastrecError);
      expect(() => indexCastrec(file), what).toThrow(error);
    }
  });

  it('damage inside the chunks ends the readable part there: a first message that is not the HELLO, a length that disagrees, a time that goes back', () => {
    const bytes = fixture();
    const whole = indexCastrec(bytes);
    const second = whole.chunks[1]!;
    const fifth = whole.chunks[5]!;

    const notHello = Buffer.from(bytes);
    notHello[whole.chunks[0]!.offset + 4] = MSG_FRAME;
    expect(indexCastrec(notHello)).toMatchObject({ chunks: [], problem: expect.stringMatching(/does not start with the player's HELLO/) });

    const firstDamaged = Buffer.from(bytes);
    firstDamaged[whole.chunks[0]!.offset + 4] = 77; // no such message type
    expect(indexCastrec(firstDamaged)).toMatchObject({ chunks: [], problem: expect.stringMatching(/first message is damaged/) });

    const badLength = Buffer.from(bytes);
    badLength.writeUInt32LE(second.length + 9, second.offset); // the message's own length field
    expect(indexCastrec(badLength)).toMatchObject({ chunks: [whole.chunks[0]], problem: 'The recording is damaged after 0:00 (message 2).' });

    const backwards = Buffer.from(bytes);
    backwards.writeBigUInt64LE(1n, fifth.offset - 12); // earlier than the chunk before it
    const index = indexCastrec(backwards);
    expect(index.chunks).toEqual(whole.chunks.slice(0, 5));
    expect(index.problem).toMatch(/damaged after 0:00 \(message 6\)/);
    expect(index.endOffset).toBe(fifth.offset - 12);
  });

  it('a file far larger than the reading window is indexed in a few bounded reads, never whole', async () => {
    const sink = new MemoryCastrecSink();
    const writer = new CastrecWriter(sink, INFO, { startFileTime: START });
    writer.write(0, hello());
    writer.write(0, state(MSG_KEYFRAME, 1, 0, 2_000_000)); // one message larger than a window
    for (let i = 1; i <= 4000; i++) writer.write(i * 6500, state(MSG_FRAME, 1 + i * 6500, i, 300 + (i % 700)));
    writer.close();
    const bytes = sink.bytes();
    expect(bytes.length).toBeGreaterThan(4 * 1024 * 1024);

    const reads: number[] = [];
    const inner = memoryReader(bytes);
    const counting: RandomAccessReader = {
      size: inner.size,
      read: (offset, length) => {
        reads.push(length);
        return inner.read(offset, length);
      },
    };
    const index = await indexCastrecFrom(counting);
    expect(index).toEqual(indexCastrec(bytes));
    expect(index.chunks).toHaveLength(4002);
    expect(Math.max(...reads)).toBeLessThanOrEqual(1024 * 1024);
    expect(reads.length).toBeLessThan(12);
  });
});

describe('turns', () => {
  it('a turn is its KEYFRAME and what follows up to the next turn; a frame at the end time is in, the next KEYFRAME is not', () => {
    const { bytes } = twoTurns();
    const index = indexCastrec(bytes);
    const first = turnChunks(index, { startUs: 0, endUs: 300 });
    expect(first.hello.index).toBe(0);
    expect(first.chunks.map((c) => [c.index, c.type, c.timeUs])).toEqual([[1, MSG_KEYFRAME, 0], [2, MSG_FRAME, 100], [3, MSG_FRAME, 200], [4, MSG_FRAME, 300]]);
    const second = turnChunks(index, { startUs: 300, endUs: 500 });
    expect(second.hello.index).toBe(0);
    expect(second.chunks.map((c) => [c.index, c.type, c.timeUs])).toEqual([[5, MSG_KEYFRAME, 300], [6, MSG_FRAME, 400], [7, MSG_FRAME, 500]]);
    // A turn cut short of its frames (a skip point) takes only what lies up to its end.
    expect(turnChunks(index, { startUs: 300, endUs: 450 }).chunks.map((c) => c.index)).toEqual([5, 6]);
  });

  it("the player's goodbye is never part of a turn; a turn with no KEYFRAME at its start is refused in words", () => {
    const index = indexCastrec(twoTurns(frameMessage(MSG_BYE)).bytes);
    expect(index.chunks[8]?.type).toBe(MSG_BYE);
    expect(turnChunks(index, { startUs: 300, endUs: 500 }).chunks.map((c) => c.index)).toEqual([5, 6, 7]);
    expect(() => turnChunks(index, { startUs: 100, endUs: 300 })).toThrow(CastrecError); // a FRAME is there, no KEYFRAME
    expect(() => turnChunks(index, { startUs: 250, endUs: 300 })).toThrow(/no full picture \(keyframe\) at 0:00/);
    expect(() => turnChunks({ ...index, chunks: [] }, { startUs: 0, endUs: 300 })).toThrow(/HELLO/);
  });

  it('CastrecTurnReader: the HELLO first, then the turn, with the bytes that were written; the same in blocks of any size', async () => {
    const { bytes, written } = twoTurns();
    const reader = new CastrecTurnReader(indexCastrec(bytes), memoryReader(bytes));
    const turn = await reader.load({ startUs: 300, endUs: 500 });
    expect(turn.hello.bytes).toEqual(written[0]![1]);
    expect(turn.chunks.map((c) => c.bytes)).toEqual(written.slice(5).map(([, m]) => m));
    expect(turn.chunks.map((c) => c.timeUs)).toEqual([300, 400, 500]);
    expect(await reader.read(reader.index.chunks[2]!)).toEqual(written[2]![1]);

    for (const block of [1, 60, 1000, 1 << 20]) {
      const got: Buffer[] = [];
      for await (const c of reader.messages({ startUs: 0, endUs: 300 }, block)) got.push(c.bytes);
      expect(got, `blocks of ${block}`).toEqual(written.slice(0, 5).map(([, m]) => m));
    }
  });

  it('the fixture as one turn, read in place through a file handle', async () => {
    const bytes = fixture();
    const handle = await open(FIXTURE, 'r');
    try {
      const source = fileReader(handle, (await handle.stat()).size);
      const index = await indexCastrecFrom(source);
      expect(index).toEqual(indexCastrec(bytes));
      const turn = await new CastrecTurnReader(index, source).load({ startUs: 21, endUs: index.durationUs });
      expect(turn.hello.type).toBe(MSG_HELLO);
      expect(turn.chunks).toHaveLength(550);
      expect(turn.chunks[0]?.type).toBe(MSG_KEYFRAME);
      expect(turn.chunks.every((c) => c.bytes.equals(bytes.subarray(c.offset, c.offset + c.length)))).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('a recording that got shorter under the reader is an error, not a short turn', async () => {
    const { bytes } = twoTurns();
    const index = indexCastrec(bytes);
    const reader = new CastrecTurnReader(index, memoryReader(bytes.subarray(0, index.chunks[6]!.offset + 3)));
    await expect(reader.load({ startUs: 300, endUs: 500 })).rejects.toThrow(CastrecError);
    await expect(reader.read(index.chunks[7]!)).rejects.toThrow(/could not be read/);
  });
});
