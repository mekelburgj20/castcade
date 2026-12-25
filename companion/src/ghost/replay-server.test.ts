/**
 * The replay server against a TypeScript watcher over real loopback TCP, on the recording in `fixtures/ghost/`
 * (3.56 s, one turn). Most cases run the server in-process on a clock that runs ten times as fast; the cases at the
 * end run it as the app does, on its worker thread, one of them in real time.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Clock } from '../match/clock.js';
import { tsWorker } from '../witness/journal-pipe.test-support.js';
import { memoryReader } from './bytes.js';
import { CastrecWriter, indexCastrec, MemoryCastrecSink, turnChunks, type CastrecIndex, type TurnRange } from './castrec.js';
import { startGhostReplay, type GhostReplayHost } from './replay.js';
import { ReplayServer, replayClock, turnsOfKeyframes, type ReplayEvent } from './replay-server.js';
import { buildHello, frameMessage, MessageSplitter, MSG_BYE, MSG_FRAME, MSG_HELLO, MSG_KEYFRAME, ROLE_PLAY, ROLE_WATCH, type HelloInput } from './stream-wire.js';

const FIXTURE = fileURLToPath(new URL('../../../fixtures/ghost/nudge-test.castrec', import.meta.url));
const fixture = readFileSync(FIXTURE);
const fixtureIndex = indexCastrec(fixture);
const TABLE = { partCount: fixtureIndex.header.partCount, hash: fixtureIndex.header.hash };
const WATCHER_HELLO: HelloInput = { role: ROLE_WATCH, ...TABLE, tableFile: 'Nudge Test and Calibration.vpx', build: 'test-watcher', features: 0 };

/** The tests' clock: ten times real time. */
const RATE = 10;
const fast = replayClock(RATE);
/**
 * A timer may fire a fraction of a real millisecond before another clock says its time has come (0.45 ms on the Ubuntu
 * runner, which is 4.5 ms of the tests' clock): what a test of "not before its time" allows, in real milliseconds.
 */
const EARLY_MS = 2;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5_000, what = 'the condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

/** The bytes of chunks `from..to` (inclusive) of a recording, as they go on the wire. */
const wire = (bytes: Buffer, index: CastrecIndex, from: number, to: number): Buffer => Buffer.concat(index.chunks.slice(from, to + 1).map((c) => bytes.subarray(c.offset, c.offset + c.length)));

/**
 * A recording of two turns made of the fixture's first `frames` FRAMEs, twice: HELLO, KEYFRAME, FRAMEs, then the same
 * KEYFRAME and FRAMEs again with their chunk times moved on, so the second turn follows the first in the file as a
 * shoot-again turn does.
 */
function twoTurns(frames: number): { bytes: Buffer; index: CastrecIndex; turns: TurnRange[] } {
  const sink = new MemoryCastrecSink();
  const w = new CastrecWriter(sink, fixtureIndex.header, { startFileTime: fixtureIndex.header.startFileTime });
  const part = fixtureIndex.chunks.slice(0, frames + 2);
  const msg = (i: number): Buffer => fixture.subarray(part[i]!.offset, part[i]!.offset + part[i]!.length);
  const k = part[1]!.timeUs;
  const second = part[part.length - 1]!.timeUs + 5_000;
  for (let i = 0; i < part.length; i++) w.write(part[i]!.timeUs, msg(i));
  for (let i = 1; i < part.length; i++) w.write(second + part[i]!.timeUs - k, msg(i));
  w.close();
  const bytes = sink.bytes();
  const index = indexCastrec(bytes);
  return { bytes, index, turns: turnsOfKeyframes(index) };
}

interface Got {
  type: number;
  bytes: Buffer;
  /** The clock when the data it came in was read. */
  at: number;
}

class FakeWatcher {
  readonly got: Got[] = [];
  closed = false;
  private readonly splitter = new MessageSplitter();

  private constructor(
    private readonly socket: Socket,
    clock: Clock,
  ) {
    socket.setNoDelay(true);
    socket.on('data', (d: Buffer) => {
      const at = clock.now();
      for (const m of this.splitter.push(d)) this.got.push({ type: m.type, bytes: m.bytes, at });
    });
    socket.on('error', () => undefined);
    socket.on('close', () => (this.closed = true));
  }

  /** Connect and, unless `hello` is null, say the watcher's HELLO. */
  static open(port: number, clock: Clock = fast, hello: HelloInput | null = WATCHER_HELLO): Promise<FakeWatcher> {
    return new Promise((done, fail) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.off('error', fail);
        const w = new FakeWatcher(socket, clock);
        if (hello) socket.write(frameMessage(MSG_HELLO, buildHello(hello)));
        done(w);
      });
    });
  }

  send(bytes: Uint8Array): void {
    this.socket.write(bytes);
  }

  types(): number[] {
    return this.got.map((g) => g.type);
  }

  bytes(): Buffer {
    return Buffer.concat(this.got.map((g) => g.bytes));
  }

  count(type: number): number {
    return this.got.filter((g) => g.type === type).length;
  }

  close(): void {
    this.socket.destroy();
  }
}

/** What a test opened, closed after it. */
const open: Array<() => void | Promise<void>> = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Rig {
  server: ReplayServer;
  port: number;
  events: ReplayEvent[];
  ended: number[];
  started(n?: number): Extract<ReplayEvent, { type: 'turnStarted' }>;
  problems(): string[];
}

async function serve(bytes: Buffer, turns: readonly TurnRange[] | 'keyframes' = 'keyframes', extra: { endHoldMs?: number; catchUpLimitMs?: number; helloWaitMs?: number } = {}): Promise<Rig> {
  const events: ReplayEvent[] = [];
  const ended: number[] = [];
  const server = new ReplayServer({ source: memoryReader(bytes), turns, clock: fast, emit: (e) => events.push(e), endHoldMs: 0, ...extra });
  open.push(() => server.closed());
  server.onTurnEnded((i) => ended.push(i));
  const ready = await server.prepare();
  return {
    server,
    port: ready.port,
    events,
    ended,
    started: (n = -1) => events.filter((e) => e.type === 'turnStarted').at(n) as Extract<ReplayEvent, { type: 'turnStarted' }>,
    problems: () => events.filter((e) => e.type === 'problem').map((e) => (e as { text: string }).text),
  };
}

async function watcher(port: number, clock: Clock = fast, hello: HelloInput | null = WATCHER_HELLO): Promise<FakeWatcher> {
  const w = await FakeWatcher.open(port, clock, hello);
  open.push(() => w.close());
  return w;
}

/** Every KEYFRAME and FRAME a watcher got arrived at or after the time the turn's clock gave it. */
function expectNeverEarly(got: Got[], index: CastrecIndex, range: TurnRange, startMs: number): void {
  const due = turnChunks(index, range).chunks.map((c) => startMs + (c.timeUs - range.startUs) / 1000);
  const frames = got.filter((g) => g.type !== MSG_HELLO);
  expect(frames.length).toBe(due.length);
  let early = 0;
  for (let i = 0; i < frames.length; i++) if (frames[i]!.at < due[i]!) early += 1;
  expect(early).toBe(0);
}

describe('ReplayServer: one turn to a watcher', () => {
  it('prepares: the port, the turn, the table of the recording', async () => {
    const r = await serve(fixture);
    const ready = await r.server.prepare();
    expect(ready.port).toBeGreaterThan(0);
    expect(r.server.port()).toBe(ready.port);
    expect(ready.turns).toEqual([{ startUs: 21, endUs: 3_561_408 }]);
    expect(ready.info).toMatchObject({ partCount: 111, hash: 'eea0345faf4f08de', tableFile: 'Nudge Test and Calibration.vpx', protocol: 1 });
    expect(ready.problem).toBeNull();
    expect(r.events[0]).toEqual({ type: 'listening', port: ready.port });
  });

  it('sends the file\'s messages in order, none before its time, the HELLO once, no BYE, and leaves the connection open', async () => {
    const r = await serve(fixture);
    const w = await watcher(r.port);
    await until(() => w.count(MSG_HELLO) === 1, 2_000, 'the HELLO');
    expect(w.got.length).toBe(1); // nothing but the HELLO before a turn starts
    await r.server.startTurn(0);
    expect(r.server.positionMs()).toBeGreaterThanOrEqual(0);
    await until(() => r.ended.length === 1, 5_000, 'the turn to end');
    await until(() => w.got.length === 551, 2_000, 'every message');
    expect(w.bytes().equals(wire(fixture, fixtureIndex, 0, 550))).toBe(true);
    expect(w.types().slice(0, 2)).toEqual([MSG_HELLO, MSG_KEYFRAME]);
    expect(w.count(MSG_HELLO)).toBe(1);
    expect(w.count(MSG_KEYFRAME)).toBe(1);
    expect(w.count(MSG_FRAME)).toBe(549);
    expect(w.count(MSG_BYE)).toBe(0);
    expectNeverEarly(w.got, fixtureIndex, { startUs: 21, endUs: 3_561_408 }, r.started().startMs);
    // The turn is over and nothing more comes: no goodbye, no close from the server's side.
    await sleep(60);
    expect(w.closed).toBe(false);
    expect(w.got.length).toBe(551);
    expect(r.ended).toEqual([0]);
    expect(r.server.positionMs()).toBe(0);
    const end = r.events.find((e) => e.type === 'turnEnded') as Extract<ReplayEvent, { type: 'turnEnded' }>;
    expect(end).toMatchObject({ index: 0, how: 'end' });
    expect(end.stats.chunks).toBe(550);
    expect(end.stats.bytes).toBe(wire(fixture, fixtureIndex, 1, 550).length);
    expect(end.stats.worstLateMs).toBeGreaterThanOrEqual(0);
    expect(r.problems()).toEqual([]);
  });

  it('ends the turn on time with nobody connected: the clock runs all the same', async () => {
    const r = await serve(fixture, [{ startUs: 21, endUs: 1_000_021 }]);
    const t0 = fast.now();
    await r.server.startTurn(0);
    await sleep(30);
    expect(r.server.positionMs()).toBeGreaterThan(200);
    expect(r.ended).toEqual([]);
    await until(() => r.ended.length === 1, 3_000, 'the turn to end');
    expect(fast.now() - t0).toBeGreaterThanOrEqual(1_000 - EARLY_MS * RATE);
    expect(r.ended).toEqual([0]);
    expect((r.events.find((e) => e.type === 'turnEnded') as Extract<ReplayEvent, { type: 'turnEnded' }>).stats.chunks).toBe(0);
  });

  it('holds the end for the watch delay by default, so the last frames are shown before the ghost says its ball ended', async () => {
    const events: ReplayEvent[] = [];
    const server = new ReplayServer({ source: memoryReader(fixture), turns: [{ startUs: 21, endUs: 100_021 }], clock: fast, emit: (e) => events.push(e) });
    open.push(() => server.closed());
    let endedAt = 0;
    server.onTurnEnded(() => (endedAt = fast.now()));
    await server.prepare();
    await server.startTurn(0);
    const start = events.find((e) => e.type === 'turnStarted') as Extract<ReplayEvent, { type: 'turnStarted' }>;
    await until(() => endedAt > 0, 3_000, 'the turn to end');
    expect(endedAt - start.startMs).toBeGreaterThanOrEqual(100 + 100 - EARLY_MS * RATE);
  });
});

describe('ReplayServer: late, again, skipped, closed', () => {
  it('a watcher that connects mid-turn gets the HELLO, the KEYFRAME and all that is due, then the rest: the whole turn in order', async () => {
    const r = await serve(fixture);
    await r.server.startTurn(0);
    await sleep(120); // 1.2 s into the turn
    const w = await watcher(r.port);
    await until(() => w.got.length > 100, 2_000, 'the catch-up');
    const firstAt = w.got[1]!.at;
    const burst = w.got.filter((g) => g.at === firstAt).length;
    expect(burst).toBeGreaterThan(50); // more than a second of frames in one read
    await until(() => r.ended.length === 1, 5_000, 'the turn to end');
    await until(() => w.got.length === 551, 2_000, 'every message');
    expect(w.bytes().equals(wire(fixture, fixtureIndex, 0, 550))).toBe(true);
    expectNeverEarly(w.got, fixtureIndex, { startUs: 21, endUs: 3_561_408 }, r.started().startMs);
    const end = r.events.find((e) => e.type === 'turnEnded') as Extract<ReplayEvent, { type: 'turnEnded' }>;
    expect(end.stats.catchUpChunks).toBeGreaterThan(50);
    expect(end.stats.chunks).toBe(550);
  });

  it('a second connection mid-turn takes over: the first is closed, the second gets HELLO, KEYFRAME and the whole turn', async () => {
    const r = await serve(fixture);
    const a = await watcher(r.port);
    await r.server.startTurn(0);
    await until(() => a.got.length > 60, 3_000, 'frames on the first connection');
    const b = await watcher(r.port);
    await until(() => a.closed, 2_000, 'the first connection to be closed');
    const aGot = a.got.length;
    await until(() => r.ended.length === 1, 5_000, 'the turn to end');
    await until(() => b.got.length === 551, 2_000, 'every message on the second connection');
    expect(a.got.length).toBe(aGot);
    expect(a.count(MSG_HELLO)).toBe(1);
    expect(a.bytes().equals(wire(fixture, fixtureIndex, 0, aGot - 1))).toBe(true);
    expect(b.bytes().equals(wire(fixture, fixtureIndex, 0, 550))).toBe(true);
    expect(b.count(MSG_HELLO)).toBe(1);
    expect(b.closed).toBe(false);
    const gone = r.events.filter((e) => e.type === 'watcher' && e.state === 'disconnected');
    expect(gone).toHaveLength(1);
    expect(gone[0]).toMatchObject({ why: 'a new connection took its place' });
  });

  it('a watcher that leaves mid-turn ends only its connection: the turn ends on time and the next watcher is served', async () => {
    const r = await serve(fixture, [
      { startUs: 21, endUs: 1_000_021 },
    ]);
    const a = await watcher(r.port);
    await r.server.startTurn(0);
    await until(() => a.got.length > 20, 3_000, 'frames');
    a.send(frameMessage(MSG_BYE));
    await until(() => a.closed, 2_000, 'the connection to end');
    expect(r.ended).toEqual([]);
    await until(() => r.ended.length === 1, 3_000, 'the turn to end');
    const b = await watcher(r.port);
    await r.server.startTurn(0);
    await until(() => r.ended.length === 2, 3_000, 'the second turn to end');
    await until(() => b.count(MSG_FRAME) > 100, 2_000, 'the second turn\'s frames');
    expect(b.types().slice(0, 2)).toEqual([MSG_HELLO, MSG_KEYFRAME]);
    expect(r.problems()).toEqual([]);
  });

  it('skip ends the turn now: the listener hears it inside the call, once, and no frame follows', async () => {
    const r = await serve(fixture);
    const w = await watcher(r.port);
    await r.server.startTurn(0);
    await until(() => w.got.length > 80, 3_000, 'frames');
    r.server.skip();
    expect(r.ended).toEqual([0]); // inside the call
    expect(r.server.positionMs()).toBe(0);
    await sleep(40);
    const n = w.got.length;
    expect(n).toBeLessThan(551);
    await sleep(80);
    expect(w.got.length).toBe(n);
    r.server.skip();
    expect(r.ended).toEqual([0]);
    expect(w.closed).toBe(false);
    expect(w.bytes().equals(wire(fixture, fixtureIndex, 0, n - 1))).toBe(true);
    expect(r.events.filter((e) => e.type === 'turnEnded')).toMatchObject([{ index: 0, how: 'skip' }]);
    // The next turn starts on the same connection with its KEYFRAME, no HELLO.
    await r.server.startTurn(0);
    await until(() => w.got.length > n, 2_000, 'the next turn');
    expect(w.got[n]!.type).toBe(MSG_KEYFRAME);
    expect(w.count(MSG_HELLO)).toBe(1);
  });

  it('refuses a second turn while one runs', async () => {
    const r = await serve(fixture);
    await r.server.startTurn(0);
    await expect(r.server.startTurn(0)).rejects.toThrow('turn 0 is still running');
    await expect(r.server.startTurn(7)).rejects.toThrow('turn 0 is still running');
    r.server.skip();
    await expect(r.server.startTurn(7)).rejects.toThrow('the recording has no turn 7');
    expect(r.ended).toEqual([0]);
  });

  it('close mid-turn ends everything: the connection, the listener, and no end is said', async () => {
    const r = await serve(fixture);
    const w = await watcher(r.port);
    await r.server.startTurn(0);
    await until(() => w.got.length > 40, 3_000, 'frames');
    r.server.close();
    await until(() => w.closed, 2_000, 'the connection to be closed');
    await r.server.closed();
    expect(w.count(MSG_BYE)).toBe(0);
    await sleep(80);
    expect(r.ended).toEqual([]);
    expect(r.server.port()).toBeNull();
    await expect(FakeWatcher.open(r.port)).rejects.toThrow();
    await expect(r.server.startTurn(0)).rejects.toThrow(/closed/);
  });
});

describe('ReplayServer: a second turn on the same connection', () => {
  it('shoot-again: the next turn\'s KEYFRAME on the open connection, no second HELLO, its clock following on', async () => {
    const two = twoTurns(120);
    const r = await serve(two.bytes, two.turns);
    expect(two.turns).toHaveLength(2);
    expect(two.turns[1]!.startUs).toBe(two.turns[0]!.endUs);
    const w = await watcher(r.port);
    await r.server.startTurn(0);
    await until(() => r.ended.length === 1, 3_000, 'the first turn to end');
    await r.server.startTurn(1);
    const first = r.started(0);
    const second = r.started(1);
    expect(second.followsOn).toBe(true);
    expect(second.startMs).toBeCloseTo(first.startMs + first.lengthMs, 6);
    expect(r.server.positionMs()).toBeGreaterThan(0);
    await until(() => r.ended.length === 2, 3_000, 'the second turn to end');
    await until(() => w.got.length === 1 + 2 * 121, 2_000, 'both turns');
    expect(w.bytes().equals(wire(two.bytes, two.index, 0, two.index.chunks.length - 1))).toBe(true);
    expect(w.count(MSG_HELLO)).toBe(1);
    expect(w.count(MSG_KEYFRAME)).toBe(2);
    expect(w.got[122]!.type).toBe(MSG_KEYFRAME);
    expectNeverEarly(w.got.slice(0, 122), two.index, two.turns[0]!, first.startMs);
    expectNeverEarly([w.got[0]!, ...w.got.slice(122)], two.index, { startUs: two.turns[1]!.startUs, endUs: two.turns[1]!.endUs }, second.startMs);
    expect(r.ended).toEqual([0, 1]);
    expect(w.closed).toBe(false);
  });

  it('the same turn played again on the open connection starts at the call, with its KEYFRAME', async () => {
    const r = await serve(fixture, [{ startUs: 21, endUs: 500_021 }]);
    const w = await watcher(r.port);
    await r.server.startTurn(0);
    await until(() => r.ended.length === 1, 3_000, 'the first pass');
    const n = 1 + turnChunks(fixtureIndex, { startUs: 21, endUs: 500_021 }).chunks.length;
    await until(() => w.got.length === n, 2_000, 'the frames of the first pass');
    await r.server.startTurn(0);
    expect(r.started(1).followsOn).toBe(false);
    await until(() => r.ended.length === 2, 3_000, 'the second pass');
    await until(() => w.got.length === 2 * n - 1, 2_000, 'the second pass\'s frames');
    expect(w.got[n]!.type).toBe(MSG_KEYFRAME);
    expect(w.count(MSG_HELLO)).toBe(1);
    expect(Buffer.concat(w.got.slice(n).map((g) => g.bytes)).equals(Buffer.concat(w.got.slice(1, n).map((g) => g.bytes)))).toBe(true);
  });
});

describe('ReplayServer: who may watch, and what cannot be replayed', () => {
  it('refuses a HELLO that is not a watcher of this table, and one that never comes', async () => {
    const r = await serve(fixture, 'keyframes', { helloWaitMs: 150 });
    const player = await watcher(r.port, fast, { ...WATCHER_HELLO, role: ROLE_PLAY });
    await until(() => player.closed, 2_000, 'a player\'s HELLO to be refused');
    const other = await watcher(r.port, fast, { ...WATCHER_HELLO, partCount: 112 });
    await until(() => other.closed, 2_000, 'another table to be refused');
    const version = await watcher(r.port, fast, { ...WATCHER_HELLO, version: 2 });
    await until(() => version.closed, 2_000, 'another version to be refused');
    const junk = await watcher(r.port, fast, null);
    junk.send(frameMessage(MSG_FRAME, Buffer.alloc(12)));
    await until(() => junk.closed, 2_000, 'a first message that is no HELLO to be refused');
    const silent = await watcher(r.port, fast, null);
    await until(() => silent.closed, 2_000, 'a silent connection to be closed');
    expect(r.problems()).toHaveLength(4);
    expect(r.problems()[0]).toMatch(/role 1/);
    expect(r.problems()[1]).toMatch(/112 parts/);
    expect(r.problems()[2]).toMatch(/version 2/);
    for (const w of [player, other, version, junk, silent]) expect(w.got.length).toBe(0);
    // None of that disturbed the listener.
    const good = await watcher(r.port);
    await until(() => good.count(MSG_HELLO) === 1, 2_000, 'the HELLO');
  });

  it('ignores what a watcher sends after its HELLO, and drops one that sends bytes that are no message', async () => {
    const r = await serve(fixture);
    const w = await watcher(r.port);
    await until(() => w.count(MSG_HELLO) === 1, 2_000, 'the HELLO');
    w.send(frameMessage(MSG_FRAME, Buffer.alloc(12)));
    w.send(frameMessage(MSG_HELLO, buildHello(WATCHER_HELLO)));
    await until(() => r.events.some((e) => e.type === 'note' && /ignored/.test(e.text)), 2_000, 'the note');
    expect(w.closed).toBe(false);
    expect(r.events.filter((e) => e.type === 'note' && /ignored/.test(e.text))).toHaveLength(1);
    w.send(Buffer.from([1, 0, 0, 0, 9, 9]));
    await until(() => w.closed, 2_000, 'the broken stream to be dropped');
    expect(r.problems()).toHaveLength(1);
  });

  it('a file that is no recording, and a turn with no KEYFRAME where it should start, fail at prepare', async () => {
    const bad = new ReplayServer({ source: memoryReader(Buffer.from('not a recording at all')), turns: 'keyframes', clock: fast });
    await expect(bad.prepare()).rejects.toThrow('This file is not a Castcade recording.');
    await expect(bad.startTurn(0)).rejects.toThrow('This file is not a Castcade recording.');
    const off = new ReplayServer({ source: memoryReader(fixture), turns: [{ startUs: 21, endUs: 1_000_000 }, { startUs: 1_000_000, endUs: 2_000_000 }], clock: fast });
    await expect(off.prepare()).rejects.toThrow(/no full picture \(keyframe\) at 0:01/);
    const none = new ReplayServer({ source: memoryReader(fixture), turns: [], clock: fast });
    await expect(none.prepare()).rejects.toThrow(/holds no turn/);
    expect(bad.port()).toBeNull();
  });

  it('a skip while the turn\'s bytes are still being read: the turn never plays, and it ended once', async () => {
    const r = await serve(fixture);
    const w = await watcher(r.port);
    await until(() => w.count(MSG_HELLO) === 1, 2_000, 'the HELLO');
    const started = r.server.begin(0);
    r.server.skip();
    expect(r.ended).toEqual([0]);
    expect(await started).toBeNull();
    await sleep(40);
    expect(w.got.length).toBe(1);
    await r.server.startTurn(0);
    await until(() => w.got.length > 1, 2_000, 'the turn that does play');
    expect(r.ended).toEqual([0]);
  });
});

// ------------------------------------------------------------------------------ on the worker --

interface Hosted {
  replay: GhostReplayHost;
  events: ReplayEvent[];
  log: string[];
  ended: number[];
}

function host(o: Partial<Parameters<typeof startGhostReplay>[0]> & { entry?: string } = {}): Hosted {
  const { entry, ...rest } = o;
  const events: ReplayEvent[] = [];
  const log: string[] = [];
  const ended: number[] = [];
  const replay = startGhostReplay({
    source: { path: FIXTURE },
    turns: 'keyframes',
    log: { info: (l) => log.push(l), warn: (l) => log.push(`WARN ${l}`) },
    onEvent: (e) => events.push(e),
    ...tsWorker(entry ?? '../ghost/replay-worker.ts'),
    ...rest,
  });
  open.push(() => replay.closed());
  replay.onTurnEnded((i) => ended.push(i));
  return { replay, events, log, ended };
}

describe('startGhostReplay: the replay on its worker thread', () => {
  it('in real time: the whole fixture, in order, never early, the position read on this thread', async () => {
    const real = replayClock();
    const h = host({ endHoldMs: 0 });
    const ready = await h.replay.prepare();
    expect(h.replay.port()).toBe(ready.port);
    expect(ready.turns).toEqual([{ startUs: 21, endUs: 3_561_408 }]);
    const w = await watcher(ready.port, real);
    await until(() => h.replay.watching(), 2_000, 'the watcher to be accepted');
    expect(h.replay.positionMs()).toBe(0);
    const t0 = real.now();
    const start = await h.replay.begin(0);
    expect(start).toMatchObject({ followsOn: false, lengthMs: 3_561.387 });
    expect(start!.startMs).toBeGreaterThanOrEqual(t0);
    await sleep(500);
    const pos = h.replay.positionMs();
    // A timer may fire a fraction of a millisecond early against the replay's clock (499.5 ms on the Ubuntu runner).
    expect(pos).toBeGreaterThanOrEqual(490);
    expect(pos).toBeLessThan(1_500);
    await until(() => h.ended.length === 1, 6_000, 'the turn to end');
    expect(real.now() - start!.startMs).toBeGreaterThanOrEqual(3_561.387 - EARLY_MS);
    await until(() => w.got.length === 551, 2_000, 'every message');
    expect(w.bytes().equals(wire(fixture, fixtureIndex, 0, 550))).toBe(true);
    expect(w.count(MSG_HELLO)).toBe(1);
    expect(w.count(MSG_BYE)).toBe(0);
    expectNeverEarly(w.got, fixtureIndex, { startUs: 21, endUs: 3_561_408 }, start!.startMs);
    expect(h.replay.positionMs()).toBe(0);
    const totals = h.replay.totals();
    expect(totals).toMatchObject({ turns: 1, skipped: 0, chunks: 550, watchers: 1, problems: 0 });
    // Node's timers: a tick of about 16 ms on Windows, far less elsewhere. A busy test machine may add to it.
    expect(totals.worstLateMs).toBeLessThan(250);
    expect(h.log.some((l) => /turn 0 ended: 550 frames sent/.test(l))).toBe(true);
    expect(w.closed).toBe(false);
  }, 15_000);

  it('skip is heard inside the call and once; a turn may follow at once; a second start while one runs is refused', async () => {
    const h = host({ rate: RATE, endHoldMs: 0 });
    const ready = await h.replay.prepare();
    const w = await watcher(ready.port);
    await h.replay.startTurn(0);
    await expect(h.replay.startTurn(0)).rejects.toThrow('turn 0 is still running');
    await until(() => w.got.length > 60, 3_000, 'frames');
    h.replay.skip();
    expect(h.ended).toEqual([0]);
    expect(h.replay.positionMs()).toBe(0);
    await h.replay.startTurn(0);
    await until(() => h.ended.length === 2, 5_000, 'the second turn to end');
    await sleep(50);
    expect(h.ended).toEqual([0, 0]);
    expect(w.count(MSG_HELLO)).toBe(1);
    expect(w.count(MSG_KEYFRAME)).toBe(2);
    expect(h.replay.totals()).toMatchObject({ turns: 2, skipped: 1 });
  });

  it('plays a recording that lies inside another file (a package member: an offset and a size)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'castcade-ghost-replay-'));
    dirs.push(dir);
    const file = join(dir, 'package.bin');
    writeFileSync(file, Buffer.concat([Buffer.alloc(1536, 0x41), fixture, Buffer.alloc(1024, 0x42)]));
    const h = host({ source: { path: file, offset: 1536, bytes: fixture.length }, turns: [{ startUs: 21, endUs: 800_000 }], rate: RATE, endHoldMs: 0 });
    const ready = await h.replay.prepare();
    expect(ready.info.hash).toBe('eea0345faf4f08de');
    const w = await watcher(ready.port);
    await h.replay.startTurn(0);
    await until(() => h.ended.length === 1, 3_000, 'the turn to end');
    const last = fixtureIndex.chunks.findLast((c) => c.timeUs <= 800_000)!.index;
    await until(() => w.got.length === last + 1, 2_000, 'every message of the turn');
    expect(w.bytes().equals(wire(fixture, fixtureIndex, 0, last))).toBe(true);
  });

  it('a recording that cannot be replayed fails at prepare, in words', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'castcade-ghost-replay-'));
    dirs.push(dir);
    const file = join(dir, 'not.castrec');
    writeFileSync(file, 'not a recording at all');
    const h = host({ source: { path: file } });
    await expect(h.replay.prepare()).rejects.toThrow('This file is not a Castcade recording.');
    const gone = host({ source: { path: join(dir, 'missing.castrec') } });
    await expect(gone.replay.prepare()).rejects.toThrow(/ENOENT/);
    expect(gone.replay.port()).toBeNull();
  });

  it('close mid-turn: the connection ends, nothing is said after it, the worker is gone', async () => {
    const h = host({ rate: RATE });
    const ready = await h.replay.prepare();
    const w = await watcher(ready.port);
    await h.replay.startTurn(0);
    await until(() => w.got.length > 40, 3_000, 'frames');
    h.replay.close();
    await h.replay.closed();
    await until(() => w.closed, 2_000, 'the connection to be closed');
    expect(h.ended).toEqual([]);
    expect(h.replay.port()).toBeNull();
    expect(h.replay.positionMs()).toBe(0);
    await expect(h.replay.startTurn(0)).rejects.toThrow(/closed/);
    await expect(FakeWatcher.open(ready.port)).rejects.toThrow();
  });

  it('a worker that dies mid-turn: the turn still ends at its recorded length, and later turns run without a picture', async () => {
    const h = host({ entry: '../ghost/replay-test-worker.test-support.ts', rate: RATE, endHoldMs: 0, turns: [{ startUs: 21, endUs: 2_000_021 }], workerData: { exitAfterMs: 400 } });
    const ready = await h.replay.prepare();
    const w = await watcher(ready.port);
    // Started when the worker has about 100 ms left: the turn (200 ms on this clock) outlives it.
    await sleep(250);
    const start = await h.replay.begin(0);
    expect(start).not.toBeNull();
    await until(() => w.closed, 3_000, 'the worker to die');
    expect(h.ended).toEqual([]);
    await until(() => h.ended.length === 1, 3_000, 'the turn to end on this thread');
    expect(fast.now() - start!.startMs).toBeGreaterThanOrEqual(2_000 - EARLY_MS * RATE);
    expect(h.log.filter((l) => /the worker stopped/.test(l))).toHaveLength(1);
    expect(h.replay.port()).toBeNull();
    // A turn started after that: this thread's clock, nothing sent.
    const t0 = fast.now();
    expect(await h.replay.begin(0)).toBeNull();
    await sleep(20);
    expect(h.replay.positionMs()).toBeGreaterThan(100);
    await until(() => h.ended.length === 2, 3_000, 'the next turn to end');
    expect(fast.now() - t0).toBeGreaterThanOrEqual(2_000 - EARLY_MS * RATE);
    await expect(h.replay.begin(5)).rejects.toThrow('the recording has no turn 5');
  });
});
