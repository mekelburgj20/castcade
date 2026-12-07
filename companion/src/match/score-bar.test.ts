/**
 * The score bar's control line (`score-bar.ts`): what the fork's `CastcadeBoard.h` reads, from the scoreboard the
 * panel draws. The line's form, names that must survive a space-separated line, scores, flags, the ball, when there is
 * no board at all, and the fork's `caps` line.
 */
import { describe, expect, it } from 'vitest';
import type { PanelState } from '../media/match-media-types.js';
import { BOARD_NAME_MAX, BOARD_OFF, BOARD_PLAYERS_MAX, BOARD_VERSION, boardLine, boardName, boardScore, parseCaps } from './score-bar.js';

type Player = PanelState['players'][number];
const player = (id: string, name: string, score: number | null, o: Partial<Player> = {}): Player => ({ id, name, score, ballsDone: 0, isUp: false, flags: [], ...o });
const panel = (o: Partial<PanelState> = {}): PanelState => ({
  playerUp: 'a',
  myTurn: true,
  ball: 2,
  ballsPerGame: 3,
  players: [player('a', 'Owner', 1_234_567, { isUp: true }), player('b', 'Krobs', null)],
  phase: 'playing',
  result: null,
  message: null,
  mic: 'open',
  ...o,
});

describe('the board line', () => {
  it('version 1: the ball, then every player in turn order as name, score and flags', () => {
    expect(BOARD_VERSION).toBe(1);
    expect(boardLine(panel())).toBe('board 1 ball=2 p=Owner,1234567,u p=Krobs,-,-');
    expect(BOARD_OFF).toBe('board off');
  });

  it('names: a space, a comma, an umlaut and an emoji survive percent-encoded; control characters and runs of space are one space; cut to 16', () => {
    expect(boardName('Justin Mekelburg')).toBe('Justin%20Mekelburg');
    expect(boardName('Jürgen')).toBe('J%C3%BCrgen');
    expect(boardName('a,b=c')).toBe('a%2Cb%3Dc');
    expect(boardName('  tab\there\n\nnew ')).toBe('tab%20here%20new');
    expect(boardName('🎱 Pin')).toBe('%F0%9F%8E%B1%20Pin');
    expect(boardName('\ud800 lone')).toBe('%EF%BF%BD%20lone');
    expect(boardName('')).toBe('%3F');
    expect(boardName('   ')).toBe('%3F');
    const long = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    expect(decodeURIComponent(boardName(long))).toBe(long.slice(0, BOARD_NAME_MAX));
    // Cut by code points: an emoji is never split in half.
    expect(decodeURIComponent(boardName('🎱'.repeat(20)))).toBe('🎱'.repeat(BOARD_NAME_MAX));
    // Nothing that would split the line or its fields is left in a name.
    for (const n of ['a b', 'a,b', 'a=b', 'x\ny', 'p=evil,1,u']) expect(boardName(n)).toMatch(/^[A-Za-z0-9%\-_.!~*'()]+$/);
  });

  it('scores: whole decimal digits, `-` before the first ball, a negative as 0, 19 digits at most', () => {
    expect(boardScore(null)).toBe('-');
    expect(boardScore(undefined)).toBe('-');
    expect(boardScore(Number.NaN)).toBe('-');
    expect(boardScore(0)).toBe('0');
    expect(boardScore(987_654_321.9)).toBe('987654321');
    expect(boardScore(-5)).toBe('0');
    expect(boardScore(5_000_000_000_000)).toBe('5000000000000');
    expect(boardScore(1e25)).toBe('9'.repeat(19));
  });

  it('flags: u for the player up, o for out (it wins over away), a for away; none once the game is over', () => {
    const p = panel({
      players: [
        player('a', 'A', 10, { isUp: true }),
        player('b', 'B', 20, { flags: ['disconnected'] }),
        player('c', 'C', 30, { flags: ['out', 'disconnected'] }),
        player('d', 'D', 40, { flags: ['table_mismatch', 'midnight'] }),
      ],
    });
    expect(boardLine(p)).toBe('board 1 ball=2 p=A,10,u p=B,20,a p=C,30,o p=D,40,-');
    expect(boardLine({ ...p, phase: 'over' })).toBe('board 1 ball=over p=A,10,- p=B,20,- p=C,30,- p=D,40,-');
  });

  it('the ball: the number while a game is on, `-` when there is none, `over` between the games of a series', () => {
    expect(boardLine(panel({ ball: null }))).toMatch(/^board 1 ball=- /);
    expect(boardLine(panel({ ball: 0 }))).toMatch(/^board 1 ball=- /);
    expect(boardLine(panel({ ball: 100 }))).toMatch(/^board 1 ball=- /);
    expect(boardLine(panel({ phase: 'paused', ball: 3 }))).toMatch(/^board 1 ball=3 /);
    expect(boardLine(panel({ phase: 'over', ball: 3 }))).toMatch(/^board 1 ball=over /);
  });

  it('no board: no state, the lobby before the first game, no players, the match over', () => {
    expect(boardLine(null)).toBeNull();
    expect(boardLine(undefined)).toBeNull();
    expect(boardLine(panel({ phase: 'idle' }))).toBeNull();
    expect(boardLine(panel({ players: [] }))).toBeNull();
    expect(boardLine(panel({ phase: 'over', seriesOver: true }))).toBeNull();
    expect(boardLine(panel({ phase: 'over', matchOver: true }))).toBeNull();
  });

  it('eight players at most, and the longest line stays well inside the fork\'s 2048 bytes', () => {
    const many = Array.from({ length: 12 }, (_, i) => player(`p${i}`, '🎱'.repeat(64), 1e30, { isUp: i === 0, flags: ['out'] }));
    const line = boardLine(panel({ players: many }))!;
    expect(line.split(' p=')).toHaveLength(BOARD_PLAYERS_MAX + 1);
    expect(Buffer.byteLength(line, 'utf8')).toBeLessThan(1800);
    expect(line).toMatch(/^[\x21-\x7e ]+$/);
  });
});

describe('the caps line', () => {
  it('board=1 is the capability; board=0, no key or another value is not; unknown keys are ignored; other lines are not caps', () => {
    expect(parseCaps('caps board=1')).toEqual({ board: true });
    expect(parseCaps('caps board=0')).toEqual({ board: false });
    expect(parseCaps('caps')).toEqual({ board: false });
    expect(parseCaps('caps board=yes')).toEqual({ board: false });
    expect(parseCaps('caps future=3 board=1 x')).toEqual({ board: true });
    expect(parseCaps('caps board=1\r')).toEqual({ board: true });
    expect(parseCaps('state playing')).toBeNull();
    expect(parseCaps('capsule board=1')).toBeNull();
    expect(parseCaps('')).toBeNull();
  });
});
