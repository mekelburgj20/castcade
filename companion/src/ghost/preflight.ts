/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §5.1): may this ghost be played here? Asked before the lobby
 * starts, once the package itself has verified (its hashes and signature are `package.ts`'s). A recording replays only
 * on the same table objects and, by our own rule, the same Castcade VPX build (the physics state in the stream carries
 * no version a reader could branch on); the match must play the balls the recorded game had. Each refusal is one
 * plain sentence for the player. Pure.
 */
import { forLog } from '../match/stream3d.js';

/** What the package says of the recorded game (`manifest.table.stream`, `manifest.ballsPerGame`). */
export interface GhostFacts {
  manifestTable: { protocol: number; partCount: number; hash: string; build: string };
  ballsPerGame: number;
}

/** What this PC has: its VPX on the control connection (`Stream3dHost.forkFacts()`), what this app replays, the lobby. */
export interface GhostHere {
  /** The Castcade VPX build that runs the table, as its `hello` named it; null: none has said hello. */
  fork: { build: string; partCount: number; hash: string } | null;
  /** The versions of the state stream this app can serve to that VPX. */
  speaksProtocols: readonly number[];
  lobbyBallsPerGame: number;
}

export type GhostRefusal =
  /** The recording's stream is of a version this app does not replay. */
  | 'stream_version'
  /** No Castcade VPX build runs the table here (it is not started, or has not said hello yet). */
  | 'no_fork'
  /** The table open here is not the recorded one (its part count or its hash differs). */
  | 'other_table'
  /** The same table, on another Castcade VPX build. */
  | 'other_build'
  /** The lobby plays another number of balls than the recorded game had. */
  | 'balls_per_game';

export type GhostCheck = { ok: true } | { ok: false; reason: GhostRefusal; message: string };

/** A build string from a file or a socket, as a sentence may carry it. */
const shown = (build: string): string => forLog(build, 60) || 'unknown';

const balls = (n: number): string => `${n} ${n === 1 ? 'ball' : 'balls'}`;

/**
 * Whether the ghost can be played against now, or why not. The order is from what the player can do least about to
 * what is one setting away: a recording this app cannot replay at all, no VPX to replay it in, the wrong table, the
 * wrong build of VPX, the lobby's balls per game.
 */
export function checkGhost(ghost: GhostFacts, here: GhostHere): GhostCheck {
  const rec = ghost.manifestTable;
  const no = (reason: GhostRefusal, message: string): GhostCheck => ({ ok: false, reason, message });
  if (!here.speaksProtocols.includes(rec.protocol)) {
    const newer = here.speaksProtocols.every((v) => rec.protocol > v);
    return no(
      'stream_version',
      newer
        ? 'This ghost was recorded with a newer Castcade than yours: update Castcade to play against it.'
        : 'This ghost was recorded with an older Castcade that this version can no longer replay: ask for a new recording.',
    );
  }
  const fork = here.fork;
  if (!fork) {
    return no('no_fork', 'The table is not running in the Castcade VPX build yet: start it from Castcade, then play against the ghost.');
  }
  if (fork.partCount !== rec.partCount || fork.hash.trim().toLowerCase() !== rec.hash.trim().toLowerCase()) {
    return no('other_table', 'This ghost was recorded on another table file than the one you have open: a ghost replays only on the same table file.');
  }
  if (fork.build !== rec.build) {
    return no('other_build', `This ghost was recorded on Castcade VPX build ${shown(rec.build)} and yours is ${shown(fork.build)}: a ghost replays only on the build it was recorded on.`);
  }
  if (here.lobbyBallsPerGame !== ghost.ballsPerGame) {
    return no('balls_per_game', `This ghost's game had ${balls(ghost.ballsPerGame)} and this lobby plays ${balls(here.lobbyBallsPerGame)}: open the lobby with ${balls(ghost.ballsPerGame)} a game.`);
  }
  return { ok: true };
}
