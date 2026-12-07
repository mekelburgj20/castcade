/**
 * A19 (2026-12-07): the MatchController's side of a warm-up game at a match start, driven by the real engines with the
 * lobby option on (a MemoryBus, a ManualClock), as `controller-lobby.test.ts` does. A PC with a resetter says
 * `canReset`; a start that names it in `resetting` has the shell reset its table once, with the player told and the
 * table locked until the start begins; a reset that lands lets the start go and the player's first turn works as at
 * any start; one that fails says why and the start waits for the game as before; the starter from the table keeps
 * their game.
 */
import { describe, expect, it } from 'vitest';
import type { GameFingerprint, ParticipantInfo } from '@castcade/protocol';
import type { MatchMedia, MediaStatus, PanelState } from '../media/match-media-types.js';
import { ClientMatch } from './client.js';
import { ManualClock } from './clock.js';
import { MatchController, type ControllerFeed } from './controller.js';
import { HostMatch } from './host.js';
import { generateKeys, type KeyPair } from './keys.js';
import { MemoryBus } from './transport.js';

const flush = async (n = 12): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

const hex = 'ab'.repeat(32);
const game: GameFingerprint = { kind: 'vpx', tableName: 'MM', tableHash: hex, romName: null, romHash: null, physicsHash: null, recipeVersion: '0.3.1', sidecarHash: null, emulatorVersion: '10.8.0' };
const NAMES: Record<string, string> = { h: 'Owner', c: 'Krobs', d: 'Dana' };
const who = (id: string, keys: KeyPair): ParticipantInfo => ({ playerId: id, displayName: NAMES[id] ?? id, publicKey: keys.publicKeyB64, rig: 'vr_headset' });

class FakeMedia implements MatchMedia {
  attach(): Promise<void> {
    return Promise.resolve();
  }
  addPeer(): void {}
  removePeer(): void {}
  setSending(): void {}
  setPanelState(_s: PanelState): void {}
  setMuted(): void {}
  status(): MediaStatus {
    return { attached: true, sending: false, peers: {}, mic: 'open', captureSource: null, lastError: null };
  }
  onStatus(): () => void {
    return () => undefined;
  }
  frames(): null {
    return null;
  }
  showPanel(): void {}
  detach(): Promise<void> {
    return Promise.resolve();
  }
}

type Answer = { ok: true; how: string } | { ok: false; why: string };

interface Seat {
  ctl: MatchController;
  locked: () => boolean;
  logs: string[];
  /** The resets the shell was asked for, each with its answer callback (null: this seat has no resetter). */
  resets: ((r: Answer) => void)[] | null;
}

function seat(role: HostMatch | ClientMatch, clock: ManualClock, canReset: boolean): Seat {
  let locked = false;
  const logs: string[] = [];
  const resets: ((r: Answer) => void)[] = [];
  const ctl = new MatchController({
    role,
    localId: role.localId,
    lock: { lock: () => void (locked = true), unlock: () => void (locked = false) },
    cue: { play: () => undefined },
    media: new FakeMedia(),
    now: () => clock.now(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (h) => clock.clearTimeout(h),
    log: (l) => logs.push(l),
    ...(canReset ? { resetTable: (done: (r: Answer) => void) => void resets.push(done) } : {}),
  });
  return { ctl, locked: () => locked, logs, resets: canReset ? resets : null };
}

/** A lobby of `h` and the members named, each set to Play; `canReset` names the PCs with a resetter. */
async function lobby(members: string[], canReset: string[], resetLimitMs?: number) {
  const bus = new MemoryBus();
  const clock = new ManualClock();
  const hk = generateKeys();
  const host = new HostMatch({ disconnectGraceMs: 0, transport: bus.transport('h'), keys: hk, matchId: 'ABCDEF', ballsPerGame: 1, hostParticipant: who('h', hk), hostGame: game, clock, lobby: { stance: 'play', countdownMs: 1000, ...(resetLimitMs !== undefined ? { resetLimitMs } : {}) } });
  const seats: Record<string, Seat> = { h: seat(host, clock, canReset.includes('h')) };
  await seats['h']!.ctl.open();
  for (const id of members) {
    const k = generateKeys();
    const c = new ClientMatch({ disconnectGraceMs: 0, transport: bus.transport(id), keys: k, participant: who(id, k), game, throwdownCode: 'ABCDEF', hostId: 'h', clock, lobby: { stance: 'play' } });
    seats[id] = seat(c, clock, canReset.includes(id));
    await seats[id]!.ctl.open();
    c.join();
    await flush();
  }
  const tick = async (ms: number): Promise<void> => {
    clock.advance(ms);
    await flush();
  };
  return { clock, host, seats, tick };
}

const gameStart: ControllerFeed = { kind: 'game_start', t: 0, players: 1 };
const scores = (s: number): ControllerFeed => ({ kind: 'current_scores', t: 0, scores: [s], player: 1, ball: 1 });
const ballEnd = (ball: number): ControllerFeed => ({ kind: 'ball_end', t: 0, player: 1, ball, extraBalls: 0 });
const gameEnd = (s: number): ControllerFeed => ({ kind: 'game_end', t: 0, scores: [s], players: 1 });
const abandoned = (s: number): ControllerFeed => ({ kind: 'game_abandoned', t: 0, scores: [s], ball: 2 });

describe('A19: the controller and a warm-up game at a match start', () => {
  it('a PC with a resetter says canReset; one without never says it', async () => {
    const r = await lobby(['c', 'd'], ['c']);
    await flush();
    expect(r.host.members().find((m) => m.playerId === 'c')).toBeDefined();
    // The lobby's PC holds what each said: a start with both in their own game asks only C back.
    r.seats['c']!.ctl.feed(gameStart);
    r.seats['d']!.ctl.feed(gameStart);
    await flush();
    expect(r.seats['h']!.ctl.requestStart()).toBeNull();
    await flush();
    expect(r.host.announcedStart()).toMatchObject({ waitsFor: 'own_games', waitsOn: ['c', 'd'], resetting: ['c'] });
    expect(r.seats['h']!.ctl.status().lobby?.start?.line).toBe("You start the match once Krobs' table is back at the start (Castcade ends the game on it: it does not count), and once the game on Dana's table has ended");
  });

  it('the start asks for the table back: the player is told, the table is locked, the reset is asked once; when it lands the start goes and the first turn works', async () => {
    const r = await lobby(['c'], ['c']);
    const { h: H, c: C } = r.seats as { h: Seat; c: Seat };
    // Krobs warms up on his table in the lobby.
    C.ctl.feed(gameStart);
    C.ctl.feed(scores(120_000));
    await flush();
    expect(C.ctl.status().ownGame).toBe(true);
    expect(C.locked()).toBe(false);
    // Krobs presses Start in the menu: his own game is in the way, and his PC can reset.
    expect(C.ctl.requestStart()).toBeNull();
    await flush();
    expect(r.host.announcedStart()).toMatchObject({ by: 'c', players: ['c', 'h'], waitsFor: 'own_games', waitsOn: ['c'], resetting: ['c'] });
    expect(C.resets).toHaveLength(1);
    expect(C.ctl.panel().message).toBe('Starting the match: your table is going back to its start. The game on it does not count.');
    expect(C.locked()).toBe(true);
    expect(H.ctl.status().lobby?.start?.line).toMatch(/^Krobs starts the match once Krobs' table is back at the start \(Castcade ends the game on it: it does not count\)$/);
    // The lobby says the lobby again (another member's update): the reset is not asked a second time.
    await r.tick(500);
    expect(C.resets).toHaveLength(1);
    // The fork's restart lands (the witness drops the game: it posts nothing).
    C.resets![0]!({ ok: true, how: 'restart' });
    await r.tick(0);
    expect(C.ctl.status().ownGame).toBe(false);
    expect(r.host.announcedStart()).toMatchObject({ waitsFor: null });
    // Still locked through the countdown: no new game of his own begins on it.
    expect(C.locked()).toBe(true);
    await r.tick(1000);
    expect(r.host.state.phase).toBe('running');
    expect(r.host.state.playerOrder).toEqual(['c', 'h']);
    // His first turn: Castcade pressed nothing; he presses Start, and it is the match's game.
    expect(C.ctl.panel()).toMatchObject({ myTurn: true, ball: 1 });
    expect(C.locked()).toBe(false);
    C.ctl.feed(gameStart);
    C.ctl.feed(scores(3000));
    C.ctl.feed(ballEnd(1));
    await r.tick(2500);
    C.ctl.feed(gameEnd(3000));
    await flush();
    expect(H.ctl.panel()).toMatchObject({ myTurn: true, ball: 1 });
    expect(C.logs.some((l) => l.includes('this table is back at its start (restart)'))).toBe(true);
  });

  it('a reset that fails: the player reads why, the lobby is told it cannot, the table is not held, and the start waits for the game as before', async () => {
    const r = await lobby(['c'], ['c']);
    const { h: H, c: C } = r.seats as { h: Seat; c: Seat };
    C.ctl.feed(gameStart);
    await flush();
    expect(H.ctl.requestStart()).toBeNull();
    await flush();
    expect(C.resets).toHaveLength(1);
    C.resets![0]!({ ok: false, why: 'more than one VPX is open on this PC' });
    await r.tick(0);
    expect(C.ctl.panel().message).toBe('Your table could not go back to its start (more than one VPX is open on this PC). The match starts once the game on it has ended.');
    expect(C.locked()).toBe(false);
    expect(r.host.announcedStart()).toMatchObject({ waitsFor: 'own_games', waitsOn: ['c'], notReset: ['c'] });
    expect(r.host.announcedStart()?.resetting).toBeUndefined();
    expect(H.ctl.status().lobby?.start?.line).toBe("You start the match once the game on Krobs' table has ended (Krobs' table could not go back to the start in time)");
    // His game ends the way games end: the start goes.
    C.ctl.feed(gameEnd(9000));
    await r.tick(0);
    expect(r.host.announcedStart()).toMatchObject({ waitsFor: null });
    await r.tick(1000);
    expect(r.host.state.phase).toBe('running');
    // The next start may ask again.
    expect(C.resets).toHaveLength(1);
  });

  it('a PC that never answers in time: at the lobby PC`s limit the start waits for the game as before, and the lock goes when the start begins', async () => {
    const r = await lobby(['c'], ['c'], 5000);
    const { h: H, c: C } = r.seats as { h: Seat; c: Seat };
    C.ctl.feed(gameStart);
    await flush();
    expect(H.ctl.requestStart()).toBeNull();
    await flush();
    expect(C.resets).toHaveLength(1);
    await r.tick(5000);
    expect(r.host.announcedStart()).toMatchObject({ waitsFor: 'own_games', notReset: ['c'] });
    // The game ends after all (the shell's close got there late): it was the reset's, and the start goes.
    C.ctl.feed(abandoned(400));
    await r.tick(0);
    expect(r.host.announcedStart()).toMatchObject({ waitsFor: null });
    await r.tick(1000);
    expect(r.host.state.phase).toBe('running');
    C.resets![0]!({ ok: true, how: 'close_and_launch' });
    await r.tick(0);
    expect(H.ctl.panel()).toMatchObject({ myTurn: true });
  });

  it('the starter from the table keeps their game: their PC resets nothing, and their game is the match`s first', async () => {
    const r = await lobby(['c'], ['h', 'c']);
    const { h: H, c: C } = r.seats as { h: Seat; c: Seat };
    // The starter's game_start in the lobby is the start from the table.
    H.ctl.feed(gameStart);
    await flush();
    expect(r.host.announcedStart()).toMatchObject({ by: 'h', players: ['h', 'c'], waitsFor: null });
    expect(H.resets).toHaveLength(0);
    expect(C.resets).toHaveLength(0);
    await r.tick(1000);
    expect(r.host.state.phase).toBe('running');
    expect(r.host.state.currentGrant?.grant.player).toBe('h');
  });

  it('no warm-up game anywhere: nothing is reset', async () => {
    const r = await lobby(['c', 'd'], ['h', 'c', 'd']);
    expect(r.seats['d']!.ctl.requestStart()).toBeNull();
    await flush();
    expect(r.host.announcedStart()).toMatchObject({ waitsFor: null });
    expect(r.host.announcedStart()?.resetting).toBeUndefined();
    await r.tick(1000);
    expect(r.host.state.phase).toBe('running');
    for (const id of ['h', 'c', 'd']) expect(r.seats[id]!.resets).toHaveLength(0);
  });
});
