/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §5.2, §5.3): whole matches against a recorded player. The
 * challenger (`b`) is the lobby's PC, a real `HostMatch` with the lobby option on, and plays through the calls its
 * shell makes for its own table (`localState`, `localBallEnd`, `localGameOver`); the ghost is a `GhostPlayer` on the
 * in-memory bus, fed by `FakeReplay` on the same manual clock. Every frame either of them sends is kept, and each is
 * checked as it is sent: none may carry a score of the ghost's that the replay has not reached yet.
 */
import { describe, expect, it } from 'vitest';
import type { AnyMessage, PayloadOf, PlayerId } from '@castcade/protocol';
import { ClientMatch } from '../match/client.js';
import { ManualClock } from '../match/clock.js';
import { HostMatch, type LobbyOptions } from '../match/host.js';
import { generateKeys, verifyCanonical } from '../match/keys.js';
import { flush, TABLE } from '../match/lobby.test-support.js';
import { logSignBody } from '../match/result.js';
import { MemoryBus, type Transport } from '../match/transport.js';
import { FakeReplay } from './fake-replay.test-support.js';
import {
  GHOST_ID_PREFIX,
  GHOST_TURN_MARGIN_MS,
  GhostPlayer,
  HOST_BALL_END_TIMEOUT_MS,
  ghostDisplayName,
  ghostLobbyOptions,
  ghostPlayerId,
  isGhostPlayerId,
  type GhostProblem,
} from './ghost-player.js';
import type { GhostTurn } from './types.js';

const B = '7d0c1c0e-2a55-4d0b-9a55-0f6f3f1f2b11';
const G = ghostPlayerId('3fa9c2d17e');
const CODE = 'JHDFEF';

/** A recorded turn: `[ms into the turn, score]` along it, the score it ended at, and how long it took. */
function turn(ballNumber: number, startMs: number, lengthMs: number, scores: [number, number][], finalScore: number, shootAgain = false): GhostTurn {
  return { ballNumber, shootAgain, finalScore, startUs: startMs * 1000, endUs: (startMs + lengthMs) * 1000, scores };
}

/** Three balls, half a minute to a minute each; the end-of-ball bonus is the step from the last entry to the final score. */
const THREE: GhostTurn[] = [
  turn(1, 2_000, 30_000, [[4_000, 1_100_010], [12_000, 2_300_020], [25_000, 4_100_030]], 4_700_040),
  turn(2, 32_000, 45_000, [[1_000, 5_000_050], [30_000, 9_900_060]], 11_200_070),
  turn(3, 77_000, 60_000, [[10_000, 12_000_080], [50_000, 20_000_090]], 23_456_780),
];

interface Sent {
  at: number;
  from: PlayerId;
  to: PlayerId | 'all';
  msg: AnyMessage;
}

interface Rig {
  bus: MemoryBus;
  clock: ManualClock;
  host: HostMatch;
  ghost: GhostPlayer;
  replay: FakeReplay;
  turns: GhostTurn[];
  frames: Sent[];
  problems: GhostProblem[];
  /** A frame that carried a score of the ghost's before the replay had reached it. */
  early: string[];
  results: PayloadOf<'RESULT'>[];
  pauses: PayloadOf<'PAUSE'>[];
  /** Every grant: who, which ball. */
  grants: Array<[PlayerId, number]>;
  hostKey: string;
  /** Let frames land, move the clock in steps, let what that caused land. */
  tick(ms: number, step?: number): Promise<void>;
  /** B asks for the start and the countdown runs out. */
  start(): Promise<void>;
  /** B's ball: B must hold the grant. */
  bBall(score: number, shootAgain?: boolean): Promise<void>;
  /** The ghost's turn: it must hold the grant; the clock runs until the replay has ended the turn. */
  ghostTurn(step?: number): Promise<void>;
  up(): PlayerId | null;
  sentBy(id: PlayerId, type: AnyMessage['type']): AnyMessage[];
}

/** Every number anywhere inside a frame. */
function numbersIn(v: unknown, out: number[] = []): number[] {
  if (typeof v === 'number') out.push(v);
  else if (Array.isArray(v)) for (const x of v) numbersIn(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) numbersIn(x, out);
  return out;
}

async function rig(turns: GhostTurn[], o: { balls?: number; lobby?: LobbyOptions; ghostOptions?: boolean; lobbyCode?: string; join?: boolean } = {}): Promise<Rig> {
  const bus = new MemoryBus();
  const clock = new ManualClock();
  const frames: Sent[] = [];
  const early: string[] = [];
  const replay = new FakeReplay(clock, turns);
  // What the replay has reached: every score of a turn that ended (a skip jumps to the end), and of the running
  // turn the entries up to its position. 0 is where everyone begins.
  const all = new Set(turns.flatMap((t) => [t.finalScore, ...t.scores.map((s) => s[1])]));
  const reached = (): Set<number> => {
    const seen = new Set<number>([0]);
    for (const e of replay.ended) {
      const t = turns[e.index] as GhostTurn;
      seen.add(t.finalScore);
      for (const s of t.scores) seen.add(s[1]);
    }
    const now = replay.running;
    if (now !== null) for (const [at, s] of (turns[now] as GhostTurn).scores) if (at <= replay.positionMs()) seen.add(s);
    return seen;
  };
  const tap = (id: PlayerId): Transport => {
    const t = bus.transport(id);
    const send = t.send.bind(t);
    t.send = (to, msg) => {
      frames.push({ at: clock.now(), from: id, to, msg });
      const seen = reached();
      for (const n of numbersIn(msg)) if (all.has(n) && !seen.has(n)) early.push(`${msg.type} from ${id} carries ${n}`);
      send(to, msg);
    };
    return t;
  };
  const hostKeys = generateKeys();
  const host = new HostMatch({
    transport: tap(B),
    keys: hostKeys,
    matchId: CODE,
    ballsPerGame: o.balls ?? 3,
    hostParticipant: { playerId: B, displayName: 'Bea', publicKey: hostKeys.publicKeyB64, rig: 'pc' },
    hostGame: TABLE,
    clock,
    ballEndReady: true,
    ...(o.ghostOptions === false ? {} : ghostLobbyOptions(turns)),
    lobby: { stance: 'play', ...(o.lobby ?? {}) },
  });
  const problems: GhostProblem[] = [];
  const ghost = new GhostPlayer({
    transport: tap(G),
    lobbyCode: o.lobbyCode ?? host.lobbyCode,
    hostId: B,
    displayName: ghostDisplayName('Krobs'),
    game: host.table().game,
    turns,
    ballsPerGame: o.balls ?? 3,
    replay,
    clock,
    onProblem: (p) => problems.push(p),
  });
  const r: Rig = {
    bus,
    clock,
    host,
    ghost,
    replay,
    turns,
    frames,
    problems,
    early,
    results: [],
    pauses: [],
    grants: [],
    hostKey: hostKeys.publicKeyB64,
    async tick(ms, step = 250) {
      await flush();
      for (let left = ms; left > 0; left -= step) {
        clock.advance(Math.min(step, left));
        await flush(4);
      }
      await flush();
    },
    async start() {
      expect(host.requestStart()).toBeNull();
      await r.tick(5_000, 1_000);
      expect(host.state.phase).toBe('running');
    },
    async bBall(score, shootAgain = false) {
      expect(r.up()).toBe(B);
      host.localState({ ballNumber: host.state.currentGrant?.grant.ballNumber ?? 1, score, ballInPlay: true, tilt: false });
      host.localBallEnd(score, 'nvram', shootAgain);
      await flush();
    },
    async ghostTurn(step = 250) {
      expect(r.up()).toBe(G);
      const before = replay.ended.length;
      for (let i = 0; i < 100_000 && replay.ended.length === before; i++) {
        clock.advance(step);
        await flush(4);
      }
      await flush();
    },
    up: () => host.state.currentGrant?.grant.player ?? null,
    sentBy: (id, type) => frames.filter((f) => f.from === id && f.msg.type === type).map((f) => f.msg),
  };
  host.on('result', (x) => r.results.push(x.result));
  host.on('pause', (p) => r.pauses.push(p));
  host.on('grant', (g) => r.grants.push([g.player, g.ballNumber]));
  if (o.join !== false) {
    ghost.join();
    await flush();
  }
  return r;
}

/** The ghost's BALL_ENDs as the lobby's PC received them: ball, score, shoot-again. */
const ghostEnds = (r: Rig): Array<[number, number, boolean]> =>
  r.sentBy(G, 'BALL_END').map((m) => {
    const p = (m as { payload: PayloadOf<'BALL_END'> }).payload;
    return [p.ballNumber, p.finalScore, p.shootAgain ?? false];
  });

const ghostStates = (r: Rig): number[] => r.sentBy(G, 'STATE').map((m) => (m as { payload: PayloadOf<'STATE'> }).payload.score);

/** What every whole match must show at its end. */
function checkResult(r: Rig, scores: { b: number; ghost: number }, winner: PlayerId | null): PayloadOf<'RESULT'> {
  expect(r.results.length).toBe(1);
  const res = r.results[0] as PayloadOf<'RESULT'>;
  expect(res.entries.map((e) => [e.playerId, e.score, e.status])).toEqual([
    [B, scores.b, 'finished'],
    [G, scores.ghost, 'finished'],
  ]);
  expect(res.winner).toBe(winner);
  // Signed by both: the lobby's PC over the log's head, and the ghost with the key it joined with.
  expect(verifyCanonical(logSignBody(res.matchId, res.logHash, res.logLength), res.hostSignature, r.hostKey)).toBe(true);
  const mine = res.signatures.find((s) => s.playerId === G);
  expect(mine, "the ghost's signature").toBeTruthy();
  expect([mine?.logHash, mine?.logLength]).toEqual([res.logHash, res.logLength]);
  expect(verifyCanonical(logSignBody(res.matchId, res.logHash, res.logLength), mine?.signature ?? '', r.ghost.keys.publicKeyB64)).toBe(true);
  // One log, the same on both ends, and it chains.
  expect(r.host.log.verifyChain()).toEqual({ ok: true });
  expect(r.ghost.client.log.at(res.logLength - 1)?.hash).toBe(res.logHash);
  expect(r.early, 'a score of the ghost sent before the replay reached it').toEqual([]);
  expect(r.sentBy(B, 'REJECT')).toEqual([]);
  expect(r.sentBy(G, 'HOST_TRANSFER')).toEqual([]);
  return res;
}

describe('the ghost is a member of the lobby', () => {
  it('joins with Play, a marked name and id, its own key, the lobby table, and a table that reports ball ends', async () => {
    const r = await rig(THREE);
    expect(r.problems).toEqual([]);
    expect(r.ghost.isJoined).toBe(true);
    expect(r.ghost.playerId).toBe(G);
    expect(isGhostPlayerId(G)).toBe(true);
    expect(isGhostPlayerId(B)).toBe(false);
    expect(r.host.members().map((m) => [m.playerId, m.displayName])).toEqual([[B, 'Bea'], [G, 'Krobs (ghost)']]);
    expect(r.host.members()[1]?.publicKey).toBe(r.ghost.keys.publicKeyB64);
    expect(r.ghost.keys.publicKeyB64).not.toBe(r.hostKey);
    expect(r.host.stanceOf(G)).toBe('play');
    expect(r.host.playSet()).toEqual([B, G]);
    expect(r.host.tableMismatches()[G] ?? []).toEqual([]);
    expect(r.host.ballEndReadiness()[G]).toBe(true);
    // The challenger first: the lobby's order has the newcomer last, and nobody had to set it.
    expect(r.host.order()).toEqual([B, G]);
    expect(r.host.orderIsFixed).toBe(false);
    expect(r.host.startMatchBlocker()).toBeNull();
  });

  it('the id and the name are marked within what the protocol takes', () => {
    expect(ghostPlayerId('3fa9c2d17e')).toBe(`${GHOST_ID_PREFIX}3fa9c2d17e`);
    expect(ghostPlayerId('a b/c#d')).toBe('ghost.abcd');
    expect(ghostPlayerId('')).toBe('ghost.unnamed');
    expect(ghostPlayerId('x'.repeat(100)).length).toBe(64);
    expect(ghostDisplayName('  Krobs ')).toBe('Krobs (ghost)');
    expect(ghostDisplayName('')).toBe('A recorded player (ghost)');
    const long = ghostDisplayName('N'.repeat(80));
    expect(long.length).toBe(64);
    expect(long.endsWith(' (ghost)')).toBe(true);
  });

  it('a lobby that does not take it is a problem said to the caller, never a throw', async () => {
    const r = await rig(THREE, { lobbyCode: 'NOSUCH' });
    expect(r.ghost.isJoined).toBe(false);
    expect(r.problems.map((p) => p.kind)).toEqual(['refused']);
    expect(r.problems[0]?.message).toContain('unknown_throwdown');
    expect(r.host.members().length).toBe(1);
  });

  it('stays last in the order of play when a third person joins after it', async () => {
    const r = await rig(THREE);
    const keys = generateKeys();
    const c = new ClientMatch({
      transport: r.bus.transport('c'),
      keys,
      participant: { playerId: 'c', displayName: 'Cy', publicKey: keys.publicKeyB64, rig: 'pc' },
      game: TABLE,
      throwdownCode: CODE,
      hostId: B,
      clock: r.clock,
      lobby: { stance: 'play' },
    });
    c.join();
    await flush();
    expect(r.host.order()).toEqual([B, 'c', G]);
    expect(r.host.orderIsFixed).toBe(true);
    expect(r.problems).toEqual([]);
    expect(r.sentBy(B, 'REJECT')).toEqual([]);
    c.close();
  });

  it('is never a hand-over target: a lobby does not change hands, and the ghost proposes nothing', async () => {
    const r = await rig(THREE);
    await r.start();
    expect(() => r.host.transferHost(G)).toThrow(/a lobby does not change hands/);
    await r.bBall(1_000_000);
    await r.ghostTurn();
    expect(r.frames.filter((f) => f.msg.type === 'HOST_TRANSFER' || f.msg.type === 'HOST_TRANSFER_ACK')).toEqual([]);
    expect(r.host.localId).toBe(B);
    expect(r.problems).toEqual([]);
  });

  it('close() leaves the lobby: the row is gone at once and nothing is reported', async () => {
    const r = await rig(THREE);
    r.ghost.close();
    await flush();
    expect(r.sentBy(G, 'LEAVE_LOBBY').length).toBe(1);
    expect(r.host.members().map((m) => m.playerId)).toEqual([B]);
    expect(r.problems).toEqual([]);
    r.ghost.close();
  });
});

describe('a whole match against the ghost', () => {
  it('B first each round, B, ghost, B, ghost to a RESULT with both entries, signed by both; B loses', async () => {
    const r = await rig(THREE);
    await r.start();
    expect(r.host.state.playerOrder).toEqual([B, G]);
    await r.bBall(3_000_001);
    await r.ghostTurn();
    await r.bBall(8_000_002);
    await r.ghostTurn();
    await r.bBall(19_000_003);
    expect(r.results).toEqual([]);
    await r.ghostTurn();
    await r.tick(1_000);
    expect(r.grants).toEqual([[B, 1], [G, 1], [B, 2], [G, 2], [B, 3], [G, 3]]);
    expect(r.replay.started).toEqual([0, 1, 2]);
    expect(r.replay.ended.map((e) => [e.index, e.atMs, e.skipped])).toEqual([[0, 30_000, false], [1, 45_000, false], [2, 60_000, false]]);
    expect(ghostEnds(r)).toEqual([[1, 4_700_040, false], [2, 11_200_070, false], [3, 23_456_780, false]]);
    // The engine's own count said the game was over: no GAME_OVER is owed.
    expect(r.sentBy(G, 'GAME_OVER')).toEqual([]);
    expect(r.problems).toEqual([]);
    expect(r.pauses).toEqual([]);
    checkResult(r, { b: 19_000_003, ghost: 23_456_780 }, G);
    expect(r.ghost.turnsPlayed).toBe(3);
  });

  it('B wins', async () => {
    const r = await rig(THREE);
    await r.start();
    for (const score of [9_000_001, 18_000_002, 30_000_003]) {
      await r.bBall(score);
      await r.ghostTurn();
    }
    await r.tick(1_000);
    expect(r.problems).toEqual([]);
    checkResult(r, { b: 30_000_003, ghost: 23_456_780 }, B);
  });

  it('every ball end is said as the recorded player\'s companion said it: read from the game', async () => {
    const r = await rig(THREE);
    await r.start();
    await r.bBall(1);
    await r.ghostTurn();
    expect((r.sentBy(G, 'BALL_END')[0] as { payload: PayloadOf<'BALL_END'> }).payload).toMatchObject({ ballNumber: 1, finalScore: 4_700_040, detectorReason: 'nvram', shootAgain: false });
  });

  it('a recorded shoot-again: two turns of the ghost in a row with the same ball number', async () => {
    const turns = [
      turn(1, 0, 20_000, [[5_000, 2_000_010]], 2_500_020, true),
      turn(1, 20_000, 15_000, [[3_000, 3_000_030]], 3_600_040),
      turn(2, 35_000, 10_000, [[2_000, 4_000_050]], 4_400_060),
      turn(3, 45_000, 10_000, [[2_000, 5_000_070]], 5_500_080),
    ];
    const r = await rig(turns);
    await r.start();
    await r.bBall(1_000_001);
    await r.ghostTurn();
    // The ball was not used up: the ghost again, ball 1 again, and its own count of turns says which recording.
    expect(r.up()).toBe(G);
    expect(r.host.state.currentGrant?.grant.ballNumber).toBe(1);
    await r.ghostTurn();
    await r.bBall(2_000_002);
    await r.ghostTurn();
    await r.bBall(3_000_003);
    await r.ghostTurn();
    await r.tick(1_000);
    expect(r.grants).toEqual([[B, 1], [G, 1], [G, 1], [B, 2], [G, 2], [B, 3], [G, 3]]);
    expect(r.replay.started).toEqual([0, 1, 2, 3]);
    expect(ghostEnds(r)).toEqual([[1, 2_500_020, true], [1, 3_600_040, false], [2, 4_400_060, false], [3, 5_500_080, false]]);
    expect(r.problems).toEqual([]);
    checkResult(r, { b: 3_000_003, ghost: 5_500_080 }, G);
  });

  it('B has more turns than the ghost: B\'s extra ball does not move the recording on', async () => {
    const r = await rig(THREE);
    await r.start();
    await r.bBall(1_000_001);
    await r.ghostTurn();
    await r.bBall(2_000_002, true);
    await r.bBall(2_500_003);
    await r.ghostTurn();
    await r.bBall(3_000_004);
    await r.ghostTurn();
    await r.tick(1_000);
    expect(r.grants).toEqual([[B, 1], [G, 1], [B, 2], [B, 2], [G, 2], [B, 3], [G, 3]]);
    expect(r.replay.started).toEqual([0, 1, 2]);
    expect(r.problems).toEqual([]);
    checkResult(r, { b: 3_000_004, ghost: 23_456_780 }, G);
  });

  it('a recording that ends before the match does: the ghost says its game is over, and B plays on alone', async () => {
    const r = await rig(THREE.slice(0, 2));
    await r.start();
    await r.bBall(1_000_001);
    await r.ghostTurn();
    await r.bBall(2_000_002);
    await r.ghostTurn();
    await flush();
    expect(r.sentBy(G, 'GAME_OVER').map((m) => (m as { payload: PayloadOf<'GAME_OVER'> }).payload)).toEqual([{ finalScore: 11_200_070, ballsPlayed: 2 }]);
    expect(r.problems.map((p) => p.kind)).toEqual(['recording']);
    // The ghost is not granted ball 3.
    await r.bBall(3_000_003);
    await r.tick(1_000);
    expect(r.grants).toEqual([[B, 1], [G, 1], [B, 2], [G, 2], [B, 3]]);
    expect(r.replay.started).toEqual([0, 1]);
    checkResult(r, { b: 3_000_003, ghost: 11_200_070 }, G);
  });

  it('a recording whose last ball says shoot-again: the grant that follows is taken back by the GAME_OVER, nothing sticks', async () => {
    const turns = [turn(1, 0, 10_000, [[1_000, 1_000_010]], 1_100_020), turn(2, 10_000, 10_000, [[1_000, 2_000_030]], 2_200_040), turn(3, 20_000, 10_000, [[1_000, 3_000_050]], 3_300_060, true)];
    const r = await rig(turns);
    await r.start();
    for (const score of [500_001, 600_002, 700_003]) {
      await r.bBall(score);
      await r.ghostTurn();
    }
    await r.tick(1_000);
    expect(r.grants).toEqual([[B, 1], [G, 1], [B, 2], [G, 2], [B, 3], [G, 3], [G, 3]]);
    expect(r.replay.started).toEqual([0, 1, 2]);
    expect(r.problems.map((p) => p.kind)).toEqual(['recording']);
    checkResult(r, { b: 700_003, ghost: 3_300_060 }, G);
  });

  it('a grant the recording holds no turn for is ended at once at the last score, and reported', async () => {
    const r = await rig([], { balls: 1 });
    await r.start();
    await r.bBall(1_000_001);
    await r.tick(1_000);
    expect(r.grants).toEqual([[B, 1], [G, 1]]);
    expect(r.replay.started).toEqual([]);
    expect(ghostEnds(r)).toEqual([[1, 0, false]]);
    expect(r.problems.map((p) => p.kind)).toEqual(['extra_turn']);
    checkResult(r, { b: 1_000_001, ghost: 0 }, B);
  });

  it('a match of another number of balls than the recording is reported at its start', async () => {
    const r = await rig(THREE, { balls: 5 });
    r.ghost.close();
    const replay = new FakeReplay(r.clock, THREE);
    const said: GhostProblem[] = [];
    const again = new GhostPlayer({ transport: r.bus.transport('ghost.other'), lobbyCode: CODE, hostId: B, displayName: 'Other (ghost)', game: TABLE, turns: THREE, ballsPerGame: 3, replay, clock: r.clock, onProblem: (p) => said.push(p) });
    again.join();
    await flush();
    await r.start();
    expect(said.map((p) => [p.kind, p.message])).toEqual([['recording', 'the match plays 5 balls a game and the recording 3']]);
    again.close();
  });
});

describe('the turn follows the replay', () => {
  it('STATE follows the timeline: the score the replay has reached, when it changed, four a second at most', async () => {
    const turns = [
      turn(1, 0, 6_000, [[1_000, 100_010], [1_100, 150_020], [1_200, 300_030], [5_000, 1_000_040]], 1_200_050),
      turn(2, 6_000, 4_000, [[500, 1_200_050], [2_000, 1_900_060]], 1_900_060),
      turn(3, 10_000, 2_000, [], 2_100_070),
    ];
    const r = await rig(turns);
    await r.start();
    await r.bBall(1);
    const t0 = r.clock.now();
    const said = (): Array<[number, number]> => r.frames.filter((f) => f.from === G && f.msg.type === 'STATE').map((f) => [f.at - t0, (f.msg as { payload: PayloadOf<'STATE'> }).payload.score]);
    // Nothing before the first entry: the score the turn began with is no news.
    await r.tick(999, 111);
    expect(said()).toEqual([]);
    await r.ghostTurn(50);
    // 150,020 lasted 100 ms: it was never said. The bonus is in the BALL_END alone.
    expect(said()).toEqual([[1_000, 100_010], [1_250, 300_030], [5_000, 1_000_040]]);
    expect(r.frames.filter((f) => f.from === G && f.msg.type === 'BALL_END').map((f) => f.at - t0)).toEqual([6_000]);
    expect((r.sentBy(G, 'STATE')[0] as { payload: PayloadOf<'STATE'> }).payload).toEqual({ ballNumber: 1, score: 100_010, ballInPlay: true, tilt: false, extraBalls: 0 });
    // The lobby's PC holds what was said: the engine's state for the ghost follows.
    expect(r.host.state.players[G]?.score).toBe(1_200_050);

    await r.bBall(2);
    const t1 = r.clock.now();
    await r.ghostTurn(50);
    // The second turn: its first entry repeats the score it began with (not said), then one change, which is also its final score.
    expect(said().slice(3).map(([at, s]) => [at + t0 - t1, s])).toEqual([[2_000, 1_900_060]]);
    await r.bBall(3);
    await r.ghostTurn(50);
    await r.tick(1_000);
    // A turn with no timeline says nothing until it ends.
    expect(ghostStates(r)).toEqual([100_010, 300_030, 1_000_040, 1_900_060]);
    checkResult(r, { b: 3, ghost: 2_100_070 }, G);
  });

  it('no message carries a score of the ghost before its turn has replayed it', async () => {
    const r = await rig(THREE);
    await r.start();
    // Everything said before the ghost's first turn: the join, the lobby, the start, B's whole ball.
    await r.bBall(1_000_001);
    const scores = new Set(THREE.flatMap((t) => [t.finalScore, ...t.scores.map((s) => s[1])]));
    expect(r.frames.length).toBeGreaterThan(5);
    expect(r.frames.flatMap((f) => numbersIn(f.msg)).filter((n) => scores.has(n))).toEqual([]);
    // In the middle of the ghost's first ball: what has been said is what the replay has passed, and no more.
    await r.tick(13_000);
    const midway = new Set(r.frames.flatMap((f) => numbersIn(f.msg)).filter((n) => scores.has(n)));
    expect([...midway].sort((a, b) => a - b)).toEqual([1_100_010, 2_300_020]);
    await r.ghostTurn();
    await r.bBall(2_000_002);
    await r.ghostTurn();
    await r.bBall(3_000_003);
    // Before the ghost's last ball the lobby has heard nothing of where it ends.
    expect(r.frames.flatMap((f) => numbersIn(f.msg)).filter((n) => n === 23_456_780 || n === 20_000_090)).toEqual([]);
    await r.ghostTurn();
    await r.tick(1_000);
    checkResult(r, { b: 3_000_003, ghost: 23_456_780 }, G);
  });

  it('skip() ends a turn early with the whole recorded score', async () => {
    const r = await rig(THREE);
    await r.start();
    await r.bBall(1_000_001);
    await r.tick(5_000);
    expect(ghostStates(r)).toEqual([1_100_010]);
    r.replay.skip();
    await flush();
    expect(r.replay.ended).toEqual([{ index: 0, atMs: 5_000, skipped: true }]);
    expect(ghostEnds(r)).toEqual([[1, 4_700_040, false]]);
    expect(r.up()).toBe(B);
    // Nothing of the skipped turn is said later (its STATE timer is gone).
    await r.tick(40_000, 1_000);
    expect(ghostStates(r)).toEqual([1_100_010]);
    await r.bBall(2_000_002);
    await r.ghostTurn();
    await r.bBall(3_000_003);
    await r.tick(2_000);
    r.replay.skip();
    await r.tick(1_000);
    expect(r.replay.ended.map((e) => e.skipped)).toEqual([true, false, true]);
    expect(r.problems).toEqual([]);
    checkResult(r, { b: 3_000_003, ghost: 23_456_780 }, G);
  });

  it('a recorded ball of 25 minutes does not pause the match when the lobby was opened with ghostLobbyOptions', async () => {
    const long = [turn(1, 0, 25 * 60_000, [[60_000, 1_000_010], [24 * 60_000, 9_000_020]], 9_500_030)];
    expect(ghostLobbyOptions(long)).toEqual({ ballEndTimeoutMs: 25 * 60_000 + GHOST_TURN_MARGIN_MS });
    const r = await rig(long, { balls: 1 });
    await r.start();
    await r.bBall(1_000_001);
    await r.ghostTurn(5_000);
    await r.tick(1_000);
    expect(r.pauses).toEqual([]);
    expect(r.replay.ended).toEqual([{ index: 0, atMs: 25 * 60_000, skipped: false }]);
    expect(r.problems).toEqual([]);
    checkResult(r, { b: 1_000_001, ghost: 9_500_030 }, G);
  });

  it('the same ball in a lobby opened without them runs into the 20 minutes of a silent player', async () => {
    const long = [turn(1, 0, 25 * 60_000, [[60_000, 1_000_010]], 9_500_030)];
    const r = await rig(long, { balls: 1, ghostOptions: false });
    await r.start();
    await r.bBall(1_000_001);
    await r.tick(21 * 60_000, 5_000);
    expect(r.pauses).toEqual([{ reason: 'ball_end_timeout', player: G }]);
  });

  it('ghostLobbyOptions never goes below the 20 minutes the challenger\'s own balls have', () => {
    expect(ghostLobbyOptions([])).toEqual({ ballEndTimeoutMs: HOST_BALL_END_TIMEOUT_MS });
    expect(ghostLobbyOptions(THREE)).toEqual({ ballEndTimeoutMs: HOST_BALL_END_TIMEOUT_MS });
    expect(ghostLobbyOptions([turn(1, 0, 16 * 60_000, [], 1)])).toEqual({ ballEndTimeoutMs: 21 * 60_000 });
  });

  it('a pause and a Resume while a turn replays: the turn is not started again, and its end answers the new grant', async () => {
    const r = await rig(THREE);
    await r.start();
    await r.bBall(1_000_001);
    await r.tick(10_000);
    const first = r.host.state.currentGrant?.grant.grantSeq;
    r.host.pause('requested', B);
    await flush();
    expect(r.host.resume()).toBe(true);
    await flush();
    expect(r.host.state.currentGrant?.grant.player).toBe(G);
    expect(r.host.state.currentGrant?.grant.grantSeq).not.toBe(first);
    expect(r.replay.started).toEqual([0]);
    await r.ghostTurn();
    expect(r.replay.ended).toEqual([{ index: 0, atMs: 30_000, skipped: false }]);
    expect(ghostEnds(r)).toEqual([[1, 4_700_040, false]]);
    expect(r.up()).toBe(B);
    expect(r.problems).toEqual([]);
    expect(r.sentBy(B, 'REJECT')).toEqual([]);
  });

  it('a turn that ends while the game is paused is said once, and the game goes on at the Resume', async () => {
    const r = await rig(THREE);
    await r.start();
    await r.bBall(1_000_001);
    await r.tick(29_000);
    r.host.pause('requested', B);
    await r.tick(2_000);
    expect(ghostEnds(r)).toEqual([[1, 4_700_040, false]]);
    expect(r.host.resume()).toBe(true);
    await flush();
    expect(r.up()).toBe(B);
    await r.bBall(2_000_002);
    await r.ghostTurn();
    expect(r.replay.started).toEqual([0, 1]);
    expect(ghostEnds(r)).toEqual([[1, 4_700_040, false], [2, 11_200_070, false]]);
    expect(r.problems).toEqual([]);
    expect(r.sentBy(B, 'REJECT')).toEqual([]);
  });

  it('the lobby\'s PC ends the ghost\'s ball by hand: the replay stops, and the recording goes on at the next ball', async () => {
    const turns = [
      turn(1, 0, 20_000, [[5_000, 2_000_010]], 2_500_020, true),
      turn(1, 20_000, 15_000, [[3_000, 3_000_030]], 3_600_040),
      turn(2, 35_000, 10_000, [[2_000, 4_000_050]], 4_400_060),
      turn(3, 45_000, 10_000, [[2_000, 5_000_070]], 5_500_080),
    ];
    const r = await rig(turns);
    await r.start();
    await r.bBall(1_000_001);
    await r.tick(6_000);
    expect(r.host.passTurn()).toBe(true);
    await flush();
    expect(r.replay.ended).toEqual([{ index: 0, atMs: 6_000, skipped: true }]);
    expect(ghostEnds(r)).toEqual([]);
    expect(r.up()).toBe(B);
    await r.bBall(2_000_002);
    await r.ghostTurn();
    // Ball 1's recorded extra ball is not played: the engine counted ball 1 as played.
    expect(r.replay.started).toEqual([0, 2]);
    expect(ghostEnds(r)).toEqual([[2, 4_400_060, false]]);
    await r.bBall(3_000_003);
    await r.ghostTurn();
    await r.tick(1_000);
    expect(r.problems).toEqual([]);
    checkResult(r, { b: 3_000_003, ghost: 5_500_080 }, G);
  });

  it('a turn the replay cannot start is ended at once with its recorded score, and reported', async () => {
    const r = await rig(THREE);
    r.replay.failStart(1);
    await r.start();
    await r.bBall(1_000_001);
    await r.ghostTurn();
    await r.bBall(2_000_002);
    await flush();
    expect(ghostEnds(r)).toEqual([[1, 4_700_040, false], [2, 11_200_070, false]]);
    expect(r.problems.map((p) => p.kind)).toEqual(['replay']);
    expect(r.up()).toBe(B);
  });

  it('the next game of the series replays the recording from its first turn', async () => {
    const r = await rig(THREE);
    await r.start();
    for (const score of [1, 2, 3]) {
      await r.bBall(score);
      await r.ghostTurn();
    }
    await r.tick(1_000);
    expect(r.results.length).toBe(1);
    expect(r.host.nextGame()).toBe(true);
    await flush();
    // B first again.
    expect(r.host.state.playerOrder).toEqual([B, G]);
    for (const score of [4, 5, 6]) {
      await r.bBall(score);
      await r.ghostTurn();
    }
    await r.tick(1_000);
    expect(r.replay.started).toEqual([0, 1, 2, 0, 1, 2]);
    expect(r.results.length).toBe(2);
    expect(r.results[1]?.entries.map((e) => [e.playerId, e.score])).toEqual([[B, 6], [G, 23_456_780]]);
    expect(r.problems).toEqual([]);
    expect(r.sentBy(B, 'REJECT')).toEqual([]);
  });

  it('the match is ended in the middle of a ghost turn: the replay is stopped and nothing more is said', async () => {
    const r = await rig(THREE);
    await r.start();
    await r.bBall(1_000_001);
    await r.tick(5_000);
    expect(r.host.endMatch('enough')).toBe(true);
    await flush();
    expect(r.replay.running).toBeNull();
    expect(r.replay.ended).toEqual([{ index: 0, atMs: 5_000, skipped: true }]);
    const said = ghostStates(r);
    expect(said).toEqual([1_100_010]);
    await r.tick(60_000, 1_000);
    expect(ghostStates(r)).toEqual(said);
    expect(ghostEnds(r)).toEqual([]);
    expect(r.problems).toEqual([]);
  });
});
