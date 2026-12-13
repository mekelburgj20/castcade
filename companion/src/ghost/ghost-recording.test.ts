import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ManualClock, realClock } from '../match/clock.js';
import type { GameEvent } from '../witness/journal-detector.js';
import { indexCastrec, turnChunks } from './castrec.js';
import { FakeForkPlayer } from './fake-fork-player.test-support.js';
import { GhostRecording, scoresOnStream, type GhostRecorderLike, type GhostRecordingOutcome } from './ghost-recording.js';
import { validateManifest } from './package.js';
import { RecorderBoundaryError, type RecorderStarted } from './recorder-host.js';
import { recordInProcess, until } from './recorder-host.test-support.js';
import type { RecorderEnd, RecorderResult } from './recorder-io.js';
import { MSG_FRAME, MSG_KEYFRAME } from './stream-wire.js';
import { TurnTracker, type TrackedTurn, type TurnTrackerFeed } from './turn-tracker.js';

const start = (players: number | null = 1): GameEvent => ({ kind: 'game_start', t: 0, players });
const scores = (score: number, other = 0): GameEvent => ({ kind: 'current_scores', t: 0, scores: [score, other, 0, 0], player: 1, ball: 1 });
const ballEnd = (ball: number, extraBalls = 0): GameEvent => ({ kind: 'ball_end', t: 0, player: 1, ball, extraBalls });
const gameEnd = (score: number): GameEvent => ({ kind: 'game_end', t: 0, scores: [score, 0, 0, 0], players: 1 });

/** The wall clock when the game starts in these tests; the recorder began 30 s before. */
const GAME_START = 1_700_000_000_000;
const REC_START = GAME_START - 30_000;
/** The chunk time of a moment on the tests' wall clock. */
const chunkTime = (wallMs: number): number => (wallMs - REC_START) * 1000;

/** A recorder that does what the test says, and remembers what it was asked. */
class FakeRecorder implements GhostRecorderLike {
  readonly started: Promise<RecorderStarted>;
  /** Every boundary asked for, in order. */
  readonly asked: { settled: boolean; resolve: (startUs: number) => void; reject: (err: Error) => void }[] = [];
  stops = 0;
  /** The last chunk's time when the recorder is stopped. */
  durationUs = 0;
  lostFrames = 0;
  ended: RecorderResult | null = null;
  private begun: RecorderStarted | null = null;
  private resolveStarted: (s: RecorderStarted) => void = () => undefined;
  private rejectStarted: (err: Error) => void = () => undefined;
  private readonly problemCbs = new Set<(text: string) => void>();
  private readonly endedCbs = new Set<(r: RecorderResult) => void>();

  constructor() {
    this.started = new Promise((resolve, reject) => {
      this.resolveStarted = resolve;
      this.rejectStarted = reject;
    });
    this.started.catch(() => undefined);
  }

  begin(over: Partial<RecorderStarted> = {}): void {
    this.begun = { firstChunkWallMs: REC_START, usedArrivalTime: false, build: '10.8.0.9999.castcade-fake', ...over };
    this.resolveStarted(this.begun);
  }

  turnBoundary(): Promise<{ startUs: number }> {
    if (this.ended) return Promise.reject(new RecorderBoundaryError('The recording has ended.', this.ended.how !== 'failed'));
    return new Promise((resolve, reject) => {
      const entry = {
        settled: false,
        resolve: (startUs: number) => ((entry.settled = true), resolve({ startUs })),
        reject: (err: Error) => ((entry.settled = true), reject(err)),
      };
      this.asked.push(entry);
    });
  }

  stop(): Promise<RecorderResult> {
    this.stops++;
    if (!this.ended) this.end('stopped');
    return Promise.resolve(this.ended!);
  }

  /** The recorder ends: by a stop, the table's BYE, or a failure. */
  end(how: RecorderEnd, reason: string | null = null): void {
    this.ended = {
      how,
      reason,
      bytes: this.begun ? 1000 : 0,
      chunks: this.begun ? 10 : 0,
      frames: this.begun ? 8 : 0,
      durationUs: this.durationUs,
      maxGapUs: 7000,
      maxArrivalGapMs: 7,
      heldBytes: 0,
      turns: [],
      repairs: 0,
      connectionsLost: 0,
      lostFrames: this.lostFrames,
      seqBreaks: 0,
      timesHeld: 0,
      usedArrivalTime: this.begun?.usedArrivalTime ?? false,
      firstChunkWallMs: this.begun?.firstChunkWallMs ?? null,
    };
    if (!this.begun) this.rejectStarted(new Error(reason ?? 'ended'));
    for (const a of this.asked) if (!a.settled) a.reject(new RecorderBoundaryError(reason ?? 'The recording has ended.', how !== 'failed'));
    for (const cb of [...this.endedCbs]) cb(this.ended);
  }

  problem(text: string): void {
    for (const cb of [...this.problemCbs]) cb(text);
  }

  onProblem(cb: (text: string) => void): () => void {
    this.problemCbs.add(cb);
    return () => this.problemCbs.delete(cb);
  }

  onEnded(cb: (r: RecorderResult) => void): () => void {
    this.endedCbs.add(cb);
    return () => this.endedCbs.delete(cb);
  }
}

/** Let promise callbacks and the session's deferred steps run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A session over a real `TurnTracker` on a manual wall clock and a fake recorder that began 30 s before the game. */
async function session(ballsPerGame: number | null = 3, begin = true) {
  const clock = new ManualClock(GAME_START);
  const tracker = new TurnTracker({ clock, ballsPerGame });
  const recorder = new FakeRecorder();
  const recording = new GhostRecording({ source: tracker, recorder, castrecPath: 'C:/ghosts/game.castrec' });
  let outcome: GhostRecordingOutcome | null = null;
  void recording.done.then((o) => (outcome = o));
  if (begin) recorder.begin();
  await settle();
  /** Feed events; a number between them moves the clock that many milliseconds. Deferred steps run after each. */
  const play = async (...steps: Array<TurnTrackerFeed | number>): Promise<void> => {
    for (const s of steps) {
      if (typeof s === 'number') clock.advance(s);
      else tracker.feed(s);
      await settle();
    }
  };
  /** Answer the oldest boundary not answered yet with a KEYFRAME made `lagMs` after now. */
  const answer = async (lagMs = 5): Promise<number> => {
    const startUs = chunkTime(clock.now() + lagMs);
    recorder.asked.find((a) => !a.settled)!.resolve(startUs);
    await settle();
    return startUs;
  };
  return { clock, tracker, recorder, recording, play, answer, outcome: () => outcome };
}

describe('GhostRecording', () => {
  it('a three-ball game: a boundary at each ball end but the last, the turns placed in the file, the scores on the stream clock', async () => {
    const s = await session(3);
    await s.play(start(), 4000, scores(10_000), 5000, scores(25_000), 400, ballEnd(1));
    expect(s.recorder.asked).toHaveLength(0); // the ball end waits for its bonus
    await s.play(700, scores(31_000));
    expect(s.recorder.asked).toHaveLength(1);
    const k1 = await s.answer();
    await s.play(2000, scores(40_000), 100, ballEnd(2), 300, scores(45_000));
    expect(s.recorder.asked).toHaveLength(2);
    const k2 = await s.answer();
    s.recorder.durationUs = chunkTime(GAME_START + 15_000);
    await s.play(1500, scores(60_000), 50, ballEnd(3), gameEnd(72_000));

    expect(s.recorder.asked).toHaveLength(2); // the last ball's end is the game's: no KEYFRAME for a turn that never comes
    expect(s.recorder.stops).toBe(1);
    const o = s.outcome();
    if (!o?.ok) throw new Error(`not a ghost: ${JSON.stringify(o)}`);
    expect(o).toMatchObject({ finalScore: 72_000, castrecPath: 'C:/ghosts/game.castrec', firstChunkWallMs: REC_START, build: '10.8.0.9999.castcade-fake', problems: [] });
    expect(o.recorder.how).toBe('stopped');
    expect(k1).toBe(40_105_000);
    expect(o.turns).toEqual([
      // Turn 0 starts with the file, 30 s before the game: its scores are that much later on the stream.
      { ballNumber: 1, shootAgain: false, finalScore: 31_000, startUs: 0, endUs: k1, scores: [[0, 0], [34_000, 10_000], [39_000, 25_000], [40_100, 31_000]] },
      // Later turns start at a KEYFRAME made 5 ms after the turn began: their scores are that much earlier.
      { ballNumber: 2, shootAgain: false, finalScore: 45_000, startUs: k1, endUs: k2, scores: [[0, 31_000], [1_995, 40_000], [2_395, 45_000]] },
      { ballNumber: 3, shootAgain: false, finalScore: 72_000, startUs: k2, endUs: s.recorder.durationUs, scores: [[0, 45_000], [1_495, 60_000], [1_545, 72_000]] },
    ]);
  });

  it('balls per game unknown: the turn that began after the last ball is dropped, and the last ball ends at its KEYFRAME', async () => {
    const s = await session(null);
    await s.play(start(), 1000, scores(5_000), 100, ballEnd(1), 2000);
    const k1 = await s.answer();
    await s.play(1000, scores(9_000), 100, ballEnd(2), 2000); // the last ball, though nothing says so yet
    expect(s.recorder.asked).toHaveLength(2);
    const k2 = await s.answer();
    s.recorder.durationUs = chunkTime(GAME_START + 30_000);
    await s.play(15_000, gameEnd(12_000)); // the table counted a bonus for 15 s; it is in the final score and in no turn
    const o = s.outcome();
    if (!o?.ok) throw new Error(`not a ghost: ${JSON.stringify(o)}`);
    expect(o.finalScore).toBe(12_000);
    expect(o.turns.map((t) => [t.ballNumber, t.finalScore, t.startUs, t.endUs])).toEqual([
      [1, 5_000, 0, k1],
      [2, 9_000, k1, k2],
    ]);
  });

  it('the KEYFRAME of a turn that only began is still being made at the game end: the stop cancels it and the last turn ends with the file', async () => {
    const s = await session(null);
    await s.play(start(), 1000, scores(5_000), 100, ballEnd(1), 2000);
    expect(s.recorder.asked).toHaveLength(1);
    s.recorder.durationUs = 77_000_000;
    await s.play(500, gameEnd(5_500));
    const o = s.outcome();
    if (!o?.ok) throw new Error(`not a ghost: ${JSON.stringify(o)}`);
    expect(o.turns).toHaveLength(1);
    expect(o.turns[0]).toMatchObject({ startUs: 0, endUs: 77_000_000, finalScore: 5_000 });
    expect(s.recorder.asked[0]!.settled).toBe(true);
  });

  it('a KEYFRAME of a played turn is still being made at the game end: the end waits for it', async () => {
    const s = await session(3);
    await s.play(start(), 1000, scores(5_000), 100, ballEnd(1), 100, scores(6_000));
    expect(s.recorder.asked).toHaveLength(1);
    s.recorder.durationUs = chunkTime(GAME_START + 9_000);
    // Balls 2 and 3 are over before the first KEYFRAME is here.
    await s.play(100, ballEnd(2), 2000, 100, ballEnd(3), gameEnd(7_000));
    expect(s.recorder.asked).toHaveLength(2);
    expect(s.outcome()).toBeNull();
    expect(s.recorder.stops).toBe(0);
    const k1 = await s.answer();
    expect(s.outcome()).toBeNull();
    const k2 = await s.answer(6);
    const o = s.outcome();
    if (!o?.ok) throw new Error(`not a ghost: ${JSON.stringify(o)}`);
    expect(o.turns.map((t) => [t.startUs, t.endUs])).toEqual([
      [0, k1],
      [k1, k2],
      [k2, s.recorder.durationUs],
    ]);
  });

  it('shoot again: two turns with one ball number', async () => {
    const s = await session(3);
    await s.play(start(), 1000, scores(5_000), 100, ballEnd(1, 1), 100, scores(6_000));
    const k1 = await s.answer();
    await s.play(1000, scores(8_000), 100, ballEnd(1), 100, scores(9_000));
    await s.answer();
    await s.play(100, ballEnd(2), 100, scores(9_500));
    await s.answer();
    s.recorder.durationUs = chunkTime(GAME_START + 20_000);
    await s.play(100, ballEnd(3), gameEnd(9_900));
    const o = s.outcome();
    if (!o?.ok) throw new Error(`not a ghost: ${JSON.stringify(o)}`);
    expect(o.turns.map((t) => [t.ballNumber, t.shootAgain])).toEqual([[1, true], [1, false], [2, false], [3, false]]);
    expect(o.turns[1]!.startUs).toBe(k1);
  });

  it('a boundary that gets no KEYFRAME fails the recording, in the recorder\'s words, and stops the recorder', async () => {
    const s = await session(3);
    await s.play(start(), 1000, scores(5_000), 100, ballEnd(1), 100, scores(6_000));
    s.recorder.asked[0]!.reject(new RecorderBoundaryError('No full picture of the table could be taken where the turn starts: the table did not answer a new connection within 15 s.', false));
    await settle();
    expect(s.outcome()).toEqual({
      ok: false,
      reason: 'The game cannot be saved as a ghost. No full picture of the table could be taken where the turn starts: the table did not answer a new connection within 15 s.',
      problems: [],
      castrecPath: 'C:/ghosts/game.castrec',
    });
    expect(s.recorder.stops).toBe(1);
    // The game goes on at the table; the recording does not.
    await s.play(1000, ballEnd(2), 2000, ballEnd(3), gameEnd(7_000));
    expect(s.recorder.asked).toHaveLength(1);
  });

  it("the tracker's refusal fails the recording in the tracker's words", async () => {
    const s = await session(3);
    await s.play(start(), 1000, scores(5_000, 300));
    expect(s.outcome()).toMatchObject({ ok: false, reason: 'A ghost is recorded from a one-player game, and a second player joined this one.' });
    expect(s.recorder.stops).toBe(1);

    const left = await session(3);
    await left.play(start(), 1000, { kind: 'table_exit' });
    expect(left.outcome()).toMatchObject({ ok: false, reason: 'The game was not played to its end, so it cannot be saved as a ghost.' });
  });

  it('a source that has already refused fails at once', async () => {
    const clock = new ManualClock(GAME_START);
    const tracker = new TurnTracker({ clock });
    tracker.feed(start(2));
    const recorder = new FakeRecorder();
    const o = await new GhostRecording({ source: tracker, recorder, castrecPath: 'x' }).done;
    expect(o).toMatchObject({ ok: false, reason: 'A ghost is recorded from a one-player game, and this game has 2 players.' });
    expect(recorder.stops).toBe(1);
  });

  it('a recorder that fails mid-game fails the recording with its reason and its problems', async () => {
    const s = await session(3);
    await s.play(start(), 1000, scores(5_000));
    s.recorder.problem('The connection the recording reads the table from was lost: read ECONNRESET.');
    s.recorder.end('failed', 'The connection to the table was lost and could not be made again: connect ECONNREFUSED.');
    await settle();
    expect(s.outcome()).toEqual({
      ok: false,
      reason: 'The connection to the table was lost and could not be made again: connect ECONNREFUSED.',
      problems: ['The connection the recording reads the table from was lost: read ECONNRESET.'],
      castrecPath: 'C:/ghosts/game.castrec',
    });
  });

  it('the table is closed: the source says whether the game was whole', async () => {
    // Closed after the game's end, whose events were still on their way from the journal: a ghost.
    const whole = await session(null);
    await whole.play(start(), 1000, scores(5_000), 100, ballEnd(1), 2000);
    const k1 = await whole.answer();
    await whole.play(1000, scores(7_000), 100, ballEnd(2));
    whole.recorder.durationUs = chunkTime(GAME_START + 6_000);
    whole.recorder.end('bye');
    await settle();
    expect(whole.outcome()).toBeNull();
    await whole.play(50, gameEnd(7_500));
    const o = whole.outcome();
    if (!o?.ok) throw new Error(`not a ghost: ${JSON.stringify(o)}`);
    expect(o.recorder.how).toBe('bye');
    expect(o.turns.map((t) => [t.startUs, t.endUs, t.finalScore])).toEqual([
      [0, k1, 5_000],
      [k1, whole.recorder.durationUs, 7_500],
    ]);

    // Closed in the middle of a ball: the tracker's refusal is the reason.
    const left = await session(null);
    await left.play(start(), 1000, scores(5_000));
    left.recorder.end('bye');
    await settle();
    expect(left.outcome()).toBeNull();
    await left.play(200, { kind: 'table_exit' });
    expect(left.outcome()).toMatchObject({ ok: false, reason: 'The game was not played to its end, so it cannot be saved as a ghost.' });
  });

  it('a recorder stopped by someone else before the game ended fails the recording', async () => {
    const s = await session(3);
    await s.play(start(), 1000, scores(5_000));
    s.recorder.end('stopped');
    await settle();
    expect(s.outcome()).toMatchObject({ ok: false, reason: 'The recording was stopped before the game ended.' });
  });

  it('a ball that ends before the recording began fails it; a game that only starts before it is noted', async () => {
    const early = await session(3, false);
    await early.play(start(), 1000, scores(5_000), 100, ballEnd(1), 2000);
    expect(early.outcome()).toMatchObject({ ok: false, reason: 'A ball ended before the recording of the table had begun, so the game cannot be saved as a ghost.' });

    const late = await session(3, false);
    await late.play(start(), 1000);
    late.recorder.begin({ firstChunkWallMs: GAME_START + 1_000 });
    await settle();
    await late.play(1000, scores(5_000), 100, ballEnd(1), 100, scores(6_000));
    await late.answer();
    await late.play(100, ballEnd(2), 100, scores(6_500));
    await late.answer();
    late.recorder.durationUs = 9_000_000;
    await late.play(100, ballEnd(3), gameEnd(7_000));
    const o = late.outcome();
    if (!o?.ok) throw new Error(`not a ghost: ${JSON.stringify(o)}`);
    expect(o.problems).toEqual(['The game started before the recording of the table had begun: the first moments of ball 1 are not in it.']);
    expect(o.turns[0]!.scores).toEqual([[0, 0], [1_000, 5_000], [1_200, 6_000]]);
  });

  it('a recorder that never begins fails the recording with why', async () => {
    const s = await session(3, false);
    s.recorder.end('failed', "The table's stream could not be opened: connect ECONNREFUSED 127.0.0.1:5.");
    await settle();
    expect(s.outcome()).toMatchObject({ ok: false, reason: "The table's stream could not be opened: connect ECONNREFUSED 127.0.0.1:5." });
  });

  it('cancel stops the recorder and fails the recording', async () => {
    const s = await session(3);
    await s.play(start(), 1000, scores(5_000));
    s.recording.cancel();
    await settle();
    expect(s.outcome()).toMatchObject({ ok: false, reason: 'The recording was cancelled.' });
    expect(s.recorder.stops).toBe(1);
  });

  it('lost frames and arrival-time stamps are said among the problems of a ghost', async () => {
    const clock = new ManualClock(GAME_START);
    const tracker = new TurnTracker({ clock, ballsPerGame: 1 });
    const recorder = new FakeRecorder();
    const recording = new GhostRecording({ source: tracker, recorder, castrecPath: 'x' });
    recorder.begin({ usedArrivalTime: true });
    await settle();
    recorder.lostFrames = 12;
    recorder.durationUs = 40_000_000;
    tracker.feed(start());
    clock.advance(1000);
    tracker.feed(scores(100));
    tracker.feed(ballEnd(1));
    tracker.feed(gameEnd(200));
    const o = await recording.done;
    if (!o.ok) throw new Error(o.reason);
    expect(o.problems).toEqual([
      "This table's build does not time its frames by its own clock; the recording is timed by when they arrived.",
      '12 frames of the game are missing from the recording; a replay jumps there.',
    ]);
    expect(o.turns).toHaveLength(1);
  });
});

describe('scoresOnStream', () => {
  const turn = (beganAt: number, list: [number, number][]): TrackedTurn => ({ ballNumber: 1, shootAgain: false, finalScore: 0, beganAt, endedAt: beganAt, scores: list });

  it('keeps the first entry at 0, never goes back and never past the turn', () => {
    // The turn began 2 s before its KEYFRAME (a boundary that took long): early scores land on 0.
    expect(scoresOnStream(turn(10_000, [[0, 5], [500, 6], [1_900, 7], [2_600, 8], [9_000, 9]]), 2_000_000, 5_000_000, 10_000)).toEqual([[0, 5], [0, 6], [0, 7], [600, 8], [3_000, 9]]);
    expect(scoresOnStream(turn(10_000, [[0, 5]]), 0, 0, 10_000)).toEqual([[0, 5]]);
  });
});

// ------------------------------------------------------------------------------- end to end --

describe('a game recorded end to end', () => {
  const root = mkdtempSync(join(tmpdir(), 'castcade-ghost-game-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('tracker, session, recorder and a player on loopback: the turns of the outcome read back from the file', async () => {
    const player = await FakeForkPlayer.listen({ deflateKeyframes: true });
    const file = join(root, 'game.castrec');
    const recorder = recordInProcess({ port: player.port, partCount: player.partCount, hash: player.hash, tableFile: 'Table.vpx', companionBuild: 'Castcade test', file });
    const tracker = new TurnTracker({ clock: realClock, ballsPerGame: 3, settleMs: 40 });
    const recording = new GhostRecording({ source: tracker, recorder, castrecPath: file });
    await recorder.started;
    player.run(2, 3);
    const more = (count: number): Promise<void> => {
      const target = player.seq + count;
      return until(() => player.seq >= target);
    };

    await more(30); // the table before the game: part of turn 0
    tracker.feed(start());
    await more(30);
    tracker.feed(scores(10_000));
    await more(10);
    tracker.feed(ballEnd(1)); // settles by itself after 40 ms
    await until(() => player.connections === 2 && player.watching >= 1);
    await more(30);
    tracker.feed(scores(20_000));
    tracker.feed(ballEnd(2));
    tracker.feed(scores(21_000)); // the bonus settles the ball end at once
    await until(() => player.connections === 3);
    await more(30);
    tracker.feed(scores(30_000));
    tracker.feed(ballEnd(3));
    tracker.feed(gameEnd(33_000));

    const o = await recording.done;
    player.pause();
    if (!o.ok) throw new Error(o.reason);
    expect(o.problems).toEqual([]);
    expect(o.finalScore).toBe(33_000);
    expect(o.build).toBe(player.build);
    expect(o.recorder).toMatchObject({ how: 'stopped', repairs: 0, lostFrames: 0, usedArrivalTime: false });
    expect(o.turns.map((t) => [t.ballNumber, t.finalScore])).toEqual([[1, 10_000], [2, 21_000], [3, 33_000]]);
    expect(player.connections).toBe(3); // no KEYFRAME for a turn after the last ball

    const index = indexCastrec(readFileSync(file));
    expect(index.problem).toBeNull();
    expect(index.header.closed).toBe(true);
    expect(o.turns[0]!.startUs).toBe(0);
    expect(o.turns[2]!.endUs).toBe(index.durationUs);
    let total = 0;
    o.turns.forEach((t, i) => {
      if (i > 0) expect(t.startUs).toBe(o.turns[i - 1]!.endUs);
      const turn = turnChunks(index, t).chunks;
      expect(turn[0]!.type).toBe(MSG_KEYFRAME);
      expect(turn.slice(1).every((c) => c.type === MSG_FRAME)).toBe(true);
      expect(turn.length).toBeGreaterThan(10);
      total += turn.length;
      // Every score lies inside its turn.
      expect(t.scores[0]![0]).toBe(0);
      expect(t.scores.at(-1)![0]).toBeLessThanOrEqual((t.endUs - t.startUs) / 1000);
    });
    expect(total).toBe(index.chunks.length - 1);

    // The turns as a manifest holds them pass the package's own checks.
    const manifest = {
      format: 1,
      ghostId: 'test',
      recordedAt: new Date(o.firstChunkWallMs).toISOString(),
      player: { displayName: 'A', publicKey: Buffer.alloc(32, 1).toString('base64') },
      table: { title: 'T', fileName: 'Table.vpx', fileHash: 'a'.repeat(64), vpsGame: null, rom: null, stream: { protocol: index.header.protocol, partCount: index.header.partCount, hash: index.header.hash, build: o.build } },
      ballsPerGame: 3,
      turns: o.turns,
      finalScore: o.finalScore,
      audio: {},
      witness: { scoreRef: null },
      members: { 'game.castrec': { bytes: index.fileBytes, sha256: 'b'.repeat(64) } },
      signature: 'c2ln',
    };
    expect(validateManifest(manifest)).toEqual([]);
    await player.kill();
  });
});
