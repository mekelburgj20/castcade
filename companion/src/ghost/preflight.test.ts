/**
 * Ghost match (docs/design/ghost-match.md §5.1): the preflight, one case per refusal, and the sentences as the player
 * reads them.
 */
import { describe, expect, it } from 'vitest';
import { checkGhost, type GhostCheck, type GhostFacts, type GhostHere } from './preflight.js';

const BUILD = '10.8.0.2078.castcade-32c0746';
const GHOST: GhostFacts = { manifestTable: { protocol: 2, partCount: 617, hash: '9f3a61c2d4e5b701', build: BUILD }, ballsPerGame: 3 };
const HERE: GhostHere = { fork: { build: BUILD, partCount: 617, hash: '9f3a61c2d4e5b701' }, speaksProtocols: [2], lobbyBallsPerGame: 3 };

const check = (ghost: Partial<GhostFacts['manifestTable']> & { ballsPerGame?: number }, here: Partial<GhostHere>): GhostCheck => {
  const { ballsPerGame, ...table } = ghost;
  return checkGhost({ manifestTable: { ...GHOST.manifestTable, ...table }, ballsPerGame: ballsPerGame ?? GHOST.ballsPerGame }, { ...HERE, ...here });
};

describe('checkGhost', () => {
  it('the same table, build, stream version and balls: yes', () => {
    expect(checkGhost(GHOST, HERE)).toEqual({ ok: true });
  });

  it('the hash is compared as a number is, whatever the letter case', () => {
    expect(check({ hash: '9F3A61C2D4E5B701' }, {})).toEqual({ ok: true });
  });

  it('no Castcade VPX build has said hello', () => {
    expect(check({}, { fork: null })).toEqual({
      ok: false,
      reason: 'no_fork',
      message: 'The table is not running in the Castcade VPX build yet: start it from Castcade, then play against the ghost.',
    });
  });

  it('another table: the part count differs', () => {
    const r = check({}, { fork: { build: BUILD, partCount: 618, hash: '9f3a61c2d4e5b701' } });
    expect(r).toEqual({
      ok: false,
      reason: 'other_table',
      message: 'This ghost was recorded on another table file than the one you have open: a ghost replays only on the same table file.',
    });
  });

  it('another table: the hash differs', () => {
    expect(check({}, { fork: { build: BUILD, partCount: 617, hash: '0000000000000001' } })).toMatchObject({ ok: false, reason: 'other_table' });
  });

  it('another Castcade VPX build: both are named', () => {
    expect(check({}, { fork: { build: '10.8.0.2078.castcade-9adaab5', partCount: 617, hash: '9f3a61c2d4e5b701' } })).toEqual({
      ok: false,
      reason: 'other_build',
      message: 'This ghost was recorded on Castcade VPX build 10.8.0.2078.castcade-32c0746 and yours is 10.8.0.2078.castcade-9adaab5: a ghost replays only on the build it was recorded on.',
    });
  });

  it('a build string from a file is shown clean and short', () => {
    const r = check({ build: `evil\n\u0007${'x'.repeat(200)}` }, {});
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('other_build');
    expect([...r.message].every((ch) => ch.charCodeAt(0) >= 0x20)).toBe(true);
    expect(r.message.length).toBeLessThan(260);
  });

  it('a stream version this app does not speak: newer, and older', () => {
    expect(check({ protocol: 3 }, {})).toEqual({
      ok: false,
      reason: 'stream_version',
      message: 'This ghost was recorded with a newer Castcade than yours: update Castcade to play against it.',
    });
    expect(check({ protocol: 1 }, { speaksProtocols: [2, 3] })).toEqual({
      ok: false,
      reason: 'stream_version',
      message: 'This ghost was recorded with an older Castcade that this version can no longer replay: ask for a new recording.',
    });
    expect(check({ protocol: 3 }, { speaksProtocols: [2, 3] })).toEqual({ ok: true });
  });

  it('balls per game differ', () => {
    expect(check({}, { lobbyBallsPerGame: 5 })).toEqual({
      ok: false,
      reason: 'balls_per_game',
      message: "This ghost's game had 3 balls and this lobby plays 5 balls: open the lobby with 3 balls a game.",
    });
    expect(check({ ballsPerGame: 1 }, {})).toMatchObject({ ok: false, message: "This ghost's game had 1 ball and this lobby plays 3 balls: open the lobby with 1 ball a game." });
  });

  it('one reason at a time, the one the player can do least about first', () => {
    const everything = check({ protocol: 9, build: 'other', ballsPerGame: 5 }, { fork: null });
    expect(everything).toMatchObject({ ok: false, reason: 'stream_version' });
    expect(check({ build: 'other', ballsPerGame: 5 }, { fork: null })).toMatchObject({ reason: 'no_fork' });
    expect(check({ build: 'other', ballsPerGame: 5 }, { fork: { build: BUILD, partCount: 1, hash: '9f3a61c2d4e5b701' } })).toMatchObject({ reason: 'other_table' });
    expect(check({ build: 'other', ballsPerGame: 5 }, {})).toMatchObject({ reason: 'other_build' });
    expect(check({ ballsPerGame: 5 }, {})).toMatchObject({ reason: 'balls_per_game' });
  });

  it('no sentence carries an internal word', () => {
    const all = [check({ protocol: 9 }, {}), check({}, { fork: null }), check({ hash: 'ffffffffffffffff' }, {}), check({ build: 'b' }, {}), check({ ballsPerGame: 5 }, {})];
    for (const r of all) {
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.message).not.toMatch(/fork|hello|hash|protocol|manifest|partCount|stream/i);
      expect(r.message.endsWith('.')).toBe(true);
    }
  });
});
