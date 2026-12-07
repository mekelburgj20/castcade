/**
 * The score bar (the owner, 2026-12-07: "overlay all player's scores on each game's score section of the DMD"; decided:
 * the Castcade dot-matrix bar that the VPX fork draws, optional, never in the way of PuP's pictures). During a match
 * the fork on this PC draws every player's score as a small dot-matrix bar beside the table's DMD, in the DMD's colour;
 * this module turns the match scoreboard (`PanelState`, the same state the panel and the corner scoreboard draw) into
 * the one control line the fork reads, `board`, and reads the fork's `caps` line that says whether it can draw one.
 *
 * The line, version 1 (the fork's `CastcadeBoard.h` is the reader; `docs/design/state-stream-in-match.md` rule 18):
 *
 *     board 1 ball=<n|-|over> p=<name>,<score|->,<flags|-> p=... ...
 *     board off
 *
 * - `name`: the player's name, percent-encoded as `encodeURIComponent` does (so a space, a comma or an umlaut survive
 *   the space-separated line), at most `BOARD_NAME_MAX` code points; the fork spells it in its own font and cuts it to
 *   the room the bar has.
 * - `score`: the decimal integer, `-` before the player's first ball.
 * - `flags`: any of `u` (the player who is up), `o` (out of the game), `a` (away from the match link); `-` for none.
 * - `ball`: the ball being played, `over` once a game's result is in, `-` when there is none.
 * - Players in turn order, at most `BOARD_PLAYERS_MAX`; the reader ignores keys and flags it does not know and hides
 *   the bar for a version it does not know. `board off` takes the bar away.
 *
 * Self-contained: no Electron, no I/O.
 */
import type { PanelState } from '../media/match-media-types.js';

/** The board line's version: the first field after `board`. */
export const BOARD_VERSION = 1;
/** The line that takes the bar away. */
export const BOARD_OFF = 'board off';
/** A name is cut to this many code points before it is encoded (the bar shows about 14 letters of it). */
export const BOARD_NAME_MAX = 16;
/** At most this many players go in one line (the fork draws eight rows; the rest would not show). */
export const BOARD_PLAYERS_MAX = 8;
/** A score past this many digits is sent as the largest such number (the fork reads up to 19 digits). */
const SCORE_DIGITS_MAX = 19;

/**
 * A name for the line: control characters and runs of white space become one space, the ends are trimmed, a lone
 * surrogate becomes U+FFFD (encodeURIComponent would throw on it), cut to `BOARD_NAME_MAX` code points, then
 * percent-encoded. An empty name is sent as `?`.
 */
export function boardName(name: string): string {
  const clean = String(name ?? '')
    // eslint-disable-next-line no-control-regex -- control characters are exactly what a name on the line must not hold
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, ' ')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '�')
    .trim();
  const cut = Array.from(clean).slice(0, BOARD_NAME_MAX).join('').trim();
  return encodeURIComponent(cut === '' ? '?' : cut);
}

/** A score for the line: a non-negative integer as decimal digits, `-` for none. */
export function boardScore(score: number | null | undefined): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '-';
  const whole = score < 0 ? 0n : BigInt(Math.floor(score));
  const text = whole.toString();
  return text.length > SCORE_DIGITS_MAX ? '9'.repeat(SCORE_DIGITS_MAX) : text;
}

/**
 * The board line for a scoreboard, or null when there is no board to show: no state, no game started yet (`idle`),
 * no players, or the match is over (`seriesOver`, `matchOver`). Between two games of a series (`over`) the line shows
 * the game just played, with `ball=over`.
 */
export function boardLine(s: PanelState | null | undefined): string | null {
  if (!s || s.phase === 'idle' || s.seriesOver === true || s.matchOver === true) return null;
  const players = s.players.slice(0, BOARD_PLAYERS_MAX);
  if (players.length === 0) return null;
  const over = s.phase === 'over';
  const ball = over ? 'over' : typeof s.ball === 'number' && Number.isInteger(s.ball) && s.ball >= 1 && s.ball <= 99 ? String(s.ball) : '-';
  const fields = players.map((p) => {
    let flags = '';
    if (!over) {
      const out = p.flags.includes('out');
      if (p.isUp) flags += 'u';
      if (out) flags += 'o';
      else if (p.flags.includes('disconnected')) flags += 'a';
    }
    return `p=${boardName(p.name)},${boardScore(p.score)},${flags === '' ? '-' : flags}`;
  });
  return `board ${BOARD_VERSION} ball=${ball} ${fields.join(' ')}`;
}

/**
 * The fork's `caps` line (`caps board=1`, sent after `state playing`): what it can do. Null for a line that is not a
 * `caps` line. A key that is missing or not `1` is a capability it does not have; unknown keys are ignored.
 */
export function parseCaps(text: string): { board: boolean } | null {
  const parts = String(text).trim().split(/\s+/);
  if (parts[0] !== 'caps') return null;
  let board = false;
  for (const kv of parts.slice(1)) {
    const eq = kv.indexOf('=');
    if (eq > 0 && kv.slice(0, eq) === 'board') board = kv.slice(eq + 1) === '1';
  }
  return { board };
}
