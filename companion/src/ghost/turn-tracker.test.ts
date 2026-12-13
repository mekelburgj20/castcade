import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../match/clock.js';
import { replayDetector, type GameEvent } from '../witness/journal-detector.js';
import { readJournalLines } from '../witness/journal-replay.js';
import { createMapCorpus } from '../witness/maps.js';
import { BALL_END_SETTLE_MS, toGhostTurn, TurnTracker, type TurnTrackerFeed, type TurnTrackerRefusal } from './turn-tracker.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));

const start = (players: number | null = 1): GameEvent => ({ kind: 'game_start', t: 0, players });
const scores = (score: number | null, ball: number | null = 1, player: number | null = 1): GameEvent => ({ kind: 'current_scores', t: 0, scores: [score, 0, 0, 0], player, ball });
const ballEnd = (ball: number, extraBalls: number | null = 0, player: number | null = 1): GameEvent => ({ kind: 'ball_end', t: 0, player, ball, extraBalls });
const gameEnd = (score: number, players: number | null = 1): GameEvent => ({ kind: 'game_end', t: 0, scores: [score, 0, 0, 0], players });

/** A tracker on a manual clock with everything it says written down in order. */
function tracked(ballsPerGame: number | null = 3) {
  const clock = new ManualClock(1_000_000);
  const tracker = new TurnTracker({ clock, ballsPerGame });
  const said: string[] = [];
  const refusals: TurnTrackerRefusal[] = [];
  tracker.onTurnBegan((t) => said.push(`began ${t.ballNumber}`));
  tracker.onScore((s) => said.push(`score ${s}`));
  tracker.onBallEnded((b) => said.push(`ended ${b.ballNumber} ${b.finalScore}${b.shootAgain ? ' again' : ''}`));
  tracker.onGameEnded((g) => said.push(`over ${g.finalScore}`));
  tracker.onRefused((r) => refusals.push(r));
  /** Feed events; a number between them moves the clock that many milliseconds. */
  const play = (...steps: Array<TurnTrackerFeed | number>): Array<TurnTrackerRefusal | null> => {
    const out: Array<TurnTrackerRefusal | null> = [];
    for (const s of steps) {
      if (typeof s === 'number') clock.advance(s);
      else out.push(tracker.feed(s));
    }
    return out;
  };
  return { clock, tracker, said, refusals, play };
}

describe('TurnTracker', () => {
  it('a three-ball game: each ball end takes the bonus that follows it, the last one ends with the game', () => {
    const { tracker, said, play, clock } = tracked();
    expect(tracker.status).toBe('waiting');
    play(scores(999), ballEnd(1)); // before the game's start: nothing
    expect(said).toEqual([]);

    play(start(), 1000, scores(0), 3210, scores(10_000), 5000, scores(25_000), 400, ballEnd(1));
    expect(said).toEqual(['began 1', 'score 10000', 'score 25000']); // the ball end waits for its bonus
    expect(clock.pending()).toBe(1);
    play(700, scores(31_000)); // the bonus
    expect(said.slice(3)).toEqual(['score 31000', 'ended 1 31000', 'began 2']);
    expect(clock.pending()).toBe(0);

    play(2000, scores(40_000), 100, ballEnd(2), 300, scores(45_000), 1500, scores(60_000), 50, ballEnd(3), gameEnd(72_000));
    expect(said.slice(6)).toEqual(['score 40000', 'score 45000', 'ended 2 45000', 'began 3', 'score 60000', 'score 72000', 'ended 3 72000', 'over 72000']);
    expect(tracker.status).toBe('ended');
    expect(tracker.currentScore).toBe(72_000);
    expect(clock.pending()).toBe(0);

    const turns = tracker.turns();
    expect(turns.map((t) => [t.ballNumber, t.shootAgain, t.finalScore])).toEqual([[1, false, 31_000], [2, false, 45_000], [3, false, 72_000]]);
    // The timeline: the score at the turn's start, then every change, in milliseconds since the turn began.
    expect(turns[0]!.scores).toEqual([[0, 0], [4210, 10_000], [9210, 25_000], [10_310, 31_000]]);
    expect(turns[1]!.scores).toEqual([[0, 31_000], [2000, 40_000], [2400, 45_000]]);
    expect(turns[2]!.scores).toEqual([[0, 45_000], [1500, 60_000], [1550, 72_000]]);
    expect(turns[0]!.endedAt - turns[0]!.beganAt).toBe(10_310);
    expect(turns[1]!.beganAt).toBe(turns[0]!.endedAt); // the next turn begins where the last ended, as a grant would
    expect(toGhostTurn(turns[1]!, 9_000_000, 12_000_000)).toEqual({ ballNumber: 2, shootAgain: false, finalScore: 45_000, startUs: 9_000_000, endUs: 12_000_000, scores: [[0, 31_000], [2000, 40_000], [2400, 45_000]] });

    // The game is whole: what the table says after it changes nothing.
    expect(play(scores(99_999), start(), ballEnd(1), 5000)).toEqual([null, null, null]);
    expect(tracker.turns()).toHaveLength(3);
    expect(said).toHaveLength(14);
  });

  it('a ball end with no score after it is taken after 2 s, with the score as it stands', () => {
    const { tracker, said, play, clock } = tracked();
    expect(BALL_END_SETTLE_MS).toBe(2000);
    play(start(), 500, scores(7000), 500, ballEnd(1), 1999);
    expect(said).toEqual(['began 1', 'score 7000']);
    play(1);
    expect(said.slice(2)).toEqual(['ended 1 7000', 'began 2']);
    expect(tracker.turns()[0]).toMatchObject({ finalScore: 7000, beganAt: 1_000_000, endedAt: 1_003_000, scores: [[0, 0], [500, 7000]] });
    expect(clock.pending()).toBe(0);
    // A bonus that comes later than that is the next turn's first score.
    play(1500, scores(9000));
    expect(said.slice(4)).toEqual(['score 9000']);
    play(ballEnd(2), 2000);
    expect(tracker.turns()[1]).toMatchObject({ ballNumber: 2, finalScore: 9000, scores: [[0, 7000], [1500, 9000]] });
  });

  it('the same ball end twice while the first waits changes nothing', () => {
    const { said, play, clock } = tracked();
    play(start(), scores(100), ballEnd(1, 0), 1000, ballEnd(1, 1), 999);
    expect(said).toEqual(['began 1', 'score 100']);
    expect(clock.pending()).toBe(1);
    play(1);
    expect(said.slice(2)).toEqual(['ended 1 100', 'began 2']); // not shoot-again: the first end decided
  });

  it('shoot again: an extra ball at the ball end gives another turn with the same ball number', () => {
    const { tracker, said, play } = tracked();
    play(start(), scores(5000), ballEnd(1, 1), scores(6000));
    expect(said).toEqual(['began 1', 'score 5000', 'score 6000', 'ended 1 6000 again', 'began 1']);
    play(scores(8000), ballEnd(1, 0), 2000, scores(9000), ballEnd(2, null), 2000);
    play(scores(9500), ballEnd(3, 2), 2000); // the last ball, shot again: the game goes on
    expect(tracker.status).toBe('playing');
    play(scores(9900), ballEnd(3), gameEnd(10_000));
    expect(tracker.turns().map((t) => [t.ballNumber, t.shootAgain, t.finalScore])).toEqual([
      [1, true, 6000],
      [1, false, 8000],
      [2, false, 9000],
      [3, true, 9500],
      [3, false, 10_000],
    ]);
    expect(said.slice(-2)).toEqual(['ended 3 10000', 'over 10000']);
  });

  it('with the balls per game known, the last ball ends the game as it ends a player\'s game in a match, whatever the table does after', () => {
    const { tracker, said, play } = tracked(2);
    play(start(), scores(100), ballEnd(1), 2000, scores(200), ballEnd(2), 2000);
    expect(said).toEqual(['began 1', 'score 100', 'ended 1 100', 'began 2', 'score 200', 'ended 2 200', 'over 200']);
    expect(tracker.status).toBe('ended');
    // The table plays on (its own game has three balls) and ends later with more points: not this game's.
    expect(play(scores(900), ballEnd(3), gameEnd(1200))).toEqual([null, null, null]);
    expect(said).toHaveLength(7);
    expect(tracker.currentScore).toBe(200);
  });

  it('with the balls per game not known, a turn the table never played is dropped at the game\'s end: no ball end, not in the turns', () => {
    const { tracker, said, play } = tracked(null);
    play(start(), scores(100), ballEnd(1), 2000, scores(200), ballEnd(2), 2000, scores(300), ballEnd(3), 2000);
    expect(said.slice(-2)).toEqual(['ended 3 300', 'began 4']);
    // The table counts its bonus for a while, then says the game is over.
    play(5000, scores(450), 5000, gameEnd(500));
    expect(said.slice(-3)).toEqual(['score 450', 'score 500', 'over 500']);
    expect(tracker.turns().map((t) => [t.ballNumber, t.finalScore])).toEqual([[1, 100], [2, 200], [3, 300]]);
    expect(tracker.status).toBe('ended');
  });

  it('a game with no ball end at all is one turn, ended by the game', () => {
    const { tracker, said, play } = tracked(null);
    play(start(), 1000, scores(4000), 1000, gameEnd(4500));
    expect(said).toEqual(['began 1', 'score 4000', 'score 4500', 'ended 1 4500', 'over 4500']);
    expect(tracker.turns()).toEqual([{ ballNumber: 1, shootAgain: false, finalScore: 4500, beganAt: 1_000_000, endedAt: 1_002_000, scores: [[0, 0], [1000, 4000], [2000, 4500]] }]);
  });

  it('a score the table cannot read is skipped, an unchanged one is no change, and both still settle a waiting ball end', () => {
    const { tracker, said, play } = tracked();
    play(start(), scores(500), scores(500), scores(null), scores(Number.NaN), scores(-5), scores(1234.4));
    expect(said).toEqual(['began 1', 'score 500', 'score 0', 'score 1234']); // negative is held at 0, a fraction rounded, as the match cleans a score
    play(ballEnd(1), scores(null));
    expect(said.slice(4)).toEqual(['ended 1 1234', 'began 2']);
    play(ballEnd(2), scores(1234));
    expect(said.slice(6)).toEqual(['ended 2 1234', 'began 3']);
    expect(tracker.turns()[1]!.scores).toEqual([[0, 1234]]);
  });

  it('a game of two players is refused at its start: a value in plain words, never a throw', () => {
    const { tracker, said, refusals, play, clock } = tracked();
    const [refusal] = play(start(2));
    expect(refusal).toEqual({ code: 'more_than_one_player', message: 'A ghost is recorded from a one-player game, and this game has 2 players.' });
    expect(tracker.status).toBe('refused');
    expect(tracker.refusal).toBe(refusal);
    expect(refusals).toEqual([refusal]);
    // Everything after it answers the same and says nothing more.
    expect(play(scores(100), ballEnd(1), 5000, gameEnd(100, 2), start(1))).toEqual([refusal, refusal, refusal, refusal]);
    expect(said).toEqual([]);
    expect(refusals).toHaveLength(1);
    expect(tracker.turns()).toEqual([]);
    expect(clock.pending()).toBe(0);
  });

  it('a second player who joins after the start is refused where it shows: their ball, their score, the end\'s player count', () => {
    const second: Array<[string, GameEvent]> = [
      ['player 2 is up', scores(5000, 1, 2)],
      ['player 2 has a score', { kind: 'current_scores', t: 0, scores: [5000, 100, 0, 0], player: 1, ball: 2 }],
      ["player 2's ball ended", ballEnd(1, 0, 2)],
      ['the game ended with two players', gameEnd(5000, 2)],
      ['the game ended with a second score', { kind: 'game_end', t: 0, scores: [5000, 20, 0, 0], players: null }],
    ];
    for (const [what, ev] of second) {
      const { tracker, said, refusals, play, clock } = tracked();
      play(start(1), scores(5000), ballEnd(1)); // a ball end is waiting when it happens
      const [refusal] = play(ev);
      expect(refusal?.code, what).toBe('more_than_one_player');
      expect(refusal?.message, what).toMatch(/one-player game/);
      expect(refusals, what).toHaveLength(1);
      expect(tracker.status, what).toBe('refused');
      expect(clock.pending(), what).toBe(0); // the waiting ball end went with it
      play(5000);
      expect(said, what).toEqual(['began 1', 'score 5000']);
    }
    // A start that does not say how many players is taken; so is a score list with only this player in it.
    const { tracker, play } = tracked();
    expect(play(start(null), { kind: 'current_scores', t: 0, scores: [10], player: null, ball: null }, { kind: 'ball_end', t: 0, player: null, ball: null, extraBalls: null })).toEqual([null, null, null]);
    expect(tracker.status).toBe('playing');
  });

  it('a game started again, or left before its end, is refused', () => {
    const again = tracked();
    expect(again.play(start(), scores(100), start())[2]).toMatchObject({ code: 'restarted' });
    for (const ev of [{ kind: 'game_abandoned', t: 0, scores: [100], player: 1, ball: 2 }, { kind: 'table_exit' }] as TurnTrackerFeed[]) {
      const left = tracked();
      const out = left.play(start(), scores(100), ballEnd(1), ev);
      expect(out[3]).toMatchObject({ code: 'abandoned', message: expect.stringMatching(/not played to its end/) });
      expect(left.clock.pending()).toBe(0);
      expect(left.tracker.turns()).toEqual([]);
    }
    // After the game is whole, the table closing is nothing.
    const done = tracked();
    expect(done.play(start(), ballEnd(1), gameEnd(50), { kind: 'table_exit' })).toEqual([null, null, null, null]);
    expect(done.tracker.status).toBe('ended');
  });

  it('listeners can leave, and close() stops a waiting ball end', () => {
    const clock = new ManualClock();
    const tracker = new TurnTracker({ clock, ballsPerGame: 3, settleMs: 50 });
    const said: string[] = [];
    const off = tracker.onTurnBegan((t) => said.push(`began ${t.ballNumber}`));
    tracker.feed(start());
    off();
    tracker.feed(ballEnd(1));
    clock.advance(50); // the test's shorter settle time
    expect(said).toEqual(['began 1']);
    expect(tracker.turns()).toHaveLength(1);
    tracker.feed(ballEnd(2));
    tracker.close();
    expect(clock.pending()).toBe(0);
    clock.advance(1000);
    expect(tracker.turns()).toHaveLength(1);
  });
});

describe('recorded journals through the real detector', () => {
  const corpus = createMapCorpus(repo('fixtures/maps'));

  /** Every game event of a journal fed at its own pace (journal times are seconds). */
  async function replay(journal: string, rom: string | null, ballsPerGame: number | null) {
    const map = rom ? await corpus.mapFor(rom) : null;
    const { events } = replayDetector(readJournalLines(repo(journal)), { mapFor: () => map });
    const clock = new ManualClock(0);
    const tracker = new TurnTracker({ clock, ballsPerGame });
    const said: string[] = [];
    tracker.onTurnBegan((t) => said.push(`began ${t.ballNumber}`));
    tracker.onBallEnded((b) => said.push(`ended ${b.ballNumber} ${b.finalScore}${b.shootAgain ? ' again' : ''}`));
    tracker.onGameEnded((g) => said.push(`over ${g.finalScore}`));
    let last = 0;
    for (const ev of events) {
      if (ev.kind !== 'game_start' && ev.kind !== 'current_scores' && ev.kind !== 'ball_end' && ev.kind !== 'game_end' && ev.kind !== 'game_abandoned' && ev.kind !== 'table_exit') continue;
      clock.advance(Math.max(0, Math.round((ev.t - last) * 1000)));
      last = ev.t;
      expect(tracker.feed(ev)).toBeNull();
    }
    return { tracker, said };
  }

  it('Cue Ball Wizard (ROM, Gottlieb System 3): balls 1, 2, 3 and the game, with the final score of the recording', async () => {
    const { tracker, said } = await replay('fixtures/nvram/cueball/2026-11-01-1.jsonl.gz', 'cueball', 3);
    expect(said).toEqual(['began 1', 'ended 1 1071180', 'began 2', 'ended 2 88774810', 'began 3', 'ended 3 100273890', 'over 100273890']);
    expect(tracker.status).toBe('ended');
    const turns = tracker.turns();
    // Balls 1 and 2 ended with no score after them: taken 2 s after the table's ball end (t = 37.266 and 115.25).
    expect(turns.map((t) => t.endedAt)).toEqual([39_266, 117_250, 210_062]);
    for (const t of turns) {
      expect(t.scores[0]![0]).toBe(0);
      expect(t.scores[t.scores.length - 1]![1]).toBe(t.finalScore);
      expect(t.scores.every((s, i) => i === 0 || (s[0] >= t.scores[i - 1]![0] && s[1] > t.scores[i - 1]![1]))).toBe(true);
    }
    // Without the balls per game the same game comes out: this machine says game over with its last ball end.
    expect((await replay('fixtures/nvram/cueball/2026-11-01-1.jsonl.gz', 'cueball', null)).said).toEqual(said);
  });

  it('Iron Maiden (an original, events from its script): the last ball\'s bonus counts up for 15 s, past the 2 s the match gives it', async () => {
    const journal = 'fixtures/script/iron-maiden-lotb/2026-10-17-1.jsonl';
    // As a match would score it: the game is over 2 s after ball 3 ended, at 259,760 of the table's 384,260.
    const three = await replay(journal, null, 3);
    expect(three.said).toEqual(['began 1', 'ended 1 1980', 'began 2', 'ended 2 129120', 'began 3', 'ended 3 259760', 'over 259760']);
    // Not told the balls per game, it follows the table to its game over: three turns, the whole score, and a
    // fourth turn that began and never ended, which is not part of the game.
    const open = await replay(journal, null, null);
    expect(open.said).toEqual(['began 1', 'ended 1 1980', 'began 2', 'ended 2 129120', 'began 3', 'ended 3 259760', 'began 4', 'over 384260']);
    expect(open.tracker.turns().map((t) => [t.ballNumber, t.finalScore])).toEqual([[1, 1980], [2, 129_120], [3, 259_760]]);
  });
});
