import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readJournalLines, replayJournal } from './journal-replay.js';
import { ballyTransition, detectTransition, JournalDetector, plausible, replayDetector, samTransition, type GameEvent, type JournalEvent } from './journal-detector.js';
import { ballyLiveInputs, compileMap, createMapCorpus, decodeFinalScores, decodeGameState, descriptorOffsets, gameStateOffsets, highScoreOffsets, samBallCounter, watchOffsets, type CompiledMap, type GameState, type JsonObject } from './maps.js';
import { engineSlope } from './attestation-types.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const corpus = createMapCorpus(repo('fixtures/maps'));

interface Meta {
  recipe: string;
  rom: string | null;
  games: number;
  balls_per_game?: number;
}

const FIXTURES = [
  'fixtures/nvram/mm_109c/2026-10-17-1',
  'fixtures/nvram/tftc_400/2026-10-17-1',
  'fixtures/script/iron-maiden-lotb/2026-10-17-1',
  // Gottlieb System 3 (owner's rig, 2026-11-01): the ball byte is cleared 3.5 s before game over; `lastInPlay` ends the game.
  'fixtures/nvram/cueball/2026-11-01-1',
];

async function mapLookup(): Promise<(rom: string) => CompiledMap | null> {
  const maps = new Map<string, CompiledMap | null>();
  for (const rom of ['mm_109c', 'tftc_400', 'mb_106b', 'cueball', 'congo_21']) maps.set(rom, await corpus.mapFor(rom));
  return (rom) => maps.get(rom) ?? null;
}

function loadFixture(base: string): { lines: string[]; meta: Meta } {
  const meta = JSON.parse(readFileSync(repo(base + '.meta.json'), 'utf8')) as Meta & { journal_file: string };
  const journal = repo(base.slice(0, base.lastIndexOf('/') + 1) + meta.journal_file);
  return { lines: readJournalLines(journal), meta };
}

const games = (events: JournalEvent[]) => events.filter((e): e is GameEvent => ['game_start', 'current_scores', 'ball_end', 'game_end', 'game_abandoned'].includes(e.kind));
const ofKind = <K extends GameEvent['kind']>(events: JournalEvent[], kind: K) => games(events).filter((e): e is Extract<GameEvent, { kind: K }> => e.kind === kind);

/**
 * The same gate `fixtures/check.py` applies to the Python oracle, per fixture:
 * game_start == games, ball_end == balls_per_game * games, game_end == games, balls ending == 1..n.
 */
describe('engine line (hook 0.4.0)', () => {
  it('decodes the sample (GlobalDifficulty 0–100 → 0–1), nulls a failed read, and keeps a missing nudge block null', () => {
    const d = new JournalDetector();
    d.feed('{"event":"table_loaded","t":0,"table":"T","recipe":"A","rom":"mb_106b","lib":"0.4.0","session":"s","locked":false}');
    const [ev] = d.feed('{"event":"engine","t":0.5,"reason":"init","difficulty":20.0000,"slope_min":6.5000,"slope_max":6.5000,"physics_set":0,"gravity":0.9700,"friction":0.0750,"elasticity":0.2500,"elasticity_falloff":0.0000,"scatter":null,"nudge_time":5.0000,"nudge":{"xmax":700,"ymax":700,"xgain":115,"ygain":115,"dead_zone":0,"tilt":400}}');
    expect(ev).toMatchObject({ kind: 'engine', t: 0.5, sample: { reason: 'init', difficulty: 0.2, slopeMin: 6.5, physicsSet: 0, scatter: null, nudge: { tilt: 400, xgain: 115, deadZone: 0 } } });
    const [bare] = d.feed('{"event":"engine","t":9,"reason":"key","difficulty":80,"nudge":null}');
    expect(bare).toMatchObject({ kind: 'engine', sample: { reason: 'key', difficulty: 0.8, slopeMin: null, nudge: null } });
  });
});

describe('the recorded fixtures replay like the Python oracle (and the System 3 one the oracle has no rules for)', () => {
  for (const base of FIXTURES) {
    it(base, async () => {
      const { lines, meta } = loadFixture(base);
      const { events, detector } = replayDetector(lines, { mapFor: await mapLookup() });
      const perGame = meta.balls_per_game ?? 3;
      const summary = detector.summary();
      expect(summary).not.toBeNull();
      if (!summary) return;
      expect(summary.recipe).toBe(meta.recipe);
      expect(summary.rom).toBe(meta.rom);
      expect(summary.counts.game_start).toBe(meta.games);
      expect(summary.counts.ball_end).toBe(perGame * meta.games);
      expect(summary.counts.game_end).toBe(meta.games);
      expect(summary.counts.game_abandoned).toBe(0);
      expect(summary.ballsSeen).toEqual(Array.from({ length: perGame }, (_, i) => i + 1));
      expect(summary.exited).toBe(true);
      expect(summary.inGame).toBe(false);
      expect(summary.torn).toBe(0);
      // Events arrive in play order: every game is start, three ball ends, end.
      const order = games(events).filter((e) => e.kind !== 'current_scores').map((e) => e.kind);
      expect(order).toEqual(Array.from({ length: meta.games }, () => ['game_start', 'ball_end', 'ball_end', 'ball_end', 'game_end']).flat());
    });
  }

  it('mm_109c: two games (277,500 then 1,089,510), nothing derived from the boot-time RAM test', async () => {
    const { lines } = loadFixture(FIXTURES[0]);
    const { events, detector } = replayDetector(lines, { mapFor: await mapLookup() });
    expect(ofKind(events, 'game_end').map((e) => e.scores[0])).toEqual([277500, 1089510]);
    // The WPC RAM test fills NVRAM with 0x55 / 0xAA for the first ~10 s; the first real event is
    // the owner's hand-played game_start at t≈169 s.
    const first = games(events)[0];
    expect(first.kind).toBe('game_start');
    expect(first.t).toBeGreaterThan(100);
    expect(detector.summary()?.lines.nvram_full).toBe(16);
    expect(detector.summary()?.lines.nvram_delta).toBe(77547);
    expect(detector.summary()?.orphanDeltas).toBe(1); // the first delta precedes the first nvram_full
  });

  it('tftc_400 (Data East): one game, 2,318,430; ball ends carry the ended ball and player 1', async () => {
    const { lines } = loadFixture(FIXTURES[1]);
    const { events } = replayDetector(lines, { mapFor: await mapLookup() });
    expect(ofKind(events, 'game_end')[0].scores[0]).toBe(2318430);
    expect(ofKind(events, 'ball_end').map((e) => e.ball)).toEqual([1, 2, 3]);
  });

  it('iron maiden (recipe B script events): 206 score updates, bonus lands after ball_end', () => {
    const { lines } = loadFixture(FIXTURES[2]);
    const { events, detector } = replayDetector(lines);
    expect(detector.summary()?.counts.current_scores).toBe(206);
    expect(ofKind(events, 'game_end')[0].scores[0]).toBe(384260);
    // Finding 3: the score at the last ball_end (259,760) is not the ball's final score.
    const lastBallEnd = ofKind(events, 'ball_end')[2];
    const atBallEnd = ofKind(events, 'current_scores').filter((e) => e.t < lastBallEnd.t).at(-1);
    expect(atBallEnd?.scores[0]).toBe(259760);
    expect(detector.wantsMapFor).toBeNull();
  });
});

describe('mb_106b: the hook-0.3.0 live-mode gate (2026-10-23, three table loads, five games)', () => {
  const BASE = 'fixtures/nvram/mb_106b/2026-10-23-1';

  it('every game is start, three ball ends, end, with its own score', async () => {
    const { lines, meta } = loadFixture(BASE);
    const { events, detector } = replayDetector(lines, { mapFor: await mapLookup() });
    expect(ofKind(events, 'game_end').map((e) => e.scores[0])).toEqual([19548230, 14959390, 48488530, 34055250, 144785330]);
    expect(ofKind(events, 'game_end')).toHaveLength(meta.games);
    const order = games(events).filter((e) => e.kind !== 'current_scores').map((e) => e.kind);
    expect(order).toEqual(Array.from({ length: meta.games }, () => ['game_start', 'ball_end', 'ball_end', 'ball_end', 'game_end']).flat());
    expect(ofKind(events, 'ball_end').map((e) => e.ball)).toEqual(Array.from({ length: meta.games }, () => [1, 2, 3]).flat());
    expect(ofKind(events, 'game_abandoned')).toHaveLength(0);
    // Hook 0.3.0 journals one snapshot per load and only the map's game_state bytes.
    expect(events.filter((e) => e.kind === 'table_loaded')).toHaveLength(3);
    expect(detector.summary()).toMatchObject({ exited: true, inGame: false, torn: 0, orphanDeltas: 0, lines: { nvram_full: 1 } });
  });

  it("the second load's boot race (player 1 / ball 1, then game over 59 ms later) does not end the last game again", async () => {
    const { lines } = loadFixture(BASE);
    const { events } = replayDetector(lines, { mapFor: await mapLookup() });
    const loads = events.flatMap((e, i) => (e.kind === 'table_loaded' ? [i] : []));
    const second = games(events.slice(loads[1], loads[2]));
    expect(second[0].kind).toBe('game_start');
    expect(second[0].t).toBeCloseTo(26.699, 3);
    expect(second.filter((e) => e.kind === 'game_end' && e.scores[0] === 48488530)).toHaveLength(0);
  });
});

describe('mm_109c 2026-10-25: hook 0.4.0 on real VPX (two games, one engine line)', () => {
  const BASE = 'fixtures/nvram/mm_109c/2026-10-25-1';

  it('two games with their scores, and the engine sample in the 0–1 difficulty the table file uses', async () => {
    const { lines, meta } = loadFixture(BASE);
    const { events } = replayDetector(lines, { mapFor: await mapLookup() });
    expect(ofKind(events, 'game_end').map((e) => e.scores[0])).toEqual([16814490, 19643660]);
    const order = games(events).filter((e) => e.kind !== 'current_scores').map((e) => e.kind);
    expect(order).toEqual(Array.from({ length: meta.games }, () => ['game_start', 'ball_end', 'ball_end', 'ball_end', 'game_end']).flat());
    const engine = events.filter((e): e is Extract<JournalEvent, { kind: 'engine' }> => e.kind === 'engine');
    expect(engine).toHaveLength(1);
    // The table file says 0.5; VPX's GlobalDifficulty said 50 (0.2.12 showed "difficulty 5000%").
    expect(engine[0].sample).toMatchObject({ reason: 'init', difficulty: 0.5, slopeMin: 6.5, slopeMax: 6.5, physicsSet: 0, nudge: { tilt: 300 } });
    expect(engineSlope(engine[0].sample)).toBe(6.5);
  });

  it('a table with a slope range: Monster Bash live 56 on 6–7° is 6.56°, not 62°', () => {
    const d = new JournalDetector();
    d.feed('{"event":"table_loaded","t":0,"table":"T","recipe":"A","rom":"mb_106b","lib":"0.4.0","session":"s","locked":false}');
    const [eng] = d.feed('{"event":"engine","t":0.03,"reason":"init","difficulty":56.0000,"slope_min":6.0000,"slope_max":7.0000,"physics_set":0}');
    expect(eng.kind === 'engine' && engineSlope(eng.sample)).toBeCloseTo(6.56, 6);
  });
});

describe('Stern SAM: games from NVRAM alone (B10, owner\'s rig 2026-10-25/26)', () => {
  const samLookup = async () => {
    const maps = new Map<string, CompiledMap | null>();
    for (const rom of ['acd_170h', 'twd_160h', 'mtl_180h']) maps.set(rom, await corpus.mapFor(rom));
    return (rom: string) => maps.get(rom) ?? null;
  };
  const order = (events: JournalEvent[]) => games(events).filter((e) => e.kind !== 'current_scores').map((e) => e.kind);

  const balls = (n: number): string[] => Array.from({ length: n }, () => 'ball_end');

  it('acd_170h: three games end with their scores (the third a 2-player game), the fourth is abandoned at exit; every drained ball is a ball end (C18.2)', async () => {
    const { lines } = loadFixture('fixtures/nvram/acd_170h/2026-10-25-1');
    const { events, detector } = replayDetector(lines, { mapFor: await samLookup() });
    expect(order(events)).toEqual(['game_start', ...balls(3), 'game_end', 'game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end', 'game_start', ...balls(1), 'game_abandoned']);
    const ends = ofKind(events, 'game_end');
    expect(ends.map((e) => e.scores.slice(0, e.players ?? 1))).toEqual([[20030090], [4518000], [2675390, 10649390]]);
    expect(ends.map((e) => e.players)).toEqual([1, 1, 2]);
    // The 2-player game: the balls go in turn, player 1's then player 2's.
    const third = ofKind(events, 'ball_end').slice(6, 12);
    expect(third.map((e) => [e.player, e.ball])).toEqual([[1, 1], [2, 1], [1, 2], [2, 2], [1, 3], [2, 3]]);
    expect(detector.samBallAudit).toBe(0x26a8);
    expect(detector.summary()).toMatchObject({ exited: true, inGame: false, torn: 0, counts: { ball_end: 13 } });
  });

  it('twd_160h: a different score address, the same record; the quit game posts nothing', async () => {
    const { lines } = loadFixture('fixtures/nvram/twd_160h/2026-10-26-1');
    const { events, detector } = replayDetector(lines, { mapFor: await samLookup() });
    expect(order(events)).toEqual(['game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end', 'game_start', 'game_abandoned']);
    expect(ofKind(events, 'ball_end').slice(0, 3).map((e) => [e.player, e.ball])).toEqual([[1, 1], [1, 2], [1, 3]]);
    expect(detector.samBallAudit).toBe(0x27e0);
    const ends = ofKind(events, 'game_end');
    expect(ends.map((e) => e.scores.slice(0, e.players ?? 1))).toEqual([[8853730], [2275720, 5470620]]);
    expect(ofKind(events, 'game_start').map((e) => e.t)).toEqual([expect.closeTo(8.76, 1), expect.closeTo(146.12, 1), expect.closeTo(306.57, 1)]);
    expect(ofKind(events, 'game_abandoned')[0].scores[0]).toBe(608660);
  });

  it('only the watched bytes of a patch from before C18.2 (the map\'s, no balls-played audit) give the same games and no ball end', async () => {
    const lookup = await samLookup();
    const map = lookup('twd_160h');
    if (!map) throw new Error('no map');
    const watch = new Set(gameStateOffsets(map));
    const { lines } = loadFixture('fixtures/nvram/twd_160h/2026-10-26-1');
    // A watched journal has one snapshot, at hook time; this unwatched recording also has the periodic ones.
    let snapshotSeen = false;
    const filtered = lines.flatMap((l) => {
      if (l.includes('"table_loaded"')) snapshotSeen = false;
      if (l.includes('"nvram_full"')) {
        if (snapshotSeen) return [];
        snapshotSeen = true;
        return [l];
      }
      if (!l.includes('"nvram_delta"')) return [l];
      const e = JSON.parse(l) as { t: number; d: [number, number, number][] };
      const d = e.d.filter(([o]) => watch.has(o));
      return d.length ? [JSON.stringify({ event: 'nvram_delta', t: e.t, n: d.length, d })] : [];
    });
    const { events } = replayDetector(filtered, { mapFor: lookup });
    expect(ofKind(events, 'game_end').map((e) => e.scores[0])).toEqual([8853730, 2275720]);
    expect(ofKind(events, 'ball_end')).toEqual([]);
    expect(filtered.length).toBeLessThan(lines.length / 2);
  });

  it('C18.2: the map\'s watched bytes plus the audit\'s 16 (what a C18.2 patch journals) give every ball end', async () => {
    const lookup = await samLookup();
    const map = lookup('twd_160h');
    if (!map) throw new Error('no map');
    const watch = new Set([...gameStateOffsets(map), ...Array.from({ length: 16 }, (_, i) => 0x27e0 + i)]);
    const { lines } = loadFixture('fixtures/nvram/twd_160h/2026-10-26-1');
    let snapshotSeen = false;
    const filtered = lines.flatMap((l) => {
      if (l.includes('"table_loaded"')) snapshotSeen = false;
      if (l.includes('"nvram_full"')) {
        if (snapshotSeen) return [];
        snapshotSeen = true;
        return [l];
      }
      if (!l.includes('"nvram_delta"')) return [l];
      const e = JSON.parse(l) as { t: number; d: [number, number, number][] };
      const d = e.d.filter(([o]) => watch.has(o));
      return d.length ? [JSON.stringify({ event: 'nvram_delta', t: e.t, n: d.length, d })] : [];
    });
    const { events } = replayDetector(filtered, { mapFor: lookup });
    expect(order(events)).toEqual(['game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end', 'game_start', 'game_abandoned']);
  });

  it('C18.2 mtl_180h, the unattended recording of 2026-12-04: two 1-player games and a 2-player game, every ball end in turn order', async () => {
    const { lines } = loadFixture('fixtures/nvram/mtl_180h/2026-12-04-1');
    const { events, detector } = replayDetector(lines, { mapFor: await samLookup() });
    expect(order(events)).toEqual(['game_start', ...balls(3), 'game_end', 'game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end']);
    expect(detector.samBallAudit).toBe(0x2700);
    const be = ofKind(events, 'ball_end');
    expect(be.map((e) => [e.player, e.ball])).toEqual([[1, 1], [1, 2], [1, 3], [1, 1], [1, 2], [1, 3], [1, 1], [2, 1], [1, 2], [2, 2], [1, 3], [2, 3]]);
    // Each rise comes at the drain, before the game's end: the last ball's end is about 2.8 s ahead of game_end.
    const ends = ofKind(events, 'game_end');
    expect(ends.map((e) => e.scores.slice(0, e.players ?? 1))).toEqual([[1798460], [1643520], [1453600, 1199800]]);
    expect(ends.map((e, i) => e.t - be[[2, 5, 11][i]!]!.t).every((dt) => dt > 1 && dt < 5)).toBe(true);
  });

  describe('C18.4: a drain that an extra ball answers is no ball end (the match of 2026-12-19 on smanve_101)', () => {
    /** The 16 bytes of an audit record: value, 0, value, 0xFFFFFFFF minus the byte sum of those twelve. */
    const recordBytes = (v: number): number[] => {
      const b = new Uint8Array(16);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, v, true);
      dv.setUint32(8, v, true);
      let sum = 0;
      for (let i = 0; i < 12; i++) sum += b[i]!;
      dv.setUint32(12, (0xffffffff - sum) >>> 0, true);
      return [...b];
    };
    const timeOf = (l: string): number => Number(/"t":([0-9.]+)/.exec(l)?.[1] ?? 0);
    /** mtl_180h's extra-balls audit: the record after balls played (0x2700). The recording never moves it. */
    const EXTRA = 0x2710;

    /** The Metallica recording with `n` extra balls awarded at `at` seconds: one delta that rewrites the audit record. */
    const withAward = (lines: string[], at: number, n: number): string[] => {
      const first = lines.find((l) => l.includes('"nvram_full"'));
      const was = samRecord(Uint8Array.from((JSON.parse(first!) as { bytes: number[] }).bytes), EXTRA);
      if (was === null) throw new Error('no extra-balls record in the snapshot');
      const from = recordBytes(was);
      const to = recordBytes(was + n);
      const d = to.flatMap((b, i) => (b === from[i] ? [] : [[EXTRA + i, b, from[i]]]));
      const award = JSON.stringify({ event: 'nvram_delta', t: at, n: d.length, d });
      // After the last line at or before `at`; the periodic snapshots of this unwatched recording are left out, since
      // one would put the record back (a watched journal has only the snapshot at hook time).
      let seen = false;
      const one = lines.filter((l) => {
        if (!l.includes('"nvram_full"')) return true;
        if (seen) return false;
        seen = true;
        return true;
      });
      const i = one.findIndex((l) => timeOf(l) > at && l.includes('"nvram_delta"'));
      return [...one.slice(0, i), award, ...one.slice(i)];
    };

    const plain = async () => {
      const { lines } = loadFixture('fixtures/nvram/mtl_180h/2026-12-04-1');
      const lookup = await samLookup();
      const { events } = replayDetector(lines, { mapFor: lookup });
      return { lines, lookup, ballEnds: ofKind(events, 'ball_end'), starts: ofKind(events, 'game_start') };
    };

    it('one award during ball 2: its drain is not a ball end, the ball after it is still ball 2, and the next game is whole', async () => {
      const { lines, lookup, ballEnds } = await plain();
      // Between the first and the second drain of game 1: the extra ball is earned on ball 2.
      const at = (ballEnds[0]!.t + ballEnds[1]!.t) / 2;
      const { events } = replayDetector(withAward(lines, at, 1), { mapFor: lookup });
      expect(order(events)).toEqual(['game_start', ...balls(2), 'game_end', 'game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end']);
      const be = ofKind(events, 'ball_end');
      // The drain at ballEnds[1].t is gone; the recording's third drain is now the end of ball 2.
      expect(be.slice(0, 2).map((e) => [e.player, e.ball, e.t])).toEqual([
        [1, 1, ballEnds[0]!.t],
        [1, 2, ballEnds[2]!.t],
      ]);
      expect(be.slice(2).map((e) => [e.player, e.ball])).toEqual([[1, 1], [1, 2], [1, 3], [1, 1], [2, 1], [1, 2], [2, 2], [1, 3], [2, 3]]);
    });

    it('two awards answer two drains; an award left over when the game ends does not reach the next game', async () => {
      const { lines, lookup, ballEnds } = await plain();
      const at = (ballEnds[0]!.t + ballEnds[1]!.t) / 2;
      // Three awards, two drains left in game 1: both are swallowed, and game 2 still has its three ball ends.
      const { events } = replayDetector(withAward(lines, at, 3), { mapFor: lookup });
      expect(order(events)).toEqual(['game_start', ...balls(1), 'game_end', 'game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end']);
    });

    it('in a 2-player game the extra ball stays with the player who earned it: the turn order after it is unchanged', async () => {
      const { lines, lookup, ballEnds } = await plain();
      // Game 3 is the 2-player one: its drains are ballEnds[6..11], P1 P2 P1 P2 P1 P2. Award during player 2's ball 1.
      const at = (ballEnds[6]!.t + ballEnds[7]!.t) / 2;
      const { events } = replayDetector(withAward(lines, at, 1), { mapFor: lookup });
      const be = ofKind(events, 'ball_end').slice(6);
      // Player 2's first drain is swallowed, so the recording's five drains after it number P2 b1, P1 b2, P2 b2, P1 b3.
      expect(be.map((e) => [e.player, e.ball])).toEqual([[1, 1], [2, 1], [1, 2], [2, 2], [1, 3]]);
      expect(be[1]!.t).toBe(ballEnds[8]!.t);
    });

    it('an award with no game open counts for nothing', async () => {
      const { lines, lookup, starts } = await plain();
      const { events } = replayDetector(withAward(lines, starts[0]!.t / 2, 1), { mapFor: lookup });
      expect(order(events)).toEqual(['game_start', ...balls(3), 'game_end', 'game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end']);
    });

    it('a patch older than 0.3.4 journals no extra-balls audit: every drain is a ball end, as before', async () => {
      const { lines, lookup, ballEnds } = await plain();
      const at = (ballEnds[0]!.t + ballEnds[1]!.t) / 2;
      // What a 0.3.3 watch list lets through: the award's bytes are not on it.
      const older = withAward(lines, at, 1).filter((l) => !(l.includes('"nvram_delta"') && (JSON.parse(l) as { d: number[][] }).d.every(([o]) => o! >= EXTRA && o! < EXTRA + 16)));
      const { events } = replayDetector(older, { mapFor: lookup });
      expect(order(events)).toEqual(['game_start', ...balls(3), 'game_end', 'game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end']);
    });
  });
});

/**
 * A Stern SAM audit record at NVRAM offset `o`: 16 bytes, a u32 value, 0, the value again, and 0xFFFFFFFF minus the sum
 * of those twelve bytes (all little-endian; the end-of-game record `samEndCounter` reads has the same check word).
 * Null when the bytes there are not one (also while the ROM is half-way through writing it).
 */
function samRecord(b: Uint8Array, o: number): number | null {
  if (o + 16 > b.length) return null;
  const u32 = (at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += b[o + i]!;
  return u32(o + 4) === 0 && u32(o + 8) === u32(o) && u32(o + 12) === (0xffffffff - sum) >>> 0 ? u32(o) : null;
}

describe('C18: Spider-Man Vault Edition (smanve_101, Stern SAM), the match night with no ball end (owner\'s rig, 2026-11-21)', () => {
  const lookup = async () => {
    const maps = new Map<string, CompiledMap | null>();
    for (const rom of ['smanve_101', 'acd_170h', 'twd_160h']) maps.set(rom, await corpus.mapFor(rom));
    return (rom: string) => maps.get(rom) ?? null;
  };
  const order = (events: JournalEvent[]) => games(events).filter((e) => e.kind !== 'current_scores').map((e) => e.kind);
  const deltas = (lines: string[]) => lines.filter((l) => l.includes('"nvram_delta"')).map((l) => JSON.parse(l) as { t: number; d: [number, number, number][] });

  it('the match night: the game starts and ends with its score, and no ball end is derived (three balls were played)', async () => {
    const { lines } = loadFixture('fixtures/nvram/smanve_101/2026-11-21-1');
    const { events, detector } = replayDetector(lines, { mapFor: await lookup() });
    expect(order(events)).toEqual(['game_start', 'game_end']);
    expect(ofKind(events, 'game_start')[0]).toMatchObject({ t: 76.385, players: 1 });
    expect(ofKind(events, 'game_end')[0]).toEqual({ kind: 'game_end', t: 686.414, scores: [10252590, 0, 0, 0], players: 1 });
    // The score the owner passed the turn at by hand, twice (08:06:58 and 08:11:41 UTC; t=0 is 08:02:04).
    const passed = ofKind(events, 'current_scores').filter((e) => e.t > 250 && e.t < 631);
    expect(passed.map((e) => e.scores[0])).toEqual([6456810]);
    expect(detector.summary()).toMatchObject({ rom: 'smanve_101', exited: true, inGame: false, torn: 0, orphanDeltas: 0, ballsSeen: [], counts: { game_start: 1, current_scores: 191, ball_end: 0, game_end: 1, game_abandoned: 0 } });
  });

  it('why: between the game\'s start and its end the journal holds nothing but player 1\'s score', async () => {
    const { lines } = loadFixture('fixtures/nvram/smanve_101/2026-11-21-1');
    const all = deltas(lines);
    const seen = [...new Set(all.flatMap((e) => e.d.map(([o]) => o)))].sort((a, b) => a - b);
    // Player 1's score (its three low bytes), the end-of-game counter, credits: all the watch list let through.
    expect(seen).toEqual([68060, 68068, 68069, 68070, 69644]);
    const inGame = all.filter((e) => e.t > 76.385 && e.t < 686.414);
    expect(inGame).toHaveLength(190);
    expect(inGame.every((e) => e.d.every(([o]) => o >= 68068 && o <= 68071))).toBe(true);
    // Credits fall with the start, the counter rises with the end; neither moves at a ball.
    expect(all.filter((e) => e.d.some(([o]) => o === 69644)).map((e) => e.t)).toEqual([76.385]);
    expect(all.filter((e) => e.d.some(([o]) => o === 68060)).map((e) => e.t)).toEqual([686.414]);
    // What changed in NVRAM and was not on the watch list is counted, not kept.
    expect(lines.find((l) => l.includes('"table_exit"'))).toContain('"filtered_bytes":5820');
  });

  it('the earlier sessions of the same journal: one game ended, two were left; no ball end was ever read on this ROM', async () => {
    const { lines } = loadFixture('fixtures/nvram/smanve_101/2026-11-05-1');
    const { events } = replayDetector(lines, { mapFor: await lookup() });
    expect(events.filter((e) => e.kind === 'table_loaded')).toHaveLength(3);
    expect(order(events)).toEqual(['game_start', 'game_end', 'game_start', 'game_abandoned', 'game_start', 'game_abandoned']);
    expect(ofKind(events, 'game_end').map((e) => [e.scores[0], e.players])).toEqual([[29726280, 1]]);
    expect(ofKind(events, 'game_abandoned').map((e) => e.scores[0])).toEqual([14562950, 14947680]);
    expect(ofKind(events, 'ball_end')).toEqual([]);
  });

  /**
   * The recorded evidence behind C18.2's rule (`fixtures/README.md`, "Stern SAM ball ends"). The two SAM recordings that
   * kept every NVRAM byte (B10) each hold one audit record that goes up by one when a ball drains, before the bonus is
   * added. Its address differs per ROM; its place in the audit table does not (`samBallCounter`).
   */
  it('evidence: on acd_170h and twd_160h one audit record rises once per ball; on smanve_101 it reads 0, 3, 6, 8 at the four table loads; samBallCounter finds all three from the NVRAM alone', async () => {
    const mapFor = await lookup();
    const risesPerGame = (base: string, offset: number): number[] => {
      const d = new JournalDetector({ mapFor });
      const perGame: number[] = [];
      let last: number | null = null;
      for (const line of loadFixture(base).lines) {
        for (const ev of d.feed(line)) if (ev.kind === 'game_start') perGame.push(0);
        const v = d.shadow ? samRecord(d.shadow, offset) : null;
        if (v === null) continue;
        if (last !== null && v !== last) {
          // Every change is +1 and falls inside a game.
          expect(v).toBe(last + 1);
          expect(d.summary()?.inGame).toBe(true);
          perGame[perGame.length - 1]!++;
        }
        last = v;
      }
      return perGame;
    };
    // acd_170h: two 1-player games, a 2-player game, then a game left after its first ball drained.
    expect(risesPerGame('fixtures/nvram/acd_170h/2026-10-25-1', 0x26a8)).toEqual([3, 3, 6, 1]);
    // twd_160h: a 1-player game, a 2-player game, a game left during ball 1.
    expect(risesPerGame('fixtures/nvram/twd_160h/2026-10-26-1', 0x27e0)).toEqual([3, 6, 0]);
    // smanve_101: only the snapshot at each table load has these bytes. One finished game, then two that were left.
    const snapshots = ['fixtures/nvram/smanve_101/2026-11-05-1', 'fixtures/nvram/smanve_101/2026-11-21-1'].flatMap((base) =>
      loadFixture(base)
        .lines.filter((l) => l.includes('"nvram_full"'))
        .map((l) => samRecord(Uint8Array.from((JSON.parse(l) as { bytes: number[] }).bytes), 0x2440)),
    );
    expect(snapshots).toEqual([0, 3, 6, 8]);
    for (const [base, offset] of [['fixtures/nvram/acd_170h/2026-10-25-1', 0x26a8], ['fixtures/nvram/twd_160h/2026-10-26-1', 0x27e0], ['fixtures/nvram/smanve_101/2026-11-05-1', 0x2440]] as const) {
      const first = loadFixture(base).lines.find((l) => l.includes('"nvram_full"'));
      expect(samBallCounter(Uint8Array.from((JSON.parse(first!) as { bytes: number[] }).bytes)), base).toBe(offset);
      // The map's own watch list never had it: the import adds it from the ROM's .nv (C18.2).
      expect(watchOffsets(mapFor(base.split('/')[2]!)!).some((o) => o >= offset && o < offset + 16)).toBe(false);
    }
  });
});

describe('samTransition (pure)', () => {
  const sam = (scores: number[], playerCount = 1) => state({ scores, playerCount, currentBall: null, currentPlayer: null, gameOver: null });

  it('a restart from the start button mid-game abandons the open game, then starts', () => {
    expect(samTransition(sam([5000, 0, 0, 0]), sam([0, 0, 0, 0]), 7, 7, true, 1).map((e) => e.kind)).toEqual(['game_abandoned', 'game_start']);
  });

  it('a fresh NVRAM (no last game) starts at the first points; a counter rise with no game open is ignored', () => {
    expect(samTransition(sam([0, 0, 0, 0]), sam([10, 0, 0, 0]), 0, 0, false, 1).map((e) => e.kind)).toEqual(['game_start']);
    expect(samTransition(sam([10, 0, 0, 0]), sam([10, 0, 0, 0]), 4, 5, false, 1)).toEqual([]);
  });

  it('a counter jump that cannot be one game (a reset NVRAM) ends nothing', () => {
    expect(samTransition(sam([10, 0, 0, 0]), sam([10, 0, 0, 0]), 4, 900, true, 1)).toEqual([]);
  });
});

describe('map attached late (the corpus answers asynchronously)', () => {
  it('deltas before setMap still patch the shadow buffer; decoding starts when the map lands', async () => {
    const { lines } = loadFixture(FIXTURES[1]);
    const detector = new JournalDetector();
    const events: JournalEvent[] = [];
    const lookup = await mapLookup();
    for (const line of lines) {
      events.push(...detector.feed(line));
      if (detector.wantsMapFor && detector.summary()?.lines.nvram_delta === 500) {
        // Half a thousand deltas in (still in attract mode), the map arrives.
        detector.setMap(lookup(detector.wantsMapFor));
      }
    }
    expect(detector.wantsMapFor).toBeNull();
    expect(ofKind(events, 'game_end')[0].scores[0]).toBe(2318430);
    expect(detector.summary()?.ballsSeen).toEqual([1, 2, 3]);
  });
});

describe('C16.2 (hook 0.6.0): lines lost in a pipe failover, then the fresh nvram_full the hook writes', () => {
  it('the snapshot is ground truth: the lost ball end and the final score come back; without it they are wrong', async () => {
    const mapFor = await mapLookup();
    const map = mapFor('tftc_400');
    if (!map) throw new Error('no map');
    const watch = new Set(watchOffsets(map));
    // What a 0.6.0 sidecar journals: watched bytes only, one nvram_full (at hook time).
    const { lines } = loadFixture(FIXTURES[1]);
    let baseline = false;
    const journal = lines.flatMap((l) => {
      if (l.trim() === '') return [];
      if (l.includes('"nvram_full"')) {
        if (baseline) return [];
        baseline = true;
        return [l];
      }
      if (!l.includes('"nvram_delta"')) return [l];
      const e = JSON.parse(l) as { t: number; d: [number, number, number][] };
      const d = e.d.filter(([o]) => watch.has(o));
      return d.length ? [JSON.stringify({ event: 'nvram_delta', t: e.t, n: d.length, d })] : [];
    });
    const summary = (ls: string[]) => {
      const evs = replayDetector(ls, { mapFor }).events;
      return { balls: ofKind(evs, 'ball_end').map((e) => e.ball), end: ofKind(evs, 'game_end').map((e) => e.scores[0]) };
    };
    expect(summary(journal)).toEqual({ balls: [1, 2, 3], end: [2318430] });
    // Five deltas in transit when the worker died (late in ball 2): lost.
    const deltas = journal.flatMap((l, i) => (l.includes('"nvram_delta"') ? [i] : []));
    const from = deltas[Math.floor(deltas.length * 0.8)]!;
    const to = deltas[Math.floor(deltas.length * 0.8) + 5]!;
    const lossy = [...journal.slice(0, from), ...journal.slice(to)];
    expect(summary(lossy)).not.toEqual(summary(journal));
    expect(summary(lossy).end).not.toEqual([2318430]);
    // The hook's next NVRAM callback writes the whole NVRAM as it is then (the state after the lost lines).
    const now = replayJournal(journal.slice(0, to)).buffer;
    if (!now) throw new Error('no buffer');
    const t = (JSON.parse(journal[to]!) as { t: number }).t;
    const snapshot = JSON.stringify({ event: 'nvram_full', t, n: now.length, bytes: [...now] });
    expect(summary([...journal.slice(0, from), snapshot, ...journal.slice(to)])).toEqual({ balls: [1, 2, 3], end: [2318430] });
  });
});

describe('a player who quits mid-game', () => {
  it('recipe A: table_exit with a ball in play yields game_abandoned with the live scores', async () => {
    const { lines } = loadFixture(FIXTURES[1]);
    const detector = new JournalDetector({ mapFor: await mapLookup() });
    const events: JournalEvent[] = [];
    let ballEnds = 0;
    for (const line of lines) {
      const out = detector.feed(line);
      events.push(...out);
      ballEnds += out.filter((e) => e.kind === 'ball_end').length;
      if (ballEnds === 1) break; // on ball 2 now
    }
    const tail = detector.feed('{"event":"table_exit","t":100,"lines":1,"nvram_callbacks":1,"blocked_keys":0}');
    expect(tail.map((e) => e.kind)).toEqual(['game_abandoned', 'table_exit']);
    const abandoned = tail[0] as Extract<GameEvent, { kind: 'game_abandoned' }>;
    expect(abandoned.ball).toBe(2);
    expect(abandoned.player).toBe(1);
    expect(abandoned.scores[0]).toBeGreaterThan(0);
    expect(detector.summary()?.inGame).toBe(false);
    expect(detector.summary()?.counts.game_end).toBe(0);
  });

  it('script recipe: the last current_scores names the player and ball that were up', () => {
    const { lines } = loadFixture(FIXTURES[2]);
    const detector = new JournalDetector();
    for (const line of lines) {
      const out = detector.feed(line);
      if (out.some((e) => e.kind === 'ball_end')) break;
    }
    const tail = detector.feed('{"event":"table_exit","t":100,"lines":1,"nvram_callbacks":0,"blocked_keys":0}');
    expect(tail[0]).toMatchObject({ kind: 'game_abandoned', player: 1, ball: 1 });
    expect((tail[0] as Extract<GameEvent, { kind: 'game_abandoned' }>).scores[0]).toBe(1980);
  });

  it('a session that ended cleanly abandons nothing at exit', () => {
    const { lines } = loadFixture(FIXTURES[2]);
    const { detector } = replayDetector(lines);
    expect(detector.summary()?.counts.game_abandoned).toBe(0);
  });
});

function state(partial: Partial<GameState>): GameState {
  return {
    scores: [0, 0, 0, 0],
    playerCount: 1,
    currentPlayer: 1,
    currentBall: 1,
    gameOver: false,
    ballCount: 3,
    extraBalls: 0,
    credits: 0,
    other: {},
    ...partial,
  };
}

describe('detectTransition (pure)', () => {
  it('an extra ball (extra_balls decrements, ball and player unchanged) fires no ball_end', () => {
    const prev = state({ currentBall: 2, extraBalls: 1, scores: [1000, 0, 0, 0] });
    const cur = state({ currentBall: 2, extraBalls: 0, scores: [1000, 0, 0, 0] });
    expect(detectTransition(prev, cur, 10)).toEqual([]);
  });

  it('ball 0 between games never ends; game over from ball 0 is not a game end', () => {
    const prev = state({ currentBall: 0 });
    expect(detectTransition(prev, state({ currentBall: 0, gameOver: true }), 1)).toEqual([]);
    expect(detectTransition(prev, state({ currentBall: 1 }), 1)).toEqual([]);
  });

  it('player change in a 2-player game ends the previous player\'s ball', () => {
    const prev = state({ playerCount: 2, currentPlayer: 1, currentBall: 1 });
    const cur = state({ playerCount: 2, currentPlayer: 2, currentBall: 1 });
    expect(detectTransition(prev, cur, 5)).toEqual([{ kind: 'ball_end', t: 5, player: 1, ball: 1, extraBalls: 0 }]);
  });

  it('game over with a ball in play: ball_end then game_end with the final scores', () => {
    const prev = state({ currentBall: 3, scores: [5000, 0, 0, 0] });
    const cur = state({ currentBall: 3, gameOver: true, scores: [7000, 0, 0, 0] });
    expect(detectTransition(prev, cur, 9).map((e) => e.kind)).toEqual(['ball_end', 'game_end', 'current_scores']);
  });

  it('the WPC RAM-test pattern (player 85 / 170) is implausible and fires nothing', () => {
    expect(plausible(state({ currentPlayer: 85 }))).toBe(false);
    expect(plausible(state({ currentPlayer: 170, currentBall: 170 }))).toBe(false);
    expect(plausible(state({ scores: [1.5, 0, 0, 0] }))).toBe(false);
    expect(plausible(state({}))).toBe(true);
    expect(detectTransition(state({ gameOver: true }), state({ currentPlayer: 85 }), 1)).toEqual([]);
  });
});

describe('torn and foreign lines', () => {
  it('counts torn lines, ignores unknown events, and nothing happens before table_loaded', () => {
    const d = new JournalDetector();
    expect(d.feed('{"event":"lock","t":1,"locked":true}')).toEqual([]);
    expect(d.feed('{"event":"nvram_del')).toEqual([]);
    expect(d.feed('{"event":"table_loaded","t":0,"table":"T","recipe":"B","rom":"","lib":"0.1.0","session":"s","locked":false}')).toHaveLength(1);
    expect(d.feed('{"event":"something_new","t":2}')).toEqual([]);
    expect(d.feed('{"event":"lock","t":3,"locked":true}')).toEqual([{ kind: 'lock', t: 3, locked: true }]);
    expect(d.feed('not json')).toEqual([]);
    expect(d.summary()).toMatchObject({ torn: 2, rom: null, recipe: 'B', lines: { table_loaded: 1, something_new: 1, lock: 1 } });
  });
});

describe('hook events the detector passes through', () => {
  it('embedded_patch (hook 0.4.1, C10): the patch ran from the table\'s own script', () => {
    const d = new JournalDetector();
    expect(d.feed('{"event":"table_loaded","t":0,"table":"MB","recipe":"A","rom":"mb_106b","lib":"0.4.1","session":"2026-10-29T10:00:00","locked":false}')).toEqual([expect.objectContaining({ kind: 'table_loaded' })]);
    expect(d.feed('{"event":"embedded_patch","t":0.512,"original":"C:\\\\Tables\\\\MB.vpx"}')).toEqual([{ kind: 'embedded_patch', t: 0.512, original: 'C:\\Tables\\MB.vpx' }]);
    expect(d.feed('{"event":"stale_sidecar","t":0.6,"detail":"size 1 vs 2","original":"x"}')).toEqual([{ kind: 'stale_sidecar', t: 0.6, detail: 'size 1 vs 2' }]);
  });
});

// ------------------------------------------------------------- B10.2: Bally / Stern M100 and Gottlieb System 3 --

/** NVRAM region base of a compiled map (journal offsets count from it). */
const nvBase = (map: CompiledMap) => map.platform.layout.find((r) => r.type === 'nvram')?.address ?? 0;

/**
 * Write a BCD score the way the machine shows it: on a nibble platform (Bally / Stern M100: one digit per
 * byte in the high nibble, little-endian) at least `00` with blank (0xF) leading digits; null blanks the
 * whole display. On a byte platform (System 3) packed BCD, big-endian.
 */
function putScore(map: CompiledMap, buf: Uint8Array, entry: JsonObject, value: number | null): void {
  const offs = descriptorOffsets(entry).map((a) => a - nvBase(map));
  const region = map.platform.layout.find((r) => r.type === 'nvram');
  const nibble = region?.nibble ?? 'both';
  const little = map.platform.endian === 'little';
  const order = little ? offs : [...offs].reverse(); // least significant first
  if (nibble === 'both') {
    let v = value ?? 0;
    for (const o of order) {
      buf[o] = ((Math.floor(v / 10) % 10) << 4) | (v % 10);
      v = Math.floor(v / 100);
    }
    return;
  }
  const digits = value === null ? 0 : Math.max(2, String(value).length);
  order.forEach((o, i) => {
    const d = i < digits ? Math.floor((value ?? 0) / 10 ** i) % 10 : 0xf;
    buf[o] = nibble === 'high' ? (d << 4) | (buf[o]! & 0x0f) : (buf[o]! & 0xf0) | d;
  });
}

/** Set a `bool` lamp descriptor so it decodes as `on` (honours `mask`, `invert` and the high nibble). */
function putBool(map: CompiledMap, buf: Uint8Array, entry: JsonObject, on: boolean): void {
  const o = (descriptorOffsets(entry)[0] as number) - nvBase(map);
  const nibble = map.platform.layout.find((r) => r.type === 'nvram')?.nibble ?? 'both';
  let bit = Number(entry['mask'] ?? 0xff);
  if (nibble === 'high') bit <<= 4;
  const raw = entry['invert'] === true ? !on : on;
  buf[o] = raw ? buf[o]! | bit : buf[o]! & ~bit;
}

/** A synthetic recipe-A journal: one baseline snapshot, then one delta line per changed buffer. */
class Journal {
  readonly lines: string[] = [];
  private last: Uint8Array;
  private t = 1;
  constructor(rom: string, readonly buf: Uint8Array) {
    this.lines.push(JSON.stringify({ event: 'table_loaded', t: 0, table: rom, recipe: 'A', rom, lib: '0.5.0', session: 's', locked: false }));
    this.lines.push(JSON.stringify({ event: 'nvram_full', t: 0.5, bytes: [...buf] }));
    this.last = Uint8Array.from(buf);
  }
  /** Journal what changed since the last line (the hook's `nvram_delta` triples: index, new, old). */
  step(): this {
    const d: [number, number, number][] = [];
    for (let i = 0; i < this.buf.length; i++) if (this.buf[i] !== this.last[i]) d.push([i, this.buf[i]!, this.last[i]!]);
    if (d.length) this.lines.push(JSON.stringify({ event: 'nvram_delta', t: this.t++, n: d.length, d }));
    this.last = Uint8Array.from(this.buf);
    return this;
  }
  exit(): string[] {
    return [...this.lines, JSON.stringify({ event: 'table_exit', t: this.t++, lines: this.lines.length, nvram_callbacks: 1, blocked_keys: 0 })];
  }
}

const kinds = (events: JournalEvent[]) => games(events).filter((e) => e.kind !== 'current_scores').map((e) => e.kind);

describe('Bally AS-2518-35 and Stern M100: games from the lamp and the last-game scores (B10.2, synthetic)', () => {
  const lookup = async (rom: string) => {
    const map = await corpus.mapFor(rom);
    if (!map) throw new Error(`no map for ${rom}`);
    return map;
  };

  /** A machine in attract after a game of `last` points: GAME OVER lit, displays and last-game scores alike. */
  const machine = (map: CompiledMap, last: number[]) => {
    const inputs = ballyLiveInputs(map);
    if (!inputs) throw new Error('not a Bally family map');
    const buf = new Uint8Array(0x100);
    const scores = map.gameState['scores']!;
    const show = (vals: (number | null)[], entries: JsonObject[]) => entries.forEach((e, i) => putScore(map, buf, e, vals[i] ?? null));
    const pad = (vals: number[]) => scores.map((_, i) => (i < vals.length ? vals[i]! : null));
    show(pad(last), scores);
    show(pad(last), inputs.finalScores);
    putBool(map, buf, inputs.lamp, true);
    return {
      buf,
      lamp: (on: boolean) => putBool(map, buf, inputs.lamp, on),
      displays: (vals: number[]) => show(pad(vals), scores),
      finals: (vals: number[]) => show(pad(vals), inputs.finalScores),
      /** The ROM's game-over copy spread over two callbacks: the low digits of player 1's last-game score, then the rest. */
      finalsInParts: (vals: number[], j: Journal) => {
        const done = Uint8Array.from(buf);
        pad(vals).forEach((v, i) => putScore(map, done, inputs.finalScores[i]!, v));
        const base = nvBase(map);
        for (const a of descriptorOffsets(inputs.finalScores[0]!).slice(0, 3)) buf[a - base] = done[a - base]!;
        j.step();
        buf.set(done);
        j.step();
      },
    };
  };

  for (const rom of ['eballdlx', 'stingray']) {
    it(`${rom}: the synthetic NVRAM decodes as intended (lamp, displays, last-game scores)`, async () => {
      const map = await lookup(rom);
      const m = machine(map, [734560]);
      let st = decodeGameState(map, m.buf);
      expect(st.gameOver).toBe(true);
      expect(st.scores).toEqual([734560, 0, 0, 0]);
      expect(st.currentBall).toBeNull(); // CPU RAM
      expect(plausible(st)).toBe(true);
      m.lamp(false);
      m.displays([0]);
      st = decodeGameState(map, m.buf);
      expect(st.gameOver).toBe(false);
      expect(st.scores).toEqual([0, 0, 0, 0]);
      expect(decodeFinalScores(map, m.buf)).toEqual([734560, 0, 0, 0]);
    });

    it(`${rom}: a 1-player game is start then end, with the last-game scores; a copy in parts ends it once`, async () => {
      const map = await lookup(rom);
      const m = machine(map, [734560]);
      const j = new Journal(rom, m.buf);
      m.lamp(false);
      j.step(); // the lamp first: the displays still show the last game, no start yet
      m.displays([0]);
      j.step(); // now a start
      m.displays([12000]);
      j.step();
      m.displays([87650]);
      j.step();
      m.lamp(true);
      j.step(); // GAME OVER lit, the last-game record not yet written
      m.finalsInParts([87650], j);
      const { events, detector } = replayDetector(j.exit(), { mapFor: (r) => (r === rom ? map : null) });
      expect(kinds(events)).toEqual(['game_start', 'game_end']);
      const end = ofKind(events, 'game_end')[0]!;
      expect(end).toMatchObject({ scores: [87650, 0, 0, 0], players: 1, t: 7 });
      expect(ofKind(events, 'current_scores').map((e) => e.scores[0])).toEqual([0, 12000, 87650]);
      expect(detector.summary()).toMatchObject({ inGame: false, counts: { ball_end: 0, game_abandoned: 0 } });
    });

    it(`${rom}: a 2-player game ends with both scores and 2 players; the displays clearing first also starts`, async () => {
      const map = await lookup(rom);
      const m = machine(map, [500000]);
      const j = new Journal(rom, m.buf);
      m.displays([0]);
      j.step(); // displays cleared with the lamp still lit: not yet
      m.lamp(false);
      j.step(); // start
      m.displays([0, 0]);
      j.step(); // player 2 added
      m.displays([31000, 64000]);
      j.step();
      m.lamp(true);
      j.step(); // the lamp first this time: the end waits for the last-game scores
      m.finals([31000, 64000]);
      j.step();
      const { events } = replayDetector(j.exit(), { mapFor: () => map });
      expect(kinds(events)).toEqual(['game_start', 'game_end']);
      expect(ofKind(events, 'game_end')[0]).toMatchObject({ scores: [31000, 64000, 0, 0], players: 2 });
    });

    it(`${rom}: a reset and new game mid-game abandons the first; table_exit abandons the second`, async () => {
      const map = await lookup(rom);
      const m = machine(map, [500000]);
      const j = new Journal(rom, m.buf);
      m.lamp(false);
      m.displays([0]);
      j.step();
      m.displays([3000]);
      j.step();
      m.lamp(true); // F3: the machine reboots into attract, the displays still show 3,000
      j.step();
      m.lamp(false);
      m.displays([0]);
      j.step();
      m.displays([40]);
      j.step();
      const { events } = replayDetector(j.exit(), { mapFor: () => map });
      expect(kinds(events)).toEqual(['game_start', 'game_abandoned', 'game_start', 'game_abandoned']);
      expect(ofKind(events, 'game_abandoned').map((e) => e.scores[0])).toEqual([3000, 40]);
      expect(ofKind(events, 'game_end')).toHaveLength(0);
    });

    it(`${rom}: an attract lamp flicker over the last game's scores starts nothing; the old record never re-posts`, async () => {
      const map = await lookup(rom);
      const m = machine(map, [734560]);
      const j = new Journal(rom, m.buf);
      for (let i = 0; i < 3; i++) {
        m.lamp(false);
        j.step();
        m.lamp(true);
        j.step();
      }
      m.displays([999990]); // the high score to date in the displays
      j.step();
      m.displays([734560]);
      j.step();
      const { events } = replayDetector(j.exit(), { mapFor: () => map });
      expect(kinds(events)).toEqual([]);
    });
  }

  it('ballyTransition (pure): displays at 0 mid-game with the lamp off are not a restart; the start\'s own record is not an end', () => {
    const f = (scores: number[], gameOver: boolean, finals: number[]) => ({ state: state({ scores, gameOver, currentBall: null, currentPlayer: null, playerCount: null }), finals });
    expect(ballyTransition(f([5000, 0, 0, 0], false, [100, 0, 0, 0]), f([0, 0, 0, 0], false, [100, 0, 0, 0]), true, [100, 0, 0, 0], 1)).toEqual([]);
    expect(ballyTransition(f([100, 0, 0, 0], false, [100, 0, 0, 0]), f([100, 0, 0, 0], true, [100, 0, 0, 0]), true, [100, 0, 0, 0], 1)).toEqual([]);
    expect(ballyTransition(f([100, 0, 0, 0], false, [100, 0, 0, 0]), f([100, 0, 0, 0], true, [100, 0, 0, 0]), true, [7, 0, 0, 0], 1).map((e) => e.kind)).toEqual(['game_end']);
    // A score past seven BCD digits cannot be a display: the state is rejected and nothing fires.
    expect(ballyTransition(f([0, 0, 0, 0], true, [1, 0, 0, 0]), f([1.5, 0, 0, 0], false, [1, 0, 0, 0]), false, null, 1)).toEqual([]);
  });

  it('the watched offsets (what an imported table journals) give the same game', async () => {
    const map = await lookup('eballdlx');
    const watch = new Set(gameStateOffsets(map));
    const m = machine(map, [734560]);
    const j = new Journal('eballdlx', m.buf);
    m.buf[0x80] = 0x55; // an audit byte nobody watches
    m.lamp(false);
    m.displays([0]);
    j.step();
    m.displays([87650]);
    j.step();
    m.finals([87650]);
    m.lamp(true);
    j.step();
    const filtered = j.exit().flatMap((l) => {
      if (!l.includes('"nvram_delta"')) return [l];
      const e = JSON.parse(l) as { t: number; d: [number, number, number][] };
      const d = e.d.filter(([o]) => watch.has(o));
      return d.length ? [JSON.stringify({ event: 'nvram_delta', t: e.t, n: d.length, d })] : [];
    });
    const { events } = replayDetector(filtered, { mapFor: () => map });
    expect(kinds(events)).toEqual(['game_start', 'game_end']);
    expect(ofKind(events, 'game_end')[0]?.scores[0]).toBe(87650);
  });
});

describe('Gottlieb System 3: the ball byte carries flags in its high nibble (masked 0x0F by default)', () => {
  /** Freddy / Cue Ball Wizard NVRAM (8 KB at 0x0000): ball byte 0x15, player 0x200, player count + game over 0x201, balls per game 0xD5F. */
  const run = (map: CompiledMap, rom: string) => {
    const buf = new Uint8Array(0x2000);
    buf[0xd5f] = 0x03;
    buf[0x15] = 0x70; // attract: ball 0 with the flag bits the owner's .nv files showed
    const p1 = map.gameState['scores']![0]!;
    putScore(map, buf, p1, 36898150);
    const j = new Journal(rom, buf);
    buf[0x201] = 1; // one player: game over goes off
    buf[0x15] = 0x71;
    putScore(map, buf, p1, 0);
    j.step();
    putScore(map, buf, p1, 120000);
    j.step();
    buf[0x15] = 0x72;
    j.step();
    putScore(map, buf, p1, 450000);
    buf[0x15] = 0x73;
    j.step();
    putScore(map, buf, p1, 910000);
    buf[0x201] = 0; // game over
    buf[0x15] = 0x70;
    j.step();
    return replayDetector(j.exit(), { mapFor: () => map });
  };

  for (const rom of ['freddy', 'cueball']) {
    it(`${rom}: a 3-ball game with the ball at 0x71..0x73 then 0x70 is start, three ball ends, end`, async () => {
      const map = (await corpus.mapFor(rom))!;
      const { events } = run(map, rom);
      expect(kinds(events)).toEqual(['game_start', 'ball_end', 'ball_end', 'ball_end', 'game_end']);
      expect(ofKind(events, 'ball_end').map((e) => e.ball)).toEqual([1, 2, 3]);
      expect(ofKind(events, 'game_end')[0]).toMatchObject({ scores: [910000, 0, 0, 0], players: 1 });
    });

    it(`${rom}: without the default mask the same journal is implausible throughout and fires nothing (the bug)`, async () => {
      const map = (await corpus.mapFor(rom))!;
      const unmasked: CompiledMap = { ...map, gameState: { ...map.gameState, current_ball: map.gameState['current_ball']!.map(({ mask: _m, ...e }) => e) } };
      const { events } = run(unmasked, rom);
      expect(kinds(events)).toEqual([]);
    });
  }
});

describe('A16.2: the high-score list (the initials hold of a match)', () => {
  /**
   * A small machine: player 1's score in bytes 0..2 (BCD), ball in 3, player in 4, game over in 5; two high-score
   * entries, initials then score: bytes 8..10 + 11..13 and 16..18 + 19..21. Byte 30 is watched by nobody.
   */
  const MAP = compileMap(
    {
      _fileformat: 0.8,
      _metadata: { version: 1, roms: ['hs'], ramsize: 32 },
      game_state: {
        scores: [{ encoding: 'bcd', start: 0, length: 3 }],
        current_ball: { encoding: 'int', start: 3 },
        current_player: { encoding: 'int', start: 4 },
        game_over: { encoding: 'bool', start: 5 },
      },
      high_scores: [
        { label: 'Grand Champion', short_label: 'GC', initials: { encoding: 'ch', start: 8, length: 3 }, score: { encoding: 'bcd', start: 11, length: 3 } },
        { label: 'First Place', short_label: '1st', initials: { encoding: 'ch', start: 16, length: 3 }, score: { encoding: 'bcd', start: 19, length: 3 } },
      ],
    },
    () => null,
  );
  const bcd3 = (buf: Uint8Array, at: number, value: number): void => {
    const s = String(value).padStart(6, '0');
    for (let i = 0; i < 3; i++) buf[at + i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16);
  };
  const text = (buf: Uint8Array, at: number, s: string): void => {
    for (let i = 0; i < s.length; i++) buf[at + i] = s.charCodeAt(i);
  };
  /** At table load: game over, GC "AAA" 500,000 and first place "BBB" 100,000. */
  const boot = (): Uint8Array => {
    const buf = new Uint8Array(32);
    buf[5] = 1;
    text(buf, 8, 'AAA');
    bcd3(buf, 11, 500_000);
    text(buf, 16, 'BBB');
    bcd3(buf, 19, 100_000);
    return buf;
  };
  /** The journal of a patch that watches `watch` only (the hook journals nothing else). */
  class Table {
    readonly detector = new JournalDetector({ mapFor: (rom) => (rom === 'hs' ? MAP : null) });
    readonly events: JournalEvent[] = [];
    readonly buf = boot();
    private last: Uint8Array;
    private t = 1;
    constructor(private readonly watch: Set<number>) {
      this.feed({ event: 'table_loaded', t: 0, table: 'hs', recipe: 'A', rom: 'hs', lib: '0.5.1', session: 's', locked: false });
      this.feed({ event: 'nvram_full', t: 0.5, bytes: [...this.buf] });
      this.last = Uint8Array.from(this.buf);
    }
    private feed(line: object): JournalEvent[] {
      const out = this.detector.feed(JSON.stringify(line));
      this.events.push(...out);
      return out;
    }
    step(): JournalEvent[] {
      const d: [number, number, number][] = [];
      for (let i = 0; i < this.buf.length; i++) if (this.buf[i] !== this.last[i] && this.watch.has(i)) d.push([i, this.buf[i]!, this.last[i]!]);
      this.last = Uint8Array.from(this.buf);
      return d.length ? this.feed({ event: 'nvram_delta', t: this.t++, n: d.length, d }) : [];
    }
    /** One one-ball game to `score`: the game end comes with the ball's end, as on WPC. */
    play(score: number): JournalEvent[] {
      this.buf[5] = 0;
      this.buf[3] = 1;
      this.buf[4] = 1;
      bcd3(this.buf, 0, 0);
      this.step();
      bcd3(this.buf, 0, score);
      this.step();
      this.buf[5] = 1;
      return this.step();
    }
  }
  const NEW_PATCH = new Set(watchOffsets(MAP));
  const OLD_PATCH = new Set(gameStateOffsets(MAP));

  it('the watch list of a map with high_scores holds their initials and score bytes; without them it is the game state alone', () => {
    expect(highScoreOffsets(MAP)).toEqual([8, 9, 10, 11, 12, 13, 16, 17, 18, 19, 20, 21]);
    expect(watchOffsets(MAP)).toEqual([0, 1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 16, 17, 18, 19, 20, 21]);
    const bare: CompiledMap = { ...MAP, highScores: [] };
    expect(highScoreOffsets(bare)).toEqual([]);
    expect(watchOffsets(bare)).toEqual(gameStateOffsets(bare));
  });

  it('a delta in the high-score bytes yields high_scores_changed with the list as it reads now, after the game events of its line', () => {
    const tb = new Table(NEW_PATCH);
    const end = tb.play(300_000);
    expect(end.map((e) => e.kind)).toEqual(['ball_end', 'game_end']);
    expect(tb.events.some((e) => e.kind === 'high_scores_changed')).toBe(false);
    // The machine moves the old first place out and writes the new entry, score first.
    bcd3(tb.buf, 19, 300_000);
    text(tb.buf, 16, '   ');
    expect(tb.step()).toEqual([
      { kind: 'high_scores_changed', t: 4, entries: [{ label: 'Grand Champion', shortLabel: 'GC', initials: 'AAA', score: 500_000 }, { label: 'First Place', shortLabel: '1st', initials: null, score: 300_000 }] },
    ]);
    text(tb.buf, 16, 'JTM');
    const [ev] = tb.step();
    expect(ev).toMatchObject({ kind: 'high_scores_changed', entries: [{ initials: 'AAA' }, { initials: 'JTM', score: 300_000 }] });
    // Not a game event: nothing is counted, no game is open.
    expect(tb.detector.summary()).toMatchObject({ inGame: false, counts: { game_start: 1, ball_end: 1, game_end: 1 } });
    // A delta that rewrites the same bytes, and one elsewhere, say nothing.
    expect(tb.detector.feed(JSON.stringify({ event: 'nvram_delta', t: 9, n: 1, d: [[16, 'J'.charCodeAt(0), 0]] }))).toEqual([]);
    expect(tb.detector.feed(JSON.stringify({ event: 'nvram_delta', t: 10, n: 1, d: [[30, 7, 0]] }))).toEqual([]);
  });

  it('a later snapshot that differs in the high-score bytes says so too; the first snapshot is the baseline', () => {
    const tb = new Table(OLD_PATCH);
    expect(tb.events.map((e) => e.kind)).toEqual(['table_loaded']);
    const next = boot();
    text(next, 8, 'JTM');
    const out = tb.detector.feed(JSON.stringify({ event: 'nvram_full', t: 20, bytes: [...next] }));
    expect(out).toMatchObject([{ kind: 'high_scores_changed', entries: [{ initials: 'JTM', score: 500_000 }, { initials: 'BBB' }] }]);
  });

  it('highScoreCheck: a score above the lowest entry qualifies, a tie or less does not, the asked game itself is not counted', () => {
    const tb = new Table(NEW_PATCH);
    expect(tb.detector.highScoreCheck(100_001)).toEqual({ qualifies: true, listed: false, lowest: 100_000 });
    expect(tb.detector.highScoreCheck(99_999)).toEqual({ qualifies: false, listed: false, lowest: 100_000 });
    expect(tb.detector.highScoreCheck(0)).toMatchObject({ qualifies: false });
    // A score the list already shows is on it (the machine wrote the entry before the question).
    expect(tb.detector.highScoreCheck(100_000)).toEqual({ qualifies: true, listed: true, lowest: 100_000 });
    // The game end came with the last ball (WPC): the game asked about is already among the finished ones.
    tb.play(300_000);
    expect(tb.detector.highScoreCheck(300_000)).toEqual({ qualifies: true, listed: false, lowest: 100_000 });
  });

  it("highScoreCheck with an older patch (the list frozen at table load): this sitting's earlier games are put in", () => {
    const tb = new Table(OLD_PATCH);
    tb.play(300_000);
    // The machine now has AAA 500,000 and the 300,000 game; the journal still shows BBB 100,000.
    bcd3(tb.buf, 19, 300_000);
    expect(tb.step()).toEqual([]);
    expect(tb.detector.highScoreCheck(200_000)).toEqual({ qualifies: false, listed: false, lowest: 300_000 });
    expect(tb.detector.highScoreCheck(300_001)).toEqual({ qualifies: true, listed: false, lowest: 300_000 });
    // With the current patch the journal shows the write, and the earlier game is not counted twice.
    const cur = new Table(NEW_PATCH);
    cur.play(300_000);
    bcd3(cur.buf, 19, 300_000);
    cur.step();
    expect(cur.detector.highScoreCheck(200_000)).toEqual({ qualifies: false, listed: false, lowest: 300_000 });
    expect(cur.detector.highScoreCheck(400_000)).toEqual({ qualifies: true, listed: false, lowest: 300_000 });
  });

  it('highScoreCheck has no answer without a map, without high_scores, or on an original table', () => {
    expect(new JournalDetector().highScoreCheck(1)).toBeNull();
    const noMap = new JournalDetector();
    noMap.feed(JSON.stringify({ event: 'table_loaded', t: 0, table: 'x', recipe: 'A', rom: 'unknown', lib: '0.5.1', session: 's', locked: false }));
    noMap.feed(JSON.stringify({ event: 'nvram_full', t: 0.5, bytes: [...boot()] }));
    expect(noMap.highScoreCheck(999_999)).toBeNull();
    const bare = new JournalDetector({ mapFor: () => ({ ...MAP, highScores: [] }) });
    bare.feed(JSON.stringify({ event: 'table_loaded', t: 0, table: 'x', recipe: 'A', rom: 'hs', lib: '0.5.1', session: 's', locked: false }));
    bare.feed(JSON.stringify({ event: 'nvram_full', t: 0.5, bytes: [...boot()] }));
    expect(bare.highScoreCheck(999_999)).toBeNull();
    const original = new JournalDetector({ mapFor: () => MAP });
    original.feed(JSON.stringify({ event: 'table_loaded', t: 0, table: 'x', recipe: 'B', rom: null, lib: '0.5.1', session: 's', locked: false }));
    original.feed(JSON.stringify({ event: 'game_end', t: 5, scores: [900_000], players: 1 }));
    expect(original.highScoreCheck(999_999)).toBeNull();
  });
});

describe('B28: a start with no game played (congo_21, the owner\'s rig, 2026-11-21 and 2026-11-30)', () => {
  it('four table loads: the boot, the operator\'s menu and nothing played start no game; every game played does', async () => {
    const { lines } = loadFixture('fixtures/nvram/congo_21/2026-11-30-1');
    const seen: Record<string, string[]> = {};
    let session = '';
    for (const ev of replayDetector(lines, { mapFor: await mapLookup() }).events) {
      if (ev.kind === 'table_loaded') seen[(session = ev.session ?? '')] = [];
      else if (ev.kind === 'game_start') seen[session]!.push(`start ${ev.t}`);
      else if (ev.kind === 'game_end') seen[session]!.push(`end ${ev.scores.slice(0, 2).join(' ')}`);
      else if (ev.kind === 'game_abandoned') seen[session]!.push('abandoned');
    }
    expect(seen).toEqual({
      // Seven false starts (one in the boot, six around the menu), four of them ended at once at the old 50,968,020.
      // Then a two-player game, a one-player game, and one VPinMAME crashed out of.
      '2026-11-21T23:36:42': ['start 313.227', 'end 193124680 362488930', 'start 831.516', 'end 244896290 0', 'start 971.898'],
      // Opened and closed. The second posted 86,984,000 (quit on 2026-11-24) as an abandoned game and used an attempt.
      '2026-11-30T18:18:36': [],
      '2026-11-30T18:19:38': [],
      // The boot's start at 3.391 used an attempt too, so the third game was over the limit of five.
      '2026-11-30T18:20:44': ['start 14.359', 'end 172816610 0', 'start 127.398', 'end 899807970 0', 'start 830.766', 'end 2743391000 0'],
    });
  });

  const GAME_OVER = 135;
  const PLAYER = 946;
  const BALL = 947;
  const P1 = 5794;
  /** A Congo at game over on ball 1 with `old` as the third byte of the last score. */
  async function table(old: number) {
    const map = await corpus.mapFor('congo_21');
    const d = new JournalDetector({ mapFor: () => map });
    const bytes = new Array<number>(0x3000).fill(0);
    bytes[GAME_OVER] = bytes[PLAYER] = bytes[BALL] = 1;
    bytes[P1] = old;
    d.feed(JSON.stringify({ event: 'table_loaded', t: 0, table: 'Congo', recipe: 'A', rom: 'congo_21', session: 's' }));
    d.feed(JSON.stringify({ event: 'nvram_full', t: 0.3, bytes }));
    const delta = (t: number, ...w: [number, number][]) => games(d.feed(JSON.stringify({ event: 'nvram_delta', t, d: w.map(([o, v]) => [o, v, 0]) })));
    const exit = (t: number) => games(d.feed(JSON.stringify({ event: 'table_exit', t })));
    return { d, delta, exit };
  }
  const kinds = (ev: GameEvent[]) => ev.map((e) => e.kind);

  it('the menu\'s false start looks like a real one for 55 ms (ball 1, player 1), and is dropped at game over', async () => {
    const { d, delta, exit } = await table(0x50);
    expect(delta(34.551, [GAME_OVER, 0])).toEqual([]);
    expect(d.pendingStart).toBe(34.551);
    expect(delta(34.605, [PLAYER, 0], [BALL, 0])).toEqual([]);
    expect(delta(34.887, [GAME_OVER, 1], [PLAYER, 1], [BALL, 1])).toEqual([]);
    expect(d.pendingStart).toBeNull();
    expect(exit(60)).toEqual([]);
    expect(d.summary()).toMatchObject({ inGame: false, counts: { game_start: 0, ball_end: 0, game_end: 0, game_abandoned: 0 } });
  });

  it('a slow machine: the boot\'s start is not believed however long it stands, because no ball is up', async () => {
    const { d, delta, exit } = await table(0x50);
    expect(delta(3, [GAME_OVER, 0x55], [PLAYER, 0x55], [BALL, 0x55])).toEqual([]);
    expect(delta(3.1, [GAME_OVER, 0], [PLAYER, 0], [BALL, 0])).toEqual([]);
    expect(d.pendingStart).toBe(3.1);
    expect(d.settlePendingStart()).toEqual([]);
    expect(delta(9, [7450, 3])).toEqual([]); // a credit, 6 s later
    expect(delta(9.5, [GAME_OVER, 1], [PLAYER, 1], [BALL, 1])).toEqual([]);
    expect(exit(20)).toEqual([]);
  });

  it('a real start is told as soon as its scores reset, with its own time, before its scores', async () => {
    const { delta } = await table(0x50);
    expect(delta(14.359, [GAME_OVER, 0])).toEqual([]);
    const ev = delta(14.508, [P1, 0]);
    expect(kinds(ev)).toEqual(['game_start', 'current_scores']);
    expect(ev[0]).toMatchObject({ t: 14.359 });
  });

  it('a start with no score to reset counts once it has stood for a second: at the next line, or when the caller settles it', async () => {
    const next = await table(0);
    expect(next.delta(10, [GAME_OVER, 0])).toEqual([]);
    expect(next.delta(10.5, [7450, 3])).toEqual([]);
    expect(next.delta(15, [P1, 0x10])).toMatchObject([{ kind: 'game_start', t: 10 }, { kind: 'current_scores' }]);

    const live = await table(0);
    live.delta(10, [GAME_OVER, 0]);
    expect(live.d.settlePendingStart()).toMatchObject([{ kind: 'game_start', t: 10 }]);
    expect(live.d.settlePendingStart()).toEqual([]);
    expect(live.d.summary()).toMatchObject({ inGame: true, counts: { game_start: 1 } });
  });

  it('a game quit before it scored still counts: the table closed, or game over, more than a second after the start', async () => {
    const closed = await table(0);
    closed.delta(10, [GAME_OVER, 0]);
    expect(kinds(closed.exit(13))).toEqual(['game_start', 'game_abandoned']);

    const over = await table(0);
    over.delta(10, [GAME_OVER, 0]);
    expect(kinds(over.delta(40, [GAME_OVER, 1]))).toEqual(['game_start', 'ball_end', 'game_end']);

    const atOnce = await table(0);
    atOnce.delta(10, [GAME_OVER, 0]);
    expect(atOnce.exit(10.4)).toEqual([]);
    expect(atOnce.d.pendingStart).toBeNull();
  });
});

describe('C18.4: smanve_101 played headless with an extra ball in every game (libpinmame, 2026-12-20)', () => {
  const order = (events: JournalEvent[]) => games(events).filter((e) => e.kind !== 'current_scores').map((e) => e.kind);
  const balls = (n: number): string[] => Array.from({ length: n }, () => 'ball_end');
  /** The four drains the machine answered with the same player's ball again (its own ball and player bytes; the meta file). */
  const EXTRA_BALL_DRAINS = [375.7, 1172.8, 1667.6, 2220.3];
  /** smanve_101's extra-balls audit, the record after balls played (0x2440). */
  const EXTRA = 0x2450;

  it('two 1-player games and a 2-player game: 16 drains, 12 ball ends, numbered the way the machine numbered its balls', async () => {
    const { lines, meta } = loadFixture('fixtures/nvram/smanve_101/2026-12-20-1');
    const map = await corpus.mapFor('smanve_101');
    const { events, detector } = replayDetector(lines, { mapFor: () => map });
    expect(order(events)).toEqual(['game_start', ...balls(3), 'game_end', 'game_start', ...balls(3), 'game_end', 'game_start', ...balls(6), 'game_end']);
    const be = ofKind(events, 'ball_end');
    expect(be.map((e) => [e.player, e.ball, Math.round(e.t)])).toEqual([
      [1, 1, 245],
      [1, 2, 457],
      [1, 3, 534],
      [1, 1, 890],
      [1, 2, 1261],
      [1, 3, 1353],
      // The 2-player game: player 1 shot again on ball 1, player 2 on ball 2; the turn order is the machine's.
      [1, 1, 1857],
      [2, 1, 1966],
      [1, 2, 2073],
      [2, 2, 2291],
      [1, 3, 2360],
      [2, 3, 2500],
    ]);
    for (const t of EXTRA_BALL_DRAINS) expect(be.some((e) => Math.abs(e.t - t) < 2), `a ball end at the extra-ball drain t=${t}`).toBe(false);
    const ends = ofKind(events, 'game_end');
    expect(ends.map((e) => e.scores.slice(0, e.players ?? 1))).toEqual([[250082040], [385004600], [245507540, 229222140]]);
    expect(detector.samBallAudit).toBe(0x2440);
    expect(meta.games).toBe(3);
    expect(detector.summary()).toMatchObject({ exited: true, inGame: false, torn: 0, counts: { ball_end: 12, game_end: 3, game_abandoned: 0 } });
  });

  it('the same games as a 0.3.3 patch journals them (no extra-balls audit): every drain is a ball end, which is what passed the turn on 2026-12-19', async () => {
    const { lines } = loadFixture('fixtures/nvram/smanve_101/2026-12-20-1');
    const map = await corpus.mapFor('smanve_101');
    const older = lines.flatMap((l) => {
      if (!l.includes('"nvram_delta"')) return [l];
      const e = JSON.parse(l) as { t: number; d: [number, number, number][] };
      const d = e.d.filter(([o]) => o < EXTRA || o >= EXTRA + 16);
      return d.length ? [JSON.stringify({ event: 'nvram_delta', t: e.t, n: d.length, d })] : [];
    });
    const { events } = replayDetector(older, { mapFor: () => map });
    expect(order(events)).toEqual(['game_start', ...balls(4), 'game_end', 'game_start', ...balls(4), 'game_end', 'game_start', ...balls(8), 'game_end']);
    const be = ofKind(events, 'ball_end');
    // The extra-ball drain of game 1 is "ball 2", and the real ball 2 and 3 come out as balls 3 and 4.
    expect(be.slice(0, 4).map((e) => [e.player, e.ball])).toEqual([[1, 1], [1, 2], [1, 3], [1, 4]]);
    for (const t of EXTRA_BALL_DRAINS) expect(be.some((e) => Math.abs(e.t - t) < 2), `the extra-ball drain t=${t}`).toBe(true);
  });
});
