/**
 * WORK A19.3: the recorder's I/O (`recorder-io.ts`) and its proxy (`recorder-host.ts`) against a player in
 * TypeScript that behaves as the fork does (`fake-fork-player.test-support.ts`), over real loopback TCP and a real
 * file. Most tests run the I/O in this thread; the last ones run the real worker on a worker thread through tsx.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { tsWorker } from '../witness/journal-pipe.test-support.js';
import { indexCastrec, turnChunks, type CastrecIndex } from './castrec.js';
import { FakeForkPlayer, type FakeForkOptions } from './fake-fork-player.test-support.js';
import { RecorderBoundaryError, startGhostRecorder, type GhostRecorder } from './recorder-host.js';
import { recordInProcess, until } from './recorder-host.test-support.js';
import type { GhostRecorderWorkerData, RecorderResult, RecorderStats } from './recorder-io.js';
import { MSG_BYE, MSG_FRAME, MSG_HELLO, MSG_KEYFRAME, parseMessage, peekStampSeq, ROLE_WATCH } from './stream-wire.js';

const root = mkdtempSync(join(tmpdir(), 'castcade-ghost-rec-'));
const players: FakeForkPlayer[] = [];
const recorders: GhostRecorder[] = [];
afterAll(async () => {
  await Promise.all(recorders.map((r) => r.stop()));
  await Promise.all(players.map((p) => p.kill()));
  rmSync(root, { recursive: true, force: true });
});

const TABLE = 'Jäws (Original 2026).vpx';
let n = 0;

async function player(opts: FakeForkOptions = {}): Promise<FakeForkPlayer> {
  const p = await FakeForkPlayer.listen(opts);
  players.push(p);
  return p;
}

function dataFor(p: FakeForkPlayer, extra: Partial<GhostRecorderWorkerData> = {}): GhostRecorderWorkerData {
  return { port: p.port, partCount: p.partCount, hash: p.hash, tableFile: TABLE, companionBuild: 'Castcade 0.0.0-test', file: join(root, `game-${++n}.castrec`), statsIntervalMs: 40, ...extra };
}

function record(p: FakeForkPlayer, extra: Partial<GhostRecorderWorkerData> = {}): { recorder: GhostRecorder; file: string; problems: string[] } {
  const data = dataFor(p, extra);
  const recorder = recordInProcess(data);
  recorders.push(recorder);
  const problems: string[] = [];
  recorder.onProblem((t) => problems.push(t));
  return { recorder, file: data.file, problems };
}

/** Let the player send `count` more frames (it must be running). */
const frames = (p: FakeForkPlayer, count: number): Promise<void> => {
  const target = p.seq + count;
  return until(() => p.seq >= target, 5_000, `${count} more frames`);
};

interface ReadChunk {
  timeUs: number;
  type: number;
  seq: number;
  stamp: number;
  bytes: Buffer;
}

function readRecording(file: string): { index: CastrecIndex; chunks: ReadChunk[] } {
  const buf = readFileSync(file);
  const index = indexCastrec(buf);
  const chunks = index.chunks.map((c) => {
    const bytes = buf.subarray(c.offset, c.offset + c.length);
    const at = peekStampSeq(parseMessage(bytes)!);
    return { timeUs: c.timeUs, type: c.type, seq: at?.seq ?? -1, stamp: at?.stamp ?? -1, bytes };
  });
  return { index, chunks };
}

/**
 * What every recording of a player that kept running must be: the header closed, the HELLO first and only once, no
 * BYE, the frames exactly the player's own bytes with no number missing or twice, each KEYFRAME right after the
 * frame whose number it carries, and (with physics stamps) every time `stamp − the first stamp`.
 */
function expectWhole(file: string, p: FakeForkPlayer, result: RecorderResult, opts: { stamps?: boolean } = {}): { index: CastrecIndex; chunks: ReadChunk[] } {
  const { index, chunks } = readRecording(file);
  expect(index.problem).toBeNull();
  expect(index.header).toMatchObject({ closed: true, protocol: 1, partCount: p.partCount, hash: p.hash, tableFile: TABLE, build: p.build });
  expect(index.header.chunkCount).toBe(chunks.length);
  expect(index.header.durationUs).toBe(index.durationUs);
  expect(result).toMatchObject({ chunks: chunks.length, bytes: statSync(file).size, durationUs: index.durationUs });
  expect(index.header.startMs).toBe(result.firstChunkWallMs);

  expect(chunks[0]!.type).toBe(MSG_HELLO);
  expect(chunks[0]!.bytes.equals(p.helloMessage())).toBe(true);
  expect(chunks[1]!.type).toBe(MSG_KEYFRAME);
  expect(chunks[1]!.timeUs).toBe(0);
  expect(chunks.filter((c) => c.type === MSG_HELLO)).toHaveLength(1);
  expect(chunks.filter((c) => c.type === MSG_BYE)).toHaveLength(0);

  let at = chunks[1]!.seq;
  const origin = chunks[1]!.stamp;
  for (let i = 2; i < chunks.length; i++) {
    const c = chunks[i]!;
    if (c.type === MSG_FRAME) {
      expect(c.seq).toBe(at + 1);
      expect(c.bytes.equals(p.frames.get(c.seq)!)).toBe(true);
      at = c.seq;
    } else {
      expect(c.type).toBe(MSG_KEYFRAME);
      expect(c.seq).toBe(at);
    }
    expect(c.timeUs).toBeGreaterThanOrEqual(chunks[i - 1]!.timeUs);
    if (opts.stamps !== false) expect(c.timeUs).toBe(c.stamp - origin);
  }
  return { index, chunks };
}

describe('the recorder against a player on loopback', () => {
  it('records three turns: a KEYFRAME where each starts, every frame once, times from the stamps, no BYE, the header closed', async () => {
    const p = await player({ deflateKeyframes: true, firstSeq: 41 });
    const { recorder, file, problems } = record(p);
    const stats: RecorderStats[] = [];
    recorder.onStats((s) => stats.push(s));
    const started = await recorder.started;
    expect(started).toMatchObject({ usedArrivalTime: false, build: p.build });
    expect(Math.abs(started.firstChunkWallMs - Date.now())).toBeLessThan(5_000);

    p.run(2, 3);
    await frames(p, 60);
    const t1 = await recorder.turnBoundary();
    await frames(p, 60);
    const t2 = await recorder.turnBoundary();
    await frames(p, 60);
    const result = await recorder.stop();
    p.pause();

    expect(result).toMatchObject({ how: 'stopped', reason: null, repairs: 0, lostFrames: 0, seqBreaks: 0, connectionsLost: 0, timesHeld: 0, usedArrivalTime: false, firstChunkWallMs: started.firstChunkWallMs });
    expect(result.turns).toEqual([{ startUs: 0 }, t1, t2]);
    expect(t1.startUs).toBeGreaterThan(0);
    expect(t2.startUs).toBeGreaterThan(t1.startUs);
    expect(problems).toEqual([]);

    const { index, chunks } = expectWhole(file, p, result);
    const keys = chunks.filter((c) => c.type === MSG_KEYFRAME);
    expect(keys).toHaveLength(3);
    expect(keys.map((k) => k.timeUs)).toEqual([0, t1.startUs, t2.startUs]);
    keys.forEach((k, i) => expect(k.bytes.equals(p.keyframes[i]!)).toBe(true)); // deflated, as sent
    expect(chunks[1]!.seq).toBe(41);
    expect(result.frames).toBe(chunks.filter((c) => c.type === MSG_FRAME).length);
    expect(result.frames).toBeGreaterThanOrEqual(180);
    expect(result.maxGapUs).toBe(6_944); // the player's frame interval, on its own clock

    // Each turn reads back whole: its KEYFRAME, then its frames, and the three together are the file.
    const ends = [t1.startUs, t2.startUs, index.durationUs];
    let total = 0;
    result.turns.forEach((t, i) => {
      const turn = turnChunks(index, { startUs: t.startUs, endUs: ends[i]! }).chunks;
      expect(turn[0]!.type).toBe(MSG_KEYFRAME);
      expect(turn.slice(1).every((c) => c.type === MSG_FRAME)).toBe(true);
      expect(turn.length).toBeGreaterThan(30);
      total += turn.length;
    });
    expect(total).toBe(chunks.length - 1);

    // What the player saw of the recorder: three watchers, each with a watcher's HELLO, each said goodbye.
    expect(p.connections).toBe(3);
    expect(p.refused).toEqual([]);
    expect(p.watcherHellos).toHaveLength(3);
    expect(p.watcherHellos[0]).toMatchObject({ version: 1, role: ROLE_WATCH, partCount: p.partCount, hash: p.hash, tableFile: TABLE, build: 'Castcade 0.0.0-test', features: 0 });
    await until(() => p.byes === 3, 3_000, 'three goodbyes');
    expect(stats.length).toBeGreaterThan(0);
    expect(stats.at(-1)!.bytes).toBeGreaterThan(0);
    expect(await recorder.stop()).toBe(result); // safe to call twice
  });

  it('a player that stamps as the real builds do: each KEYFRAME made in the tick of the frame after it, that frame a microsecond before it', async () => {
    const p = await player({ keyframeInTick: true, keyframeAheadUs: 1, deflateKeyframes: true });
    p.run(2, 3); // a real table answers a watcher on its render thread: no KEYFRAME while it stands
    const { recorder, file, problems } = record(p);
    await recorder.started;
    await frames(p, 30);
    const t1 = await recorder.turnBoundary();
    await frames(p, 30);
    const t2 = await recorder.turnBoundary();
    await frames(p, 30);
    const result = await recorder.stop();
    p.pause();
    // Nothing is wrong with such a recording: the three frames are written at their KEYFRAME's time and counted.
    expect(result).toMatchObject({ how: 'stopped', lostFrames: 0, seqBreaks: 0, repairs: 0, connectionsLost: 0, timesHeld: 3, usedArrivalTime: false });
    expect(result.turns).toEqual([{ startUs: 0 }, t1, t2]);
    expect(problems).toEqual([]);
    const { index, chunks } = expectWhole(file, p, result, { stamps: false });
    const origin = chunks[1]!.stamp;
    let keys = 0;
    chunks.forEach((c, i) => {
      if (c.type === MSG_KEYFRAME) {
        keys++;
        const next = chunks[i + 1]!;
        expect(next.type).toBe(MSG_FRAME);
        expect(next.stamp).toBe(c.stamp - 1);
        expect(next.timeUs).toBe(c.timeUs);
        expect(c.timeUs).toBe(c.stamp - origin);
      } else if (c.type === MSG_FRAME && chunks[i - 1]!.type !== MSG_KEYFRAME) expect(c.timeUs).toBe(c.stamp - origin);
    });
    expect(keys).toBe(3);
    // A turn's start is its KEYFRAME's chunk time exactly, and each turn reads back from it.
    for (const [i, t] of [t1, t2].entries()) {
      const turn = turnChunks(index, { startUs: t.startUs, endUs: i === 0 ? t2.startUs : index.durationUs }).chunks;
      expect(turn[0]!.type).toBe(MSG_KEYFRAME);
      expect(turn.filter((c) => c.type === MSG_KEYFRAME)).toHaveLength(1);
    }
  });

  it('two boundaries asked for at once: each gets its own connection and KEYFRAME, in order', async () => {
    const p = await player();
    const { recorder, file } = record(p);
    await recorder.started;
    p.run(2, 3);
    await frames(p, 20);
    const [a, b] = await Promise.all([recorder.turnBoundary(), recorder.turnBoundary()]);
    await frames(p, 20);
    const result = await recorder.stop();
    p.pause();
    expect(b.startUs).toBeGreaterThan(a.startUs);
    expect(result.turns).toEqual([{ startUs: 0 }, a, b]);
    expect(p.connections).toBe(3);
    const { chunks } = expectWhole(file, p, result);
    expect(chunks.filter((c) => c.type === MSG_KEYFRAME).map((c) => c.timeUs)).toEqual([0, a.startUs, b.startUs]);
  });

  it('the player holds a new watcher for a while: the frames of the wait are kept and the file has no gap', async () => {
    const p = await player();
    const { recorder, file } = record(p);
    await recorder.started;
    p.run(2, 3);
    await frames(p, 20);
    p.holdMs = 300;
    const before = p.seq;
    const asked = Date.now();
    const turn = await recorder.turnBoundary();
    expect(Date.now() - asked).toBeGreaterThanOrEqual(250);
    expect(p.seq - before).toBeGreaterThan(10); // the game went on meanwhile
    await frames(p, 20);
    const result = await recorder.stop();
    p.pause();
    expect(result).toMatchObject({ lostFrames: 0, repairs: 0 });
    const { chunks } = expectWhole(file, p, result);
    const key = chunks.filter((c) => c.type === MSG_KEYFRAME)[1]!;
    expect(key.timeUs).toBe(turn.startUs);
    expect(key.seq - before).toBeGreaterThan(10); // the KEYFRAME is from the end of the wait
  });

  it('the player never answers the new watcher: the boundary fails, the recording goes on whole', async () => {
    const p = await player();
    const { recorder, file } = record(p, { answerTimeoutMs: 250 });
    await recorder.started;
    p.run(2, 3);
    await frames(p, 20);
    p.holdMs = 60_000;
    const err = await recorder.turnBoundary().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RecorderBoundaryError);
    expect((err as RecorderBoundaryError).cancelled).toBe(false);
    expect((err as RecorderBoundaryError).message).toMatch(/No full picture .* did not answer a new connection within 0\.3 s/);
    await frames(p, 20);
    const result = await recorder.stop();
    p.pause();
    expect(result).toMatchObject({ how: 'stopped', lostFrames: 0, turns: [{ startUs: 0 }] });
    const { chunks } = expectWhole(file, p, result);
    expect(chunks.filter((c) => c.type === MSG_KEYFRAME)).toHaveLength(1);
  });

  it('the player closes the table mid-game: the recording ends by itself, with no BYE in the file', async () => {
    const p = await player();
    const { recorder, file } = record(p);
    const ended: RecorderResult[] = [];
    recorder.onEnded((r) => ended.push(r));
    await recorder.started;
    p.run(2, 3);
    await frames(p, 30);
    const boundary = recorder.turnBoundary().then(
      () => null,
      (e: unknown) => e,
    );
    await frames(p, 30);
    await p.closeTable();
    await until(() => ended.length === 1, 3_000, 'the end of the recording');
    expect(ended[0]).toMatchObject({ how: 'bye', reason: null, lostFrames: 0 });
    expect(await recorder.stop()).toBe(ended[0]);
    expect(await boundary).toBeNull(); // made before the table closed
    expectWhole(file, p, ended[0]!);
    const late = await recorder.turnBoundary().then(
      () => null,
      (e: unknown) => e,
    );
    expect(late).toBeInstanceOf(RecorderBoundaryError);
    expect((late as RecorderBoundaryError).cancelled).toBe(true);
  });

  it('VPX is gone with no goodbye: one reconnect is tried, the recording fails, the file is whole as far as it goes', async () => {
    const p = await player();
    const { recorder, file, problems } = record(p);
    await recorder.started;
    p.run(2, 3);
    await frames(p, 30);
    await p.kill();
    const result = await new Promise<RecorderResult>((resolve) => recorder.onEnded(resolve));
    expect(result.how).toBe('failed');
    expect(result.reason).toMatch(/^The connection to the table was lost and could not be made again: .*ECONNREFUSED/);
    expect(result.connectionsLost).toBe(1);
    expect(problems.join('\n')).toMatch(/was lost/);
    const { chunks } = expectWhole(file, p, result);
    expect(chunks.length).toBeGreaterThan(20);
  });

  it('the player drops the watcher (8 MiB behind): the recorder connects again and goes on from a repair KEYFRAME', async () => {
    const p = await player();
    const { recorder, file, problems } = record(p);
    await recorder.started;
    p.run(2, 3);
    await frames(p, 30);
    p.dropWatcher();
    await until(() => p.connections === 2 && p.watching === 1, 3_000, 'the reconnect');
    await frames(p, 30);
    const turn = await recorder.turnBoundary();
    await frames(p, 10);
    const result = await recorder.stop();
    p.pause();
    expect(result).toMatchObject({ how: 'stopped', repairs: 1, connectionsLost: 1 });
    expect(result.turns).toEqual([{ startUs: 0 }, turn]); // the repair is not a turn
    expect(problems.join('\n')).toMatch(/made again/);
    const { index, chunks } = readRecording(file);
    expect(index.header.closed).toBe(true);
    const keys = chunks.filter((c) => c.type === MSG_KEYFRAME);
    expect(keys).toHaveLength(3);
    // The frames lost while no watcher was connected are not counted by the player either (its counter stood):
    // across the repair the numbers go on, and the file says how many are missing.
    const repairAt = chunks.indexOf(keys[1]!);
    expect(keys[1]!.seq - chunks[repairAt - 1]!.seq).toBe(result.lostFrames);
    expect(turnChunks(index, { startUs: 0, endUs: turn.startUs }).chunks.filter((c) => c.type === MSG_KEYFRAME)).toHaveLength(2);
  });

  it('a player of another table: the recording fails before a file exists', async () => {
    const p = await player({ hash: 'ffffffffffffffff' });
    const data = dataFor(p, { hash: '0123456789abcdef' });
    const recorder = recordInProcess(data);
    recorders.push(recorder);
    await expect(recorder.started).rejects.toThrow(/another table/);
    const result = await recorder.stop();
    expect(result).toMatchObject({ how: 'failed', chunks: 0, bytes: 0, firstChunkWallMs: null, turns: [] });
    expect(existsSync(data.file)).toBe(false);
  });

  it('nothing listens on the port: the recording fails in plain words', async () => {
    const p = await player();
    await p.kill();
    const data = dataFor(p);
    const recorder = recordInProcess(data);
    recorders.push(recorder);
    await expect(recorder.started).rejects.toThrow(/^The table's stream could not be opened: .*ECONNREFUSED/);
    expect(existsSync(data.file)).toBe(false);
  });

  it('the fork named no stream port (0), or a hash that is none: the recording fails without a connection', async () => {
    const p = await player();
    const noPort = recordInProcess(dataFor(p, { port: 0 }));
    recorders.push(noPort);
    await expect(noPort.started).rejects.toThrow('The table does not offer its stream on this PC (it named no port to read it from).');
    const badHash = recordInProcess(dataFor(p, { hash: 'xyz' }));
    recorders.push(badHash);
    await expect(badHash.started).rejects.toThrow(/not one a stream can be opened with/);
    expect((await badHash.stop()).how).toBe('failed');
    expect(p.connections).toBe(0);
  });

  it('a player whose HELLO has no features byte: chunk times are arrival times and the result says so', async () => {
    const p = await player({ features: null, stampStepUs: 1 });
    const { recorder, file } = record(p);
    expect((await recorder.started).usedArrivalTime).toBe(true);
    p.run(2, 3);
    await frames(p, 40);
    const turn = await recorder.turnBoundary();
    await frames(p, 20);
    const result = await recorder.stop();
    p.pause();
    expect(result.usedArrivalTime).toBe(true);
    const { index, chunks } = expectWhole(file, p, result, { stamps: false });
    // 60 frames, three every 2 ms and more (about 40 ms where timers are exact, more on Windows' 15.6 ms tick): far past
    // what the stamps (1 µs a frame, 60 µs in all) would give.
    expect(index.durationUs).toBeGreaterThan(20_000);
    expect(chunks.filter((c) => c.type === MSG_KEYFRAME)[1]!.timeUs).toBe(turn.startUs);
  });

  it('the file cannot be made: the recording fails and says the disk', async () => {
    const p = await player();
    const blocker = join(root, 'not-a-folder');
    writeFileSync(blocker, 'x');
    const data = dataFor(p, { file: join(blocker, 'game.castrec') });
    const recorder = recordInProcess(data);
    recorders.push(recorder);
    await expect(recorder.started).rejects.toThrow(/^The recording could not be written to the disk: /);
    expect((await recorder.stop()).how).toBe('failed');
    await until(() => p.byes === 1, 3_000, 'the goodbye');
  });
});

describe('the recorder on its worker thread', () => {
  it('records a game with a boundary', async () => {
    const p = await player();
    const data = dataFor(p);
    const recorder = startGhostRecorder({ ...data, ...tsWorker('../ghost/recorder-worker.ts') });
    recorders.push(recorder);
    const stats: RecorderStats[] = [];
    recorder.onStats((s) => stats.push(s));
    await recorder.started;
    p.run(2, 3);
    await frames(p, 50);
    const turn = await recorder.turnBoundary();
    await frames(p, 50);
    await until(() => stats.length > 0, 3_000, 'a stats message');
    const result = await recorder.stop();
    p.pause();
    expect(result).toMatchObject({ how: 'stopped', repairs: 0, lostFrames: 0 });
    expect(result.turns).toEqual([{ startUs: 0 }, turn]);
    expectWhole(data.file, p, result);
    await until(() => p.byes === 2, 3_000, 'two goodbyes');
  }, 30_000);

  it('a worker that cannot be started: the recorder ends as failed, nothing throws', async () => {
    const p = await player();
    const recorder = startGhostRecorder({ ...dataFor(p), workerUrl: new URL('./no-such-worker.js', import.meta.url) });
    recorders.push(recorder);
    await expect(recorder.started).rejects.toThrow(/The recorder stopped unexpectedly/);
    const result = await recorder.stop();
    expect(result).toMatchObject({ how: 'failed', chunks: 0, firstChunkWallMs: null });
    const err = await recorder.turnBoundary().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RecorderBoundaryError);
  }, 30_000);
});
