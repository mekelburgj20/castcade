/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §3.3): the solo driver of a recording. The witness detector's
 * game events go in, the `TurnSource` events of `ghost/types.ts` come out, and each turn keeps its score timeline.
 * One tracker follows one game, from its `game_start` to its end; a new game takes a new tracker.
 *
 * A turn is what a grant is in a match, and it ends as the match ends a local player's ball
 * (`match/controller.ts` `take`, `flushBallEnd`): a `ball_end` waits for the end-of-ball bonus, which is the next
 * `current_scores`, or 2 s, or the game's end, and only then is the turn over, with the score as it stands then. A
 * second `ball_end` while the first waits changes nothing. `extraBalls` above 0 at the ball end is shoot-again: the
 * next turn has the same ball number. The score is player 1's (`scores[0]`), cleaned as the controller cleans it.
 *
 * What follows a turn's end:
 * - the game ended with it (`game_end`), or it was the last ball (`ballsPerGame` given, the ball's number has reached
 *   it and there is no shoot-again): the game is over, as a player's game in a match is over with its last BALL_END,
 *   whatever the table does after;
 * - otherwise the next turn begins at once, as the next grant would.
 *
 * Without `ballsPerGame` the tracker cannot know the last ball before the table says the game ended, so a turn may
 * have begun that the table never played (on the recorded Iron Maiden journal the game's end comes 15 s after the
 * last ball's). The rule for it, here and for every listener: **a turn that began and got no `onBallEnded` before
 * `onGameEnded` is not part of the game.** What the table scored meanwhile is in the game's final score and in no
 * turn. Only a game with no ball end at all keeps its one open turn: it ends, with `onBallEnded`, at the game's end.
 *
 * With `ballsPerGame` the game is over 2 s after the last ball's end at the latest, so a bonus the table counts up
 * for longer than that is not in the final score. That is the match's rule too (`controller.ts`: a `game_end` after
 * this player's last BALL_END reports nothing), and it is why a ghost's score is the score a match would have given.
 *
 * Version 1 records a one-player game. A game that shows a second player (the start's player count, a ball or a
 * score of player 2, the end's player count) is refused; so is a game started again before its end, and one left
 * before its end. A refusal is a value (`feed` returns it, `refusal` keeps it, `onRefused` fires once), never a
 * throw: the game on the table goes on, only the recording does not.
 *
 * Pure: the timer is the `Clock`'s (`match/clock.ts`; a `ManualClock` in tests).
 */
import type { Clock, TimerHandle } from '../match/clock.js';
import type { GameEvent } from '../witness/journal-detector.js';
import type { GhostTurn, TurnSource } from './types.js';

/** How long a ball end waits for its bonus score: the match's own (`DEFAULT_SETTLE_MS` in `match/controller.ts`). */
export const BALL_END_SETTLE_MS = 2000;

/** The controller's score bound (`cleanScore`). */
const MAX_SCORE = 10 ** 12;

/** What the tracker is fed: the detector's game events, and the table's exit. */
export type TurnTrackerFeed = GameEvent | { kind: 'table_exit' };

export interface TurnTrackerOptions {
  clock: Clock;
  /** The game's balls. Given, the last ball's end ends the game; null or absent, only the table's `game_end` does. */
  ballsPerGame?: number | null;
  /** `BALL_END_SETTLE_MS` unless a test wants less. */
  settleMs?: number;
}

/** Why a game cannot be a ghost. `message` is for the player, in plain words. */
export interface TurnTrackerRefusal {
  code: 'more_than_one_player' | 'restarted' | 'abandoned';
  message: string;
}

/** One finished turn, on the tracker's clock. */
export interface TrackedTurn {
  ballNumber: number;
  shootAgain: boolean;
  /** Cumulative score when the turn ended. */
  finalScore: number;
  /** `Clock.now()` when the turn began and when it ended. */
  beganAt: number;
  endedAt: number;
  /** `[milliseconds since the turn began, score]`: the score at the turn's start, then every change. */
  scores: [number, number][];
}

export type TurnTrackerStatus = 'waiting' | 'playing' | 'ended' | 'refused';

interface OpenTurn {
  ballNumber: number;
  beganAt: number;
  scores: [number, number][];
}

function cleanScore(v: number | null | undefined): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  return Math.min(MAX_SCORE, Math.max(0, Math.round(v)));
}

/** A second player shows in a score list: any score after the first that is above 0. */
function othersScored(scores: readonly (number | null)[]): boolean {
  return scores.some((s, i) => i > 0 && s !== null && s > 0);
}

/** A tracked turn as the package's manifest holds it, once the recorder knows its place in the recording. */
export function toGhostTurn(turn: TrackedTurn, startUs: number, endUs: number): GhostTurn {
  return { ballNumber: turn.ballNumber, shootAgain: turn.shootAgain, finalScore: turn.finalScore, startUs, endUs, scores: turn.scores.map(([ms, score]) => [ms, score]) };
}

export class TurnTracker implements TurnSource {
  private readonly clock: Clock;
  private readonly ballsPerGame: number | null;
  private readonly settleMs: number;
  private state: TurnTrackerStatus = 'waiting';
  private score = 0;
  private open: OpenTurn | null = null;
  /** A ball end waiting for its bonus score. */
  private pending: { shootAgain: boolean; timer: TimerHandle } | null = null;
  private readonly done: TrackedTurn[] = [];
  private refused: TurnTrackerRefusal | null = null;
  private readonly began = new Set<(t: { ballNumber: number }) => void>();
  private readonly scored = new Set<(score: number) => void>();
  private readonly ended = new Set<(b: { ballNumber: number; finalScore: number; shootAgain: boolean }) => void>();
  private readonly over = new Set<(g: { finalScore: number }) => void>();
  private readonly refusals = new Set<(r: TurnTrackerRefusal) => void>();

  constructor(opts: TurnTrackerOptions) {
    this.clock = opts.clock;
    this.ballsPerGame = opts.ballsPerGame ?? null;
    this.settleMs = opts.settleMs ?? BALL_END_SETTLE_MS;
  }

  onTurnBegan(cb: (t: { ballNumber: number }) => void): () => void {
    this.began.add(cb);
    return () => this.began.delete(cb);
  }

  onScore(cb: (score: number) => void): () => void {
    this.scored.add(cb);
    return () => this.scored.delete(cb);
  }

  onBallEnded(cb: (b: { ballNumber: number; finalScore: number; shootAgain: boolean }) => void): () => void {
    this.ended.add(cb);
    return () => this.ended.delete(cb);
  }

  onGameEnded(cb: (g: { finalScore: number }) => void): () => void {
    this.over.add(cb);
    return () => this.over.delete(cb);
  }

  /** The game cannot be a ghost. Fires once; nothing fires after it. */
  onRefused(cb: (r: TurnTrackerRefusal) => void): () => void {
    this.refusals.add(cb);
    return () => this.refusals.delete(cb);
  }

  /** `waiting` for a game's start, `playing`, `ended` (the game is whole: `turns()`), or `refused`. */
  get status(): TurnTrackerStatus {
    return this.state;
  }

  get refusal(): TurnTrackerRefusal | null {
    return this.refused;
  }

  /** The player's score as last read. */
  get currentScore(): number {
    return this.score;
  }

  /** The turns that have ended, in order. */
  turns(): TrackedTurn[] {
    return this.done.map((t) => ({ ...t, scores: t.scores.map(([ms, score]) => [ms, score] as [number, number]) }));
  }

  /**
   * One event in. Returns the refusal when this game cannot be a ghost (now, or since an earlier event), else null.
   * Events before the game's start and after its end change nothing.
   */
  feed(ev: TurnTrackerFeed): TurnTrackerRefusal | null {
    if (this.state === 'refused') return this.refused;
    if (this.state === 'ended') return null;
    if (this.state === 'waiting') {
      if (ev.kind !== 'game_start') return null;
      if ((ev.players ?? 1) > 1) return this.refuse(morePlayers(ev.players));
      this.state = 'playing';
      this.beginTurn(1);
      return null;
    }
    switch (ev.kind) {
      case 'game_start':
        return this.refuse({ code: 'restarted', message: 'The game was started again before it ended, so it cannot be saved as a ghost.' });
      case 'current_scores':
        if ((ev.player ?? 1) > 1 || othersScored(ev.scores)) return this.refuse(morePlayers(null));
        this.takeScore(ev.scores[0]);
        if (this.pending) this.endTurn(false);
        return null;
      case 'ball_end':
        if ((ev.player ?? 1) > 1) return this.refuse(morePlayers(null));
        // The same end twice while the first waits for its bonus score; or an end with no turn open.
        if (this.pending || !this.open) return null;
        this.pending = { shootAgain: (ev.extraBalls ?? 0) > 0, timer: this.clock.setTimeout(() => this.endTurn(false), this.settleMs) };
        return null;
      case 'game_end': {
        if ((ev.players ?? 1) > 1 || othersScored(ev.scores)) return this.refuse(morePlayers(ev.players));
        this.takeScore(ev.scores[0]);
        // No ball end is waiting. The open turn ends with the game only when it is the game's one turn (no ball end
        // was ever read); after a ball end it is a turn the table never played, and it is dropped.
        if (!this.pending && this.open && this.done.length === 0) this.pending = { shootAgain: false, timer: null };
        if (this.pending) {
          this.endTurn(true);
          return null;
        }
        this.open = null;
        this.finish();
        return null;
      }
      case 'game_abandoned':
      case 'table_exit':
        return this.refuse({ code: 'abandoned', message: 'The game was not played to its end, so it cannot be saved as a ghost.' });
    }
  }

  /** Stop the settle timer. For a tracker that is thrown away mid-game. */
  close(): void {
    this.clearPending();
  }

  private beginTurn(ballNumber: number): void {
    this.open = { ballNumber, beganAt: this.clock.now(), scores: [[0, this.score]] };
    for (const cb of [...this.began]) cb({ ballNumber });
  }

  private takeScore(v: number | null | undefined): void {
    const score = cleanScore(v);
    if (score === null || score === this.score) return;
    this.score = score;
    const turn = this.open;
    if (!turn) return;
    const last = turn.scores[turn.scores.length - 1];
    // A wall clock may step back; the timeline never does.
    turn.scores.push([Math.max(last ? last[0] : 0, this.clock.now() - turn.beganAt), score]);
    for (const cb of [...this.scored]) cb(score);
  }

  /** The waiting ball end is settled: the turn is over with the score as it stands. `gameOver`: the table's game ended with it. */
  private endTurn(gameOver: boolean): void {
    const p = this.pending;
    const turn = this.open;
    if (!p || !turn) return;
    this.clearPending();
    this.open = null;
    const ended: TrackedTurn = { ballNumber: turn.ballNumber, shootAgain: p.shootAgain, finalScore: this.score, beganAt: turn.beganAt, endedAt: this.clock.now(), scores: turn.scores };
    this.done.push(ended);
    for (const cb of [...this.ended]) cb({ ballNumber: ended.ballNumber, finalScore: ended.finalScore, shootAgain: ended.shootAgain });
    if (gameOver || (!p.shootAgain && this.ballsPerGame !== null && turn.ballNumber >= this.ballsPerGame)) this.finish();
    else this.beginTurn(p.shootAgain ? turn.ballNumber : turn.ballNumber + 1);
  }

  private finish(): void {
    this.state = 'ended';
    for (const cb of [...this.over]) cb({ finalScore: this.score });
  }

  private refuse(r: TurnTrackerRefusal): TurnTrackerRefusal {
    this.clearPending();
    this.open = null;
    this.state = 'refused';
    this.refused = r;
    for (const cb of [...this.refusals]) cb(r);
    return r;
  }

  private clearPending(): void {
    if (this.pending && this.pending.timer !== null) this.clock.clearTimeout(this.pending.timer);
    this.pending = null;
  }
}

function morePlayers(players: number | null): TurnTrackerRefusal {
  return {
    code: 'more_than_one_player',
    message:
      players !== null && players > 1
        ? `A ghost is recorded from a one-player game, and this game has ${players} players.`
        : 'A ghost is recorded from a one-player game, and a second player joined this one.',
  };
}
