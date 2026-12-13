import { describe, expect, it } from 'vitest';
import { CastrecWriter, indexCastrec, MemoryCastrecSink, turnChunks } from './castrec.js';
import { StreamStitcher, type RecorderAction, type RecorderEnd, type StitcherOptions } from './recorder.js';
import {
  buildHello,
  ByteWriter,
  frameMessage,
  HELLO_PHYSICS_STAMPS,
  MSG_BYE,
  MSG_FRAME,
  MSG_HELLO,
  MSG_KEYFRAME,
  parseMessage,
  peekStampSeq,
  ROLE_PLAY,
  ROLE_WATCH,
  type HelloInput,
  type StreamHello,
  type WireMessage,
} from './stream-wire.js';

const PARTS = 1175;
const HASH = '0123456789abcdef';
/** The player's clock when the tests' frame 0 would have been sent, and the time between two frames. */
const STAMP0 = 7_000_000_000;
const STEP = 7_000;
const stampOf = (seq: number): number => STAMP0 + seq * STEP;

function wire(bytes: Buffer): WireMessage {
  const m = parseMessage(bytes);
  if (!m) throw new Error('not a framed message');
  return m;
}
const hello = (over: Partial<HelloInput> = {}): WireMessage =>
  wire(frameMessage(MSG_HELLO, buildHello({ role: ROLE_PLAY, partCount: PARTS, hash: HASH, tableFile: 'Table.vpx', build: '10.8.0.1-castcade', features: HELLO_PHYSICS_STAMPS, ...over })));
const state = (type: number, seq: number, stamp: number, size: number): WireMessage => wire(frameMessage(type, new ByteWriter().u64(stamp).u32(seq).raw(Buffer.alloc(size, seq & 0xff)).bytes()));
const frame = (seq: number, stamp = stampOf(seq), size = 24): WireMessage => state(MSG_FRAME, seq, stamp, size);
/** A KEYFRAME made after frame `seq` was sent: its stamp is a little past that frame's. */
const keyframe = (seq: number, stamp = stampOf(seq) + 1_000, size = 200): WireMessage => state(MSG_KEYFRAME, seq, stamp, size);
const bye = (): WireMessage => wire(frameMessage(MSG_BYE));

interface Written {
  timeUs: number;
  type: number;
  seq: number;
  stamp: number;
  bytes: Buffer;
}

/** A stitcher with everything it asks for written down. Time moves 100 µs with every call unless said. */
class Rig {
  readonly s: StreamStitcher;
  now = 1_000_000;
  readonly opens: number[] = [];
  readonly closes: number[] = [];
  readonly chunks: Written[] = [];
  readonly turns: { request: number; startUs: number }[] = [];
  readonly failed: { request: number; reason: string; cancelled: boolean }[] = [];
  readonly problems: string[] = [];
  helloSeen: { hello: StreamHello; usedArrivalTime: boolean } | null = null;
  started = false;
  ended: { how: RecorderEnd; reason: string | null } | null = null;
  private nextRequest = 0;

  constructor(opts: Partial<StitcherOptions> = {}) {
    this.s = new StreamStitcher({ partCount: PARTS, hash: HASH, ...opts });
  }

  take(actions: RecorderAction[]): RecorderAction[] {
    for (const a of actions) {
      if (this.ended) throw new Error(`an action after the end: ${a.do}`);
      if (a.do === 'open') this.opens.push(a.conn);
      else if (a.do === 'close') this.closes.push(a.conn);
      else if (a.do === 'hello') this.helloSeen = { hello: a.hello, usedArrivalTime: a.usedArrivalTime };
      else if (a.do === 'chunk') {
        const m = wire(a.bytes);
        const at = peekStampSeq(m);
        this.chunks.push({ timeUs: a.timeUs, type: m.type, seq: at?.seq ?? -1, stamp: at?.stamp ?? -1, bytes: a.bytes });
      } else if (a.do === 'started') this.started = true;
      else if (a.do === 'turn') this.turns.push({ request: a.request, startUs: a.startUs });
      else if (a.do === 'turn_failed') this.failed.push({ request: a.request, reason: a.reason, cancelled: a.cancelled });
      else if (a.do === 'problem') this.problems.push(a.text);
      else this.ended = { how: a.how, reason: a.reason };
    }
    return actions;
  }

  start(): void {
    this.take(this.s.start(this.now));
  }
  msg(conn: number, ...messages: WireMessage[]): void {
    for (const m of messages) this.take(this.s.message(conn, m, (this.now += 100)));
  }
  closed(conn: number, reason: string | null = null): void {
    this.take(this.s.closed(conn, reason, (this.now += 100)));
  }
  boundary(): number {
    const request = this.nextRequest++;
    this.take(this.s.turnBoundary(request, (this.now += 100)));
    return request;
  }
  tick(passUs = 100): void {
    this.take(this.s.tick((this.now += passUs)));
  }
  stop(): void {
    this.take(this.s.stop((this.now += 100)));
  }

  /** A recording under way: connection 0 answered with a KEYFRAME after frame `s0` and delivered `frames` frames. */
  begin(s0 = 0, frames = 2): this {
    this.start();
    this.msg(0, hello(), keyframe(s0));
    for (let i = 1; i <= frames; i++) this.msg(0, frame(s0 + i));
    return this;
  }

  /** The file in one line: `H`, `K<seq>` for a KEYFRAME, the bare `seq` for a FRAME. */
  line(): string {
    return this.chunks.map((c) => (c.type === MSG_HELLO ? 'H' : c.type === MSG_KEYFRAME ? `K${c.seq}` : c.type === MSG_BYE ? 'BYE' : String(c.seq))).join(' ');
  }

  /** The chunks as a `.castrec` in memory, written by the real writer, which must not have to hold a time back. */
  castrec(): Buffer {
    const sink = new MemoryCastrecSink();
    const w = new CastrecWriter(sink, { protocol: 1, partCount: PARTS, hash: HASH, tableFile: 'Table.vpx', build: 'b' });
    for (const c of this.chunks) w.write(c.timeUs, c.bytes);
    w.close();
    expect(w.timesHeld).toBe(0);
    return sink.bytes();
  }
}

describe('StreamStitcher: one connection', () => {
  it('opens a connection and writes the HELLO, the KEYFRAME at time 0 and every FRAME at stamp − first stamp', () => {
    const r = new Rig();
    r.start();
    expect(r.opens).toEqual([0]);
    r.msg(0, hello());
    expect(r.chunks).toEqual([]); // nothing reaches the file before the first KEYFRAME
    r.msg(0, keyframe(40));
    expect(r.started).toBe(true);
    expect(r.helloSeen?.usedArrivalTime).toBe(false);
    expect(r.helloSeen?.hello.build).toBe('10.8.0.1-castcade');
    r.msg(0, frame(41), frame(42), frame(43));
    expect(r.line()).toBe('H K40 41 42 43');
    const k = stampOf(40) + 1_000;
    expect(r.chunks.map((c) => c.timeUs)).toEqual([0, 0, stampOf(41) - k, stampOf(42) - k, stampOf(43) - k]);
    expect(r.s.stats()).toMatchObject({ chunks: 5, frames: 3, keyframes: 1, turns: [0], repairs: 0, lostFrames: 0, timesHeld: 0, maxGapUs: STEP, usedArrivalTime: false });
    expect(r.problems).toEqual([]);
  });

  it('a stamp that goes back is written as the time before it and counted', () => {
    const r = new Rig().begin(0, 2);
    r.msg(0, frame(3, stampOf(2) - 50), frame(4));
    const times = r.chunks.map((c) => c.timeUs);
    expect(times[4]).toBe(times[3]);
    expect(times[5]).toBe(stampOf(4) - (stampOf(0) + 1_000));
    expect(r.s.stats().timesHeld).toBe(1);
    r.castrec();
  });

  it('a HELLO without the physics-stamp bit: chunk times are arrival times, and the result says so', () => {
    const r = new Rig();
    r.start();
    r.msg(0, hello({ features: null }), keyframe(0, 999_999_999));
    const t0 = r.now;
    r.now += 4_900;
    r.msg(0, frame(1, 5)); // a stamp that would be far in the past
    r.now += 6_900;
    r.msg(0, frame(2, 6));
    expect(r.helloSeen?.usedArrivalTime).toBe(true);
    expect(r.chunks.map((c) => c.timeUs)).toEqual([0, 0, 5_000, 12_000]);
    expect(r.now - t0).toBe(12_000);
    expect(r.s.stats().usedArrivalTime).toBe(true);
  });

  it.each([
    ['another table', hello({ partCount: PARTS + 1 }), /another table/],
    ['another hash', hello({ hash: 'ffffffffffffffff' }), /another table/],
    ['a watcher', hello({ role: ROLE_WATCH }), /not a table that is being played/],
    ['another protocol', hello({ version: 2 }), /version 2 of the stream/],
    ['not a HELLO', wire(frameMessage(MSG_HELLO, Buffer.from('nope'))), /not a greeting/],
  ])('the first connection answers as %s: the recording fails in plain words and nothing is written', (_name, first, reason) => {
    const r = new Rig();
    r.start();
    const request = r.boundary(); // asked before anything came
    r.msg(0, first);
    expect(r.ended?.how).toBe('failed');
    expect(r.ended?.reason).toMatch(reason);
    expect(r.closes).toEqual([0]);
    expect(r.chunks).toEqual([]);
    expect(r.failed).toEqual([{ request, reason: r.ended?.reason, cancelled: false }]);
  });

  it('the first connection cannot be made, or stays silent: the recording fails', () => {
    const refused = new Rig();
    refused.start();
    refused.closed(0, 'connect ECONNREFUSED 127.0.0.1:1');
    expect(refused.ended).toEqual({ how: 'failed', reason: "The table's stream could not be opened: connect ECONNREFUSED 127.0.0.1:1." });

    const silent = new Rig({ answerTimeoutUs: 1_000_000 });
    silent.start();
    silent.msg(0, hello());
    silent.tick(999_000);
    expect(silent.ended).toBeNull();
    silent.tick(1_000);
    expect(silent.ended?.reason).toMatch(/did not answer a new connection within 1 s/);
    expect(silent.closes).toEqual([0]);
  });

  it('a frame before the KEYFRAME, or a frame that cannot be read, ends that connection', () => {
    const early = new Rig();
    early.start();
    early.msg(0, hello(), frame(1));
    expect(early.ended?.reason).toMatch(/a frame before a full picture/);

    const r = new Rig({ maxRepairs: 0 }).begin();
    r.msg(0, wire(frameMessage(MSG_FRAME, Buffer.from([1, 2, 3]))));
    expect(r.closes).toEqual([0]);
    expect(r.ended?.how).toBe('failed'); // no repair allowed in this rig
  });

  it('a BYE ends the recording and is never written', () => {
    const r = new Rig().begin(0, 2);
    r.msg(0, bye());
    expect(r.ended).toEqual({ how: 'bye', reason: null });
    expect(r.line()).toBe('H K0 1 2');
    expect(r.take(r.s.message(0, frame(3), r.now))).toEqual([]);
    expect(r.s.turnBoundary(9, r.now)).toEqual([{ do: 'turn_failed', request: 9, reason: 'The recording has ended.', cancelled: true }]);
  });

  it('stop closes the connection; a stop before anything came writes nothing', () => {
    const r = new Rig().begin(0, 1);
    r.stop();
    expect(r.ended).toEqual({ how: 'stopped', reason: null });
    expect(r.closes).toEqual([0]);
    expect(r.s.stop(r.now)).toEqual([]);

    const none = new Rig();
    none.stop();
    expect(none.ended?.how).toBe('stopped');
    expect(none.opens).toEqual([]);
  });
});

describe('StreamStitcher: a turn boundary', () => {
  it("the old connection's last frames come after the KEYFRAME, and the new one's first before them: the file is in order", () => {
    const r = new Rig().begin(0, 2);
    const request = r.boundary();
    expect(r.opens).toEqual([0, 1]);
    r.msg(0, frame(3)); // held: a new connection is being opened
    expect(r.line()).toBe('H K0 1 2');
    r.msg(1, hello(), keyframe(5), frame(6), frame(7)); // S = 5; the old connection has only delivered 3
    expect(r.line()).toBe('H K0 1 2');
    expect(r.closes).toEqual([]);
    r.msg(0, frame(4));
    expect(r.turns).toEqual([]);
    r.msg(0, frame(5));
    expect(r.line()).toBe('H K0 1 2 3 4 5 K5 6 7');
    expect(r.closes).toEqual([0]);
    const k5 = r.chunks.find((c) => c.type === MSG_KEYFRAME && c.seq === 5)!;
    expect(r.turns).toEqual([{ request, startUs: k5.timeUs }]);
    expect(k5.timeUs).toBe(stampOf(5) + 1_000 - (stampOf(0) + 1_000));
    r.msg(0, frame(6), frame(7), frame(8)); // the old connection, until its close is felt: not wanted
    r.msg(1, frame(8), frame(9));
    expect(r.line()).toBe('H K0 1 2 3 4 5 K5 6 7 8 9');
    expect(r.s.stats()).toMatchObject({ turns: [0, k5.timeUs], repairs: 0, lostFrames: 0, heldBytes: 0, seqBreaks: 0 });
    expect(r.problems).toEqual([]);

    const index = indexCastrec(r.castrec());
    const end = index.durationUs;
    expect(turnChunks(index, { startUs: 0, endUs: k5.timeUs }).chunks.map((c) => c.index)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(turnChunks(index, { startUs: k5.timeUs, endUs: end }).chunks.map((c) => c.index)).toEqual([7, 8, 9, 10, 11]);
  });

  it('frames past S came on the old connection before the KEYFRAME: they are dropped, the new connection gives them', () => {
    const r = new Rig().begin(0, 2);
    r.boundary();
    r.msg(0, frame(3), frame(4), frame(5), frame(6));
    r.msg(1, hello(), keyframe(4));
    expect(r.line()).toBe('H K0 1 2 3 4 K4');
    r.msg(1, frame(5), frame(6), frame(7));
    r.msg(0, frame(7));
    expect(r.line()).toBe('H K0 1 2 3 4 K4 5 6 7');
    r.castrec();
  });

  // Seen on the real fork (ghost-record-harness, 2026-12-12; builds castcade-df9d3bd, 9e78aef and the handoff build).
  // A KEYFRAME and the FRAME after it are made in one tick of the render thread and carry the same stamp; the stamp is
  // read through two counters, once for each message, and at one to five joins in thirteen the FRAME's is the
  // microsecond before the KEYFRAME's.
  it('the FRAME after a KEYFRAME carries its stamp, or one a microsecond before it: the turn still starts at the KEYFRAME', () => {
    const r = new Rig().begin(0, 2);
    const first = r.boundary();
    const k2 = stampOf(2) + 15_000;
    r.msg(1, hello(), keyframe(2, k2), frame(3, k2), frame(4, k2 + 16_000)); // the same stamp: nothing is held
    expect(r.s.stats().timesHeld).toBe(0);
    const second = r.boundary();
    const k4 = k2 + 16_000 + 15_001;
    r.msg(2, hello(), keyframe(4, k4), frame(5, k4 - 1), frame(6, k4 + 16_000)); // a microsecond before its KEYFRAME
    expect(r.line()).toBe('H K0 1 2 K2 3 4 K4 5 6');
    const origin = stampOf(0) + 1_000;
    expect(r.turns).toEqual([
      { request: first, startUs: k2 - origin },
      { request: second, startUs: k4 - origin },
    ]);
    const times = r.chunks.map((c) => c.timeUs);
    expect(times.slice(4)).toEqual([k2 - origin, k2 - origin, k2 + 16_000 - origin, k4 - origin, k4 - origin, k4 + 16_000 - origin]);
    expect(r.s.stats()).toMatchObject({ timesHeld: 1, seqBreaks: 0, lostFrames: 0 });
    expect(r.problems).toEqual([]);
    const index = indexCastrec(r.castrec());
    expect(turnChunks(index, { startUs: k2 - origin, endUs: k4 - origin }).chunks.map((c) => c.index)).toEqual([4, 5, 6]);
    expect(turnChunks(index, { startUs: k4 - origin, endUs: index.durationUs }).chunks.map((c) => c.index)).toEqual([7, 8, 9]);
  });

  it('a KEYFRAME with the number of the last frame written (nothing in between) is placed at once', () => {
    const r = new Rig().begin(0, 2);
    r.boundary();
    r.msg(1, hello(), keyframe(2));
    expect(r.line()).toBe('H K0 1 2 K2');
    expect(r.turns).toHaveLength(1);
  });

  it('a boundary asked for while another is being made is queued and gets a KEYFRAME of its own', () => {
    const r = new Rig().begin(0, 1);
    const a = r.boundary();
    const b = r.boundary();
    expect(r.opens).toEqual([0, 1]); // one at a time
    r.msg(0, frame(2));
    r.msg(1, hello(), keyframe(2));
    expect(r.opens).toEqual([0, 1, 2]); // the second begins when the first is placed
    expect(r.closes).toEqual([0]);
    r.msg(1, frame(3));
    r.msg(2, hello(), keyframe(4), frame(5));
    r.msg(1, frame(4));
    expect(r.line()).toBe('H K0 1 2 K2 3 4 K4 5');
    expect(r.turns.map((t) => t.request)).toEqual([a, b]);
    expect(r.turns[0]!.startUs).toBeLessThan(r.turns[1]!.startUs);
    expect(r.closes).toEqual([0, 1]);
  });

  it('a boundary asked for before the first KEYFRAME waits for it', () => {
    const r = new Rig();
    r.start();
    const request = r.boundary();
    expect(r.opens).toEqual([0]);
    r.msg(0, hello(), keyframe(0));
    expect(r.opens).toEqual([0, 1]);
    r.msg(1, hello(), keyframe(0, stampOf(0) + 1_500));
    expect(r.line()).toBe('H K0 K0');
    expect(r.turns).toEqual([{ request, startUs: 500 }]);
  });

  it('the new connection never answers: the old one stays, its held frames are written, the boundary fails, the recording goes on', () => {
    const r = new Rig({ answerTimeoutUs: 2_000_000 }).begin(0, 1);
    const request = r.boundary();
    r.msg(0, frame(2), frame(3));
    r.msg(1, hello()); // a HELLO and then nothing
    r.tick(1_900_000);
    expect(r.failed).toEqual([]);
    r.tick(200_000);
    expect(r.closes).toEqual([1]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ request, cancelled: false });
    expect(r.failed[0]!.reason).toMatch(/No full picture .* did not answer a new connection within 2 s/);
    expect(r.line()).toBe('H K0 1 2 3');
    expect(r.ended).toBeNull();
    r.msg(0, frame(4));
    expect(r.line()).toBe('H K0 1 2 3 4');
    // The next boundary is made as any other.
    const next = r.boundary();
    r.msg(2, hello(), keyframe(4));
    expect(r.turns).toEqual([{ request: next, startUs: stampOf(4) - stampOf(0) }]);
    expect(r.s.stats().turns).toHaveLength(2);
  });

  it.each([
    ['is refused', (r: Rig) => r.closed(1, 'connect ECONNREFUSED'), /connect ECONNREFUSED/],
    ['closes before its KEYFRAME', (r: Rig) => (r.msg(1, hello()), r.closed(1)), /closed the new connection/],
    ['is another table', (r: Rig) => r.msg(1, hello({ partCount: 3 })), /another table/],
    ['stamps another way', (r: Rig) => r.msg(1, hello({ features: 0 })), /changed how it times its frames/],
    ['sends a second HELLO', (r: Rig) => r.msg(1, hello(), hello()), /second greeting/],
  ])('the new connection %s: the boundary fails and the old connection goes on', (_name, how, reason) => {
    const r = new Rig().begin(0, 1);
    const request = r.boundary();
    r.msg(0, frame(2));
    how(r);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ request, cancelled: false });
    expect(r.failed[0]!.reason).toMatch(reason);
    r.msg(0, frame(3));
    expect(r.line()).toBe('H K0 1 2 3');
    expect(r.ended).toBeNull();
  });

  it('the old connection dies before the KEYFRAME comes: the new one takes over, the frames in between are counted lost', () => {
    const r = new Rig().begin(0, 2);
    const request = r.boundary();
    r.msg(0, frame(3));
    r.closed(0, 'read ECONNRESET');
    expect(r.ended).toBeNull();
    expect(r.opens).toEqual([0, 1]); // no third connection: the one being opened is the repair
    r.msg(1, hello(), keyframe(6), frame(7));
    expect(r.line()).toBe('H K0 1 2 3 K6 7');
    expect(r.turns).toEqual([{ request, startUs: stampOf(6) - stampOf(0) }]);
    expect(r.s.stats()).toMatchObject({ lostFrames: 3, repairs: 0, connectionsLost: 1 });
    expect(r.problems.join('\n')).toMatch(/3 frames of the game are not in the recording/);
    expect(r.closes).toEqual([]);
    r.castrec();
  });

  it('the old connection does not deliver its last frames in time: it is closed and the KEYFRAME placed', () => {
    const r = new Rig({ tailTimeoutUs: 500_000 }).begin(0, 2);
    const request = r.boundary();
    r.msg(1, hello(), keyframe(5), frame(6));
    r.msg(0, frame(3));
    r.tick(400_000);
    expect(r.turns).toEqual([]);
    r.tick(200_000);
    expect(r.closes).toEqual([0]);
    expect(r.line()).toBe('H K0 1 2 3 K5 6');
    expect(r.turns.map((t) => t.request)).toEqual([request]);
    expect(r.s.stats().lostFrames).toBe(2);
  });

  it('the new connection dies after its KEYFRAME came: the KEYFRAME is used and the old connection goes on', () => {
    const r = new Rig().begin(0, 2);
    const request = r.boundary();
    r.msg(1, hello(), keyframe(4), frame(5));
    r.closed(1, 'read ECONNRESET');
    expect(r.turns).toEqual([]); // the old connection has not delivered 3 and 4 yet
    r.msg(0, frame(3), frame(4), frame(5), frame(6));
    expect(r.line()).toBe('H K0 1 2 3 4 K4 5 6');
    expect(r.turns.map((t) => t.request)).toEqual([request]);
    expect(r.closes).toEqual([]);
    r.msg(0, frame(7));
    expect(r.line()).toBe('H K0 1 2 3 4 K4 5 6 7');
    expect(r.s.stats()).toMatchObject({ lostFrames: 0, connectionsLost: 0 });
  });

  it('both connections die with the KEYFRAME in hand: it is placed, and one more connection repairs', () => {
    const r = new Rig().begin(0, 2);
    const request = r.boundary();
    r.msg(0, frame(3), frame(4));
    r.msg(1, hello(), keyframe(5), frame(6), frame(7));
    r.closed(1);
    r.closed(0);
    expect(r.line()).toBe('H K0 1 2 3 4 K5 6 7');
    expect(r.turns.map((t) => t.request)).toEqual([request]);
    expect(r.opens).toEqual([0, 1, 2]);
    r.msg(2, hello(), keyframe(9), frame(10));
    expect(r.line()).toBe('H K0 1 2 3 4 K5 6 7 K9 10');
    expect(r.s.stats()).toMatchObject({ repairs: 1, lostFrames: 1 + 2, turns: [0, stampOf(5) - stampOf(0)] });
  });

  it('held bytes are bounded: a new connection that lets the game pile up is given up', () => {
    const r = new Rig({ maxHeldBytes: 1_000 }).begin(0, 1);
    const request = r.boundary();
    r.msg(1, hello());
    for (let seq = 2; seq <= 40 && r.failed.length === 0; seq++) r.msg(0, frame(seq, stampOf(seq), 100));
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ request, cancelled: false });
    expect(r.closes).toEqual([1]);
    expect(r.s.stats().heldBytes).toBe(0);
    const frames = r.chunks.filter((c) => c.type === MSG_FRAME).map((c) => c.seq);
    expect(frames).toEqual(Array.from({ length: frames.length }, (_, i) => i + 1)); // every held frame was written
    expect(frames.length).toBeLessThan(15);
  });

  it('held bytes are bounded: an old connection whose last frames never come is given up', () => {
    const r = new Rig({ maxHeldBytes: 1_000 }).begin(0, 1);
    r.boundary();
    r.msg(1, hello(), keyframe(3, stampOf(3) + 1_000, 100));
    for (let seq = 4; seq <= 40 && r.turns.length === 0; seq++) r.msg(1, frame(seq, stampOf(seq), 100));
    expect(r.turns).toHaveLength(1);
    expect(r.closes).toEqual([0]);
    expect(r.s.stats().lostFrames).toBe(2);
    expect(r.line().startsWith('H K0 1 K3 4 5')).toBe(true);
  });

  it('a BYE or a stop in the middle of a boundary: the held frames are written, the request is cancelled', () => {
    for (const how of ['bye', 'stopped'] as const) {
      const r = new Rig().begin(0, 1);
      const request = r.boundary();
      r.msg(0, frame(2), frame(3));
      r.msg(1, hello(), keyframe(5)); // waits for 4 and 5 of the old connection
      if (how === 'bye') r.msg(0, bye());
      else r.stop();
      expect(r.ended).toEqual({ how, reason: null });
      expect(r.line()).toBe('H K0 1 2 3');
      expect(r.failed).toHaveLength(1);
      expect(r.failed[0]).toMatchObject({ request, cancelled: true });
      expect([...r.closes].sort()).toEqual([0, 1]);
      r.castrec();
    }
  });
});

describe('StreamStitcher: the connection is lost outside a boundary', () => {
  it('one new connection is opened; its KEYFRAME is a repair, not a turn', () => {
    const r = new Rig().begin(0, 3);
    r.closed(0, 'the table dropped it');
    expect(r.opens).toEqual([0, 1]);
    expect(r.ended).toBeNull();
    r.msg(1, hello(), keyframe(9), frame(10));
    expect(r.line()).toBe('H K0 1 2 3 K9 10');
    expect(r.turns).toEqual([]);
    expect(r.s.stats()).toMatchObject({ repairs: 1, lostFrames: 6, connectionsLost: 1, turns: [0] });
    expect(r.problems.join('\n')).toMatch(/made again/);
    // A replay takes the KEYFRAME in the middle of the turn.
    const index = indexCastrec(r.castrec());
    expect(turnChunks(index, { startUs: 0, endUs: index.durationUs }).chunks).toHaveLength(6);
  });

  it('a boundary asked for while the repair is under way takes its KEYFRAME', () => {
    const r = new Rig().begin(0, 3);
    r.closed(0);
    const request = r.boundary();
    expect(r.opens).toEqual([0, 1]);
    r.msg(1, hello(), keyframe(5));
    expect(r.turns).toEqual([{ request, startUs: stampOf(5) - stampOf(0) }]);
    expect(r.s.stats()).toMatchObject({ repairs: 0, lostFrames: 2 });
  });

  it('the repair connection fails too: the recording fails, and so does a boundary waiting on it', () => {
    const r = new Rig().begin(0, 3);
    r.closed(0);
    const request = r.boundary();
    r.closed(1, 'connect ECONNREFUSED 127.0.0.1:5');
    expect(r.ended?.how).toBe('failed');
    expect(r.ended?.reason).toBe('The connection to the table was lost and could not be made again: connect ECONNREFUSED 127.0.0.1:5.');
    expect(r.failed).toEqual([{ request, reason: r.ended?.reason, cancelled: false }]);
    expect(r.line()).toBe('H K0 1 2 3');
  });

  it('a recording survives so many losses and no more', () => {
    const r = new Rig({ maxRepairs: 2 }).begin(0, 1);
    r.closed(0);
    r.msg(1, hello(), keyframe(3), frame(4));
    r.closed(1);
    r.msg(2, hello(), keyframe(6), frame(7));
    expect(r.s.stats().repairs).toBe(2);
    r.closed(2);
    expect(r.ended?.reason).toBe('The connection to the table was lost 3 times, so the recording was stopped.');
    expect(r.line()).toBe('H K0 1 K3 4 K6 7');
  });

  it('a second HELLO or KEYFRAME on the connection in use closes it and repairs', () => {
    for (const odd of [hello(), keyframe(2)]) {
      const r = new Rig().begin(0, 2);
      r.msg(0, odd);
      expect(r.closes).toEqual([0]);
      expect(r.opens).toEqual([0, 1]);
      expect(r.line()).toBe('H K0 1 2');
    }
  });

  it('a frame out of order is counted and said once', () => {
    const r = new Rig().begin(0, 2);
    r.msg(0, frame(4), frame(6));
    expect(r.s.stats().seqBreaks).toBe(2);
    expect(r.problems).toHaveLength(1);
    expect(r.line()).toBe('H K0 1 2 4 6');
  });
});

// ------------------------------------------------------------------------ random interleavings --

/** A small seeded generator (mulberry32): the same run for the same seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ModelConn {
  /** Sent by the player, not yet read by the recorder. */
  queue: WireMessage[];
  accepted: boolean;
  /** Frames the player still sends after the recorder closed the connection (its close is not felt at once). */
  afterClose: number | null;
}

/**
 * The fork as the stitcher sees it: one frame counter, a KEYFRAME for each new watcher with the counter as it
 * stands, every frame to every accepted watcher, and two sockets whose bytes arrive in any order against each other.
 */
function randomRun(seed: number): void {
  const rand = rng(seed);
  const pick = (n: number): number => Math.floor(rand() * n);
  const r = new Rig();
  const conns = new Map<number, ModelConn>();
  let seq = pick(60);
  const firstSeq = seq;
  let stamp = STAMP0 + pick(1_000_000);
  let asked = 0;
  const boundaries = 1 + pick(5);
  /** The stamp of each KEYFRAME the player made, in the order it made them (one connection is opened at a time). */
  const keyStamps: number[] = [];

  const absorb = (actions: RecorderAction[]): void => {
    for (const a of actions) {
      if (a.do === 'open') conns.set(a.conn, { queue: [], accepted: false, afterClose: null });
      else if (a.do === 'close') {
        const c = conns.get(a.conn);
        if (c && c.afterClose === null) c.afterClose = pick(4);
      }
    }
  };
  const emit = (): void => {
    const to = [...conns.values()].filter((c) => c.accepted && (c.afterClose === null || c.afterClose > 0));
    if (to.length === 0) return; // the fork counts a frame only when a watcher gets it
    seq++;
    stamp += 1 + pick(9_000);
    const f = frame(seq, stamp, 8 + pick(40));
    for (const c of to) {
      c.queue.push(f);
      if (c.afterClose !== null) c.afterClose--;
    }
  };
  const answer = (c: ModelConn): void => {
    stamp += 1 + pick(500);
    keyStamps.push(stamp);
    c.queue.push(hello(), keyframe(seq, stamp, 50 + pick(300)));
    c.accepted = true;
  };
  const deliver = (): boolean => {
    const ready = [...conns.entries()].filter(([, c]) => c.queue.length > 0);
    if (ready.length === 0) return false;
    const [id, c] = ready[pick(ready.length)]!;
    absorb(r.take(r.s.message(id, c.queue.shift()!, (r.now += 50))));
    return true;
  };

  absorb(r.take(r.s.start(r.now)));
  for (let step = 0; step < 400; step++) {
    const roll = rand();
    const waiting = [...conns.values()].filter((c) => !c.accepted && c.afterClose === null);
    if (roll < 0.3) emit();
    else if (roll < 0.4 && waiting.length > 0) answer(waiting[pick(waiting.length)]!);
    else if (roll < 0.44 && asked < boundaries) absorb(r.take(r.s.turnBoundary(asked++, (r.now += 50))));
    else if (roll < 0.47) absorb(r.take(r.s.tick((r.now += 50))));
    else deliver();
  }
  // Let everything asked for come to its end: answer, deliver, and ask for the boundaries not yet asked for.
  for (let guard = 0; guard < 10_000; guard++) {
    while (asked < boundaries) absorb(r.take(r.s.turnBoundary(asked++, (r.now += 50))));
    const waiting = [...conns.values()].filter((c) => !c.accepted && c.afterClose === null);
    if (waiting.length > 0 && rand() < 0.5) answer(waiting[0]!);
    else if (!deliver()) {
      if (waiting.length === 0) break;
      answer(waiting[0]!);
    }
  }

  const label = `seed ${seed}: ${r.line()}`;
  expect(r.ended, label).toBeNull();
  expect(r.failed, label).toEqual([]);
  expect(r.problems, label).toEqual([]);
  expect(r.turns.map((t) => t.request), label).toEqual(Array.from({ length: boundaries }, (_, i) => i));

  // The file: the HELLO, the first KEYFRAME, then every frame the player sent exactly once and in order, and each
  // KEYFRAME right after the frame whose number it carries.
  expect(r.chunks[0]!.type, label).toBe(MSG_HELLO);
  expect(r.chunks[1], label).toMatchObject({ type: MSG_KEYFRAME, seq: firstSeq, timeUs: 0 });
  const frames = r.chunks.filter((c) => c.type === MSG_FRAME).map((c) => c.seq);
  expect(frames, label).toEqual(Array.from({ length: seq - firstSeq }, (_, i) => firstSeq + 1 + i));
  let at = firstSeq;
  const keyTimes: number[] = [];
  for (const c of r.chunks.slice(1)) {
    if (c.type === MSG_FRAME) at = c.seq;
    else {
      expect(c.seq, label).toBe(at);
      expect(c.stamp, label).toBe(keyStamps[keyTimes.length]);
      keyTimes.push(c.timeUs);
    }
  }
  expect(keyTimes, label).toHaveLength(boundaries + 1);
  expect(r.turns.map((t) => t.startUs), label).toEqual(keyTimes.slice(1));
  // Times: stamp − the first stamp, never going back.
  const origin = r.chunks[1]!.stamp;
  for (let i = 1; i < r.chunks.length; i++) {
    expect(r.chunks[i]!.timeUs, label).toBe(r.chunks[i]!.stamp - origin);
    expect(r.chunks[i]!.timeUs, label).toBeGreaterThanOrEqual(r.chunks[i - 1]!.timeUs);
  }
  expect(r.s.stats(), label).toMatchObject({ lostFrames: 0, repairs: 0, timesHeld: 0, seqBreaks: 0, heldBytes: 0, connectionsLost: 0 });

  // And the file reads back turn by turn: each turn starts at its KEYFRAME, and the turns together are the file.
  const index = indexCastrec(r.castrec());
  const starts = [0, ...r.turns.map((t) => t.startUs)];
  let total = 0;
  starts.forEach((startUs, i) => {
    const turn = turnChunks(index, { startUs, endUs: starts[i + 1] ?? index.durationUs }).chunks;
    expect(turn[0]!.type, label).toBe(MSG_KEYFRAME);
    expect(turn.filter((c) => c.type === MSG_KEYFRAME), label).toHaveLength(1);
    total += turn.length;
  });
  expect(total, label).toBe(index.chunks.length - 1);
}

describe('StreamStitcher: any interleaving of the two connections', () => {
  it('300 random runs: every frame once and in order, each KEYFRAME right after the frame it follows', () => {
    for (let seed = 1; seed <= 300; seed++) randomRun(seed);
  });
});
