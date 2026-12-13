/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §3.2-3.3): one recording session. It ties what says where the
 * turns are (a `TurnSource`; the solo one is `TurnTracker`) to what writes the stream (`recorder-host.ts`, behind an
 * interface here), and at the game's end gives what the package's manifest needs: the turns with their place in
 * `game.castrec`, the final score, and when the stream began on the wall clock.
 *
 * The recorder is started by the caller, before the game: its first KEYFRAME is turn 0's, at chunk time 0, so turn 0
 * holds whatever the table showed from then on (the caller starts it close to the game's start, not at the table's
 * load). From there:
 * - turn 0 beginning asks for nothing;
 * - a ball end is a turn boundary: the recorder is asked for a KEYFRAME, which is where the next turn starts and
 *   this one ends;
 * - the game's end stops the recorder. A turn that began and got no ball end before it is not part of the game
 *   (design §3.3): its KEYFRAME stays in the file, no turn points at it, and the turn before it ends there;
 * - the last ball's end comes with the game's end in one go when the balls per game are known: then no boundary is
 *   asked for, and the last turn ends with the file.
 *
 * **Where the cut falls.** A ball end is said when the detector has read it and its bonus has settled: up to 2 s
 * after the ball left the playfield (`BALL_END_SETTLE_MS`), and the journal is a little behind the table besides.
 * By then the table may have served the next ball. So what a challenger sees is: the recorded ball drains, the bonus
 * counts, perhaps the next ball rolls into the shooter lane, and there the turn ends and their own table comes
 * back; the ghost's next turn begins with that ball where it lay, or already on its way if the recorded player
 * plunged at once. Nothing is lost and nothing is shown twice: the cut is one point in one stream. It is only not
 * the instant the ball drained.
 *
 * **Score timeline.** The source times each score from when its turn began, on the wall clock. The manifest wants
 * milliseconds from the turn's KEYFRAME, which for turn 0 is earlier (the recorder ran before the game began) and
 * for later turns a few milliseconds later (the KEYFRAME is asked for when the turn begins). So each score is moved
 * to the stream's time through the wall clock: chunk time 0 is `firstChunkWallMs`, and the stream's clock runs as
 * the wall clock does (the fork's stamp runs on through a pause, `CastcadeTimeline.h` `PlayStamp`). The source's
 * clock must therefore be the wall clock (`realClock`). A turn's first entry, the score it began with, stays at 0.
 *
 * **What fails a recording**, each in plain words: the source's own refusal (more than one player, a game started
 * again or left); a turn boundary that got no KEYFRAME (a ghost with a turn that cannot be started is not made); a
 * recorder that failed; a ball that ended before the recording had begun. The recorder ending because the table was
 * closed is not by itself a failure: the game's last events may still be on their way from the journal, and the
 * source says whether the game was whole.
 *
 * Pure: no I/O of its own, no timer.
 */
import { RecorderBoundaryError, type GhostRecorder, type RecorderStarted } from './recorder-host.js';
import type { RecorderResult } from './recorder-io.js';
import { toGhostTurn, type TrackedTurn, type TurnTrackerRefusal } from './turn-tracker.js';
import type { GhostTurn, TurnSource } from './types.js';

/**
 * What a recording needs of its turn source beyond `TurnSource` (`types.ts`, which this file may not change): the
 * finished turns with their score timelines, and the refusal. `TurnTracker` is one.
 */
export interface RecordingTurnSource extends TurnSource {
  /** The turns that have ended, in order; the one an `onBallEnded` is about is already the last. */
  turns(): TrackedTurn[];
  /** The game cannot be a ghost. Fires once. */
  onRefused(cb: (r: TurnTrackerRefusal) => void): () => void;
  readonly refusal: TurnTrackerRefusal | null;
}

/** The recorder as a session uses it (`GhostRecorder`; a fake in tests). */
export type GhostRecorderLike = Pick<GhostRecorder, 'started' | 'turnBoundary' | 'stop' | 'onProblem' | 'onEnded'>;

export interface GhostRecordingOptions {
  source: RecordingTurnSource;
  /** Already started, or starting. */
  recorder: GhostRecorderLike;
  /** The file the recorder writes: handed on in the outcome. */
  castrecPath: string;
}

/** A whole game, ready for the package. */
export interface GhostRecordingData {
  ok: true;
  turns: GhostTurn[];
  finalScore: number;
  castrecPath: string;
  /** The wall clock (Unix ms) at chunk time 0: what the sound tracks' `offsetMs` is taken against (design §3.4). */
  firstChunkWallMs: number;
  /** The player's (the fork's) build string: the manifest's `table.stream.build`. */
  build: string;
  /** What went less than well without failing the recording, in plain words, for the log. */
  problems: string[];
  /** The recorder's own account: file size, chunk count, repairs, lost frames, the longest gap, `usedArrivalTime`. */
  recorder: RecorderResult;
}

export interface GhostRecordingFailure {
  ok: false;
  /** For the player. */
  reason: string;
  problems: string[];
  /** The file is closed and is the caller's to delete; it may not exist. */
  castrecPath: string;
}

export type GhostRecordingOutcome = GhostRecordingData | GhostRecordingFailure;

/** A turn's scores as the manifest holds them: `[ms since the turn's KEYFRAME, score]`, never going back, never past the turn. */
export function scoresOnStream(turn: TrackedTurn, startUs: number, endUs: number, firstChunkWallMs: number): [number, number][] {
  const startWallMs = firstChunkWallMs + startUs / 1000;
  const lengthMs = Math.max(0, Math.floor((endUs - startUs) / 1000));
  let at = 0;
  return turn.scores.map(([ms, score], i) => {
    if (i > 0) at = Math.max(at, Math.min(lengthMs, Math.round(turn.beganAt + ms - startWallMs)));
    return [at, score];
  });
}

export class GhostRecording {
  /** Resolves once, when the game is whole or the recording has failed; the recorder is stopped and the file closed by then. */
  readonly done: Promise<GhostRecordingOutcome>;

  private readonly source: RecordingTurnSource;
  private readonly recorder: GhostRecorderLike;
  private readonly castrecPath: string;
  private readonly problems: string[] = [];
  private readonly unsubscribe: (() => void)[] = [];
  private resolve: (o: GhostRecordingOutcome) => void = () => undefined;
  private begun: RecorderStarted | null = null;
  /** `starts[i]`: the chunk time of the KEYFRAME turn `i` starts at. A hole is a boundary not (yet) made. */
  private readonly starts: (number | undefined)[] = [];
  /** `boundaries[j]`: the request for the KEYFRAME turn `j` starts at (from 1); settles either way, never rejects. */
  private readonly boundaries: (Promise<void> | undefined)[] = [];
  private readonly finished: TrackedTurn[] = [];
  private turnsBegun = 0;
  private gameOver: { finalScore: number } | null = null;
  /** The outcome is decided (it may still wait for the recorder to stop). */
  private decided = false;

  constructor(opts: GhostRecordingOptions) {
    this.source = opts.source;
    this.recorder = opts.recorder;
    this.castrecPath = opts.castrecPath;
    this.done = new Promise((resolve) => (this.resolve = resolve));

    this.recorder.started.then(
      (s) => {
        this.begun = s;
        this.starts[0] = 0;
        if (s.usedArrivalTime) this.problems.push("This table's build does not time its frames by its own clock; the recording is timed by when they arrived.");
      },
      // Why it never began is the recorder's end, below.
      () => undefined,
    );
    this.unsubscribe.push(
      this.recorder.onProblem((text) => this.problems.push(text)),
      this.recorder.onEnded((r) => this.onRecorderEnded(r)),
      this.source.onTurnBegan(() => this.onTurnBegan()),
      this.source.onBallEnded(() => this.onBallEnded()),
      this.source.onGameEnded((g) => this.onGameEnded(g)),
      this.source.onRefused((r) => this.fail(r.message)),
    );
    if (this.source.refusal !== null) this.fail(this.source.refusal.message);
  }

  /** Give the recording up (the player said so, the lobby closed). */
  cancel(reason = 'The recording was cancelled.'): void {
    this.fail(reason);
  }

  private onTurnBegan(): void {
    if (this.turnsBegun++ === 0 && this.begun === null) this.problems.push('The game started before the recording of the table had begun: the first moments of ball 1 are not in it.');
  }

  private onBallEnded(): void {
    if (this.decided || this.gameOver !== null) return;
    const index = this.finished.length;
    const turn = this.source.turns()[index];
    if (!turn) return this.fail("The game's turns could not be followed, so it cannot be saved as a ghost.");
    if (this.begun === null) return this.fail('A ball ended before the recording of the table had begun, so the game cannot be saved as a ghost.');
    this.finished.push(turn);
    // The game's end may come in this same step (the last ball, when the balls per game are known): then no turn
    // follows and no KEYFRAME is asked for. So the boundary is asked for once the step is over.
    queueMicrotask(() => {
      if (!this.decided && this.gameOver === null) this.askBoundary(index + 1);
    });
  }

  private askBoundary(next: number): void {
    this.boundaries[next] = this.recorder.turnBoundary().then(
      ({ startUs }) => {
        this.starts[next] = startUs;
      },
      (err: unknown) => {
        // Cancelled: the recording ended first (the table closed, or this session stopped it); whether the game is
        // whole is not decided here. After the game's end: the turn is one the game never played.
        if ((err instanceof RecorderBoundaryError && err.cancelled) || this.gameOver !== null) return;
        this.fail(`The game cannot be saved as a ghost. ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  }

  private onGameEnded(g: { finalScore: number }): void {
    if (this.decided || this.gameOver !== null) return;
    this.gameOver = g;
    void this.finish(g.finalScore);
  }

  private onRecorderEnded(r: RecorderResult): void {
    if (this.decided || this.gameOver !== null) return;
    if (r.how === 'failed') this.fail(r.reason ?? 'The recording of the table failed.');
    else if (r.how === 'stopped') this.fail('The recording was stopped before the game ended.');
    // 'bye', the table was closed: the source says whether the game was whole (its end, or its refusal as a game left).
  }

  private async finish(finalScore: number): Promise<void> {
    // The KEYFRAMEs of the turns that were played are waited for; the one of a turn that only began is not (the stop
    // cancels it if it is still being made).
    await Promise.all(this.boundaries.slice(0, this.finished.length));
    if (this.decided) return;
    this.decided = true;
    let result: RecorderResult;
    try {
      result = await this.recorder.stop();
    } catch (err) {
      return this.conclude({ ok: false, reason: `The recording could not be closed: ${err instanceof Error ? err.message : String(err)}`, problems: this.problems, castrecPath: this.castrecPath });
    }
    const failure = (reason: string): void => this.conclude({ ok: false, reason, problems: this.problems, castrecPath: this.castrecPath });
    if (result.how === 'failed') return failure(result.reason ?? 'The recording of the table failed.');
    const begun = this.begun;
    if (begun === null || result.chunks === 0) return failure('The recording of the table never began, so there is nothing to save.');
    if (this.finished.length === 0) return failure('No ball was played to its end, so there is nothing to save.');
    const turns: GhostTurn[] = [];
    for (let i = 0; i < this.finished.length; i++) {
      const turn = this.finished[i]!;
      const startUs = this.starts[i];
      if (startUs === undefined) return failure(`The game cannot be saved as a ghost: no full picture of the table was taken where turn ${i + 1} (ball ${turn.ballNumber}) starts.`);
      const endUs = Math.max(startUs, this.starts[i + 1] ?? result.durationUs);
      turns.push(toGhostTurn({ ...turn, scores: scoresOnStream(turn, startUs, endUs, begun.firstChunkWallMs) }, startUs, endUs));
    }
    if (result.lostFrames > 0) this.problems.push(`${result.lostFrames} frame${result.lostFrames === 1 ? '' : 's'} of the game are missing from the recording; a replay jumps there.`);
    this.conclude({ ok: true, turns, finalScore, castrecPath: this.castrecPath, firstChunkWallMs: begun.firstChunkWallMs, build: begun.build, problems: this.problems, recorder: result });
  }

  private fail(reason: string): void {
    if (this.decided) return;
    this.decided = true;
    const outcome: GhostRecordingFailure = { ok: false, reason, problems: this.problems, castrecPath: this.castrecPath };
    // The file is closed before anyone is told, so that it can be deleted.
    void this.recorder.stop().then(
      () => this.conclude(outcome),
      () => this.conclude(outcome),
    );
  }

  private conclude(outcome: GhostRecordingOutcome): void {
    for (const off of this.unsubscribe.splice(0)) off();
    this.resolve(outcome);
  }
}
