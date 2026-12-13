/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §7): the interfaces the parts of `ghost/` meet at.
 * Types only; no code.
 */

/** What drives a recording: the solo detector (version 1) or the match controller (Rally, WORK A19.9). */
export interface TurnSource {
  /** A turn (one grant) began. A ball that ended with shoot-again is followed by a turn with the same ball number. */
  onTurnBegan(cb: (t: { ballNumber: number }) => void): () => void;
  /** The player's score changed during the current turn. */
  onScore(cb: (score: number) => void): () => void;
  /** The current turn ended. `finalScore` is the cumulative score after the end-of-ball bonus. */
  onBallEnded(cb: (b: { ballNumber: number; finalScore: number; shootAgain: boolean }) => void): () => void;
  /** The game ended; no turn follows. */
  onGameEnded(cb: (g: { finalScore: number }) => void): () => void;
}

/** One recorded turn, as the package's manifest holds it. */
export interface GhostTurn {
  ballNumber: number;
  shootAgain: boolean;
  /** Cumulative score when the turn ended. */
  finalScore: number;
  /** Chunk time, in microseconds, of the turn's KEYFRAME in `game.castrec`. */
  startUs: number;
  /** Chunk time, in microseconds, at which the turn ended (the next turn's `startUs`, or the last chunk's time). */
  endUs: number;
  /** The score timeline: `[milliseconds since startUs, score]`, ascending in time. */
  scores: [number, number][];
}

/**
 * What the ghost player needs from a replay. The real one is the replay server; tests use a fake on a
 * `ManualClock`. A turn's clock runs whether or not a fork is connected: a turn never sticks.
 */
export interface GhostReplay {
  /** Begin turn `index` (0-based, the ghost's own count of turns). Resolves when the turn's clock has started. */
  startTurn(index: number): Promise<void>;
  /** Milliseconds into the current turn on the replay's clock; 0 when no turn runs. */
  positionMs(): number;
  /** Fires once per started turn: at its recorded end, or at a skip. */
  onTurnEnded(cb: (index: number) => void): () => void;
  /** End the current turn now. */
  skip(): void;
  close(): void;
}
