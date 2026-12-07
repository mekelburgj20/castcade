/**
 * A18.2 (2026-12-07, ADR 0012 amended): a player who drops out of a match with three players, or two, does not hold
 * up the others. The owner: "Castcade should auto remove them from the match after a disconnect (or some other
 * indicator) of about 30 seconds. This gives them time to rejoin within 30 seconds if it was a simple blip. The other
 * players or the lobby host should be able to manually drop player - mid-match - as well."
 *
 * The drop clock (`HostMatch.reviewDrops`, `DEFAULT_DROP_AFTER_MS`): a player the game still needs whose link has been
 * down 30 s (A18's grace included) is out of the game, as a FORFEIT of the lobby's PC; the turn passes at once if it
 * was theirs; back inside the 30 s nothing has changed. A drop by hand (`HostMatch.dropPlayer`, PARTICIPANT_UPDATE
 * `dropPlayer` from a member): the same, at once, and it says who dropped whom.
 */
import { describe, expect, it } from 'vitest';
import type { PayloadOf, PlayerId } from '@castcade/protocol';
import type { ClientMatch } from './client.js';
import { DEFAULT_DROP_AFTER_MS, droppedByReason, noLinkReason } from './host.js';
import { flush, playGame, starLobby, type StarRig } from './lobby.test-support.js';

const client = (r: StarRig, id: string): ClientMatch => r.clients[id] as ClientMatch;
const MIN = 60_000;
/** The log of the lobby's PC as message types, with the player and reason of a FORFEIT and a PAUSE. */
const logged = (r: StarRig): string[] =>
  r.host.log.entries().map((e) => {
    const m = e.message;
    if (m?.type === 'FORFEIT') return `FORFEIT(${m.payload.player}: ${m.payload.reason})`;
    if (m?.type === 'PAUSE') return `PAUSE(${m.payload.reason} ${m.payload.player})`;
    if (m?.type === 'TURN_GRANT') return `TURN_GRANT(${m.payload.grant.player} ${m.payload.grant.ballNumber})`;
    return m?.type ?? e.event?.type ?? '?';
  });
/** Each player's status in the RESULT a client heard, by player. */
const resultOf = (r: StarRig, id: string): Record<string, string> => Object.fromEntries((r.results[id]?.[0]?.result.entries ?? []).map((e) => [e.playerId, e.status]));
/** Every RESULT the lobby's PC sent. */
const hostResults = (r: StarRig): Array<PayloadOf<'RESULT'>> => {
  const out: Array<PayloadOf<'RESULT'>> = [];
  r.host.on('result', (x) => out.push(x.result));
  return out;
};
/** Who the lobby's PC says was dropped, by whom, and why. */
const watchDrops = (r: StarRig): string[] => {
  const seen: string[] = [];
  r.host.on('dropped', (d) => seen.push(`${d.player} by ${d.by ?? 'clock'}: ${d.reason}`));
  return seen;
};

describe('A18.2: the drop clock', () => {
  it('is 30 seconds, and its reason says so', () => {
    expect(DEFAULT_DROP_AFTER_MS).toBe(30_000);
    expect(noLinkReason(DEFAULT_DROP_AFTER_MS)).toBe('no link for 30 seconds');
    expect(droppedByReason('MekelburgJ')).toBe('dropped by MekelburgJ');
  });

  it('three players: the player who is up has no link for 30 s: out of the game, the turn passes at once, and the other two finish the game with the right result', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2 });
    const drops = watchDrops(r);
    r.host.startMatch(['h', 'a', 'b']);
    await flush();
    r.host.localBallEnd(1000, 'nvram');
    await flush();
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'a', ballNumber: 1 });
    await r.cut('a');
    // A18's grace, then A is away and the game waits for A: every member is told when A is out unless back.
    await r.tick(5000);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    expect(r.host.dropClock()).toEqual([{ playerId: 'a', leftMs: 25_000 }]);
    expect(r.lobby('b').dropClock).toEqual([{ playerId: 'a', leftMs: 25_000 }]);
    await r.tick(25_000 - 1);
    expect(r.host.state.players['a']?.status).toBe('playing');
    // 30 s after the link went: out, and the turn is B's with no one pressing anything.
    await r.tick(1);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.paused).toBeNull();
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'b', ballNumber: 1 });
    expect(logged(r).slice(-4)).toEqual(['PAUSE(disconnect a)', 'FORFEIT(a: no link for 30 seconds)', 'RESUME', 'TURN_GRANT(b 1)']);
    expect(drops).toEqual(['a by clock: no link for 30 seconds']);
    expect(r.lobby('b').dropClock).toEqual([]);
    expect(r.events['b']).toContain('forfeit a');
    // A is still in the lobby (away), only out of this game.
    expect(r.host.members().map((m) => m.playerId)).toEqual(['h', 'a', 'b']);
    // The others' turns and balls are as they were: B ball 1, H ball 2, B ball 2; never A again.
    await playGame(r);
    const grants = logged(r).filter((x) => x.startsWith('TURN_GRANT'));
    expect(grants).toEqual(['TURN_GRANT(h 1)', 'TURN_GRANT(a 1)', 'TURN_GRANT(b 1)', 'TURN_GRANT(h 2)', 'TURN_GRANT(b 2)']);
    expect(resultOf(r, 'b')).toEqual({ h: 'finished', a: 'disconnected', b: 'finished' });
    expect(r.results['b']?.[0]?.result.winner).toBe('b');
  });

  it('a blip: the player who is up is back after 20 s, and nothing has changed', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2 });
    const drops = watchDrops(r);
    r.host.startMatch(['a', 'h', 'b']);
    await flush();
    await r.cut('a');
    await r.tick(5000);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    await r.tick(14_000);
    // `mend` moves the clock a second at a time until A's next attempt is through: back at 20 s.
    await r.mend('a');
    expect(client(r, 'a').hostAway()).toBeNull();
    expect(r.host.dropClock()).toEqual([]);
    expect(r.lobby('b').dropClock).toEqual([]);
    // The pause was for A: A's own RESUME ends it (the shell's `resumeAfterMyDrop`), and A plays on.
    client(r, 'a').resume();
    await flush();
    expect(client(r, 'a').myGrant).toMatchObject({ player: 'a', ballNumber: 1 });
    await r.tick(2 * MIN);
    expect(r.host.state.players['a']?.status).toBe('playing');
    expect(drops).toEqual([]);
    await playGame(r);
    expect(resultOf(r, 'b')).toEqual({ h: 'finished', a: 'finished', b: 'finished' });
  });

  it('a waiting player has no link for 30 s: out before their turn, which is never waited for', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2 });
    r.host.startMatch(['h', 'a', 'b']);
    await flush();
    await r.cut('b');
    // H's ball goes on as long as it takes; B's clock runs all the same.
    await r.tick(30_000 - 1);
    expect(r.host.state.players['b']?.status).toBe('playing');
    expect(r.host.state.paused).toBeNull();
    await r.tick(1);
    expect(r.host.state.players['b']?.status).toBe('forfeit');
    // Nothing was paused: H's grant is the one it was.
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'h', grantSeq: 1 });
    await playGame(r);
    const all = logged(r);
    expect(all.some((x) => x.startsWith('PAUSE'))).toBe(false);
    expect(all.filter((x) => x.startsWith('TURN_GRANT'))).toEqual(['TURN_GRANT(h 1)', 'TURN_GRANT(a 1)', 'TURN_GRANT(h 2)', 'TURN_GRANT(a 2)']);
    // The result's word for B is the log's, as for any FORFEIT (result.ts): `disconnected` only after a PAUSE for B's
    // link, and the game never paused for B. Either way B is out of the game and ranked on the score B had.
    expect(resultOf(r, 'a')).toEqual({ h: 'finished', a: 'finished', b: 'forfeit' });
  });

  it('a dropped player who comes back later stays out of that game, and is in the lobby with everyone', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2 });
    r.host.startMatch(['a', 'h', 'b']);
    await flush();
    await r.cut('a');
    await r.tick(30_000);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'h', ballNumber: 1 });
    await r.mend('a');
    expect(client(r, 'a').hostAway()).toBeNull();
    expect(r.lobby('b').away).toEqual([]);
    expect(r.host.members().map((m) => m.playerId)).toEqual(['h', 'a', 'b']);
    // A's own engine knows it is out; the game goes on without A, and A is never granted a ball.
    expect(client(r, 'a').state.players['a']?.status).toBe('forfeit');
    await playGame(r);
    expect(logged(r).filter((x) => x === 'TURN_GRANT(a 2)' || x === 'TURN_GRANT(a 1)')).toEqual(['TURN_GRANT(a 1)']);
    // (The game paused for A's link, and a return logs nothing: the log says disconnected, as for any FORFEIT.)
    expect(resultOf(r, 'a')).toEqual({ a: 'disconnected', h: 'finished', b: 'finished' });
    // The next game of the match has A again: the drop was for that game only.
    await r.tick(MIN);
    expect(r.host.nextGameBlocker()).toBeNull();
    expect(r.host.nextGame()).toBe(true);
    await flush();
    expect(r.host.state.players['a']?.status).toBe('playing');
  });

  it('two players: the one who drops is out after 30 s and the other plays the game out alone', async () => {
    const r = await starLobby(['a'], { balls: 2 });
    const results = hostResults(r);
    r.host.startMatch(['h', 'a']);
    await flush();
    r.host.localBallEnd(500, 'nvram');
    await flush();
    await r.cut('a');
    await r.tick(30_000);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'h', ballNumber: 2 });
    await playGame(r);
    expect(results.at(-1)?.winner).toBe('h');
    expect(Object.fromEntries(results.at(-1)!.entries.map((e) => [e.playerId, e.status]))).toEqual({ h: 'finished', a: 'disconnected' });
  });

  it('a player who is up and still seen playing is not taken out while they are: their ball is theirs (ADR 0012, 4)', async () => {
    let seen = true;
    const r = await starLobby(['a', 'b'], { lobby: { stillSeen: (p: PlayerId) => p === 'a' && seen } });
    r.host.startMatch(['a', 'h', 'b']);
    await flush();
    await r.cut('a');
    await r.tick(2 * MIN);
    expect(r.host.state.players['a']?.status).toBe('playing');
    expect(r.host.state.currentGrant?.grant.player).toBe('a');
    expect(r.host.dropClock()).toEqual([]);
    // Their picture stops: out at the next look, a few seconds later.
    seen = false;
    await r.tick(5000);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.currentGrant?.grant.player).toBe('h');
  });

  it("the lobby's PC cut off: nobody is dropped meanwhile; a link still down at its return has 30 s from the return", async () => {
    const r = await starLobby(['a', 'b']);
    r.host.startMatch(['h', 'a', 'b']);
    await flush();
    r.host.setCutOff(true);
    await r.cut('a');
    await r.tick(10 * MIN);
    expect(r.host.state.players['a']?.status).toBe('playing');
    r.host.setCutOff(false);
    await r.tick(30_000 - 1);
    expect(r.host.state.players['a']?.status).toBe('playing');
    await r.tick(1);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
  });

  it('off with `dropMs: null`: the turn clock of A17 step 6 is all there is', async () => {
    const r = await starLobby(['a', 'b'], { lobby: { dropMs: null } });
    r.host.startMatch(['h', 'a', 'b']);
    await flush();
    await r.cut('b');
    await r.tick(10 * MIN);
    expect(r.host.state.players['b']?.status).toBe('playing');
    expect(r.host.dropClock()).toEqual([]);
  });
});

describe('A18.2: a drop by hand', () => {
  it("the lobby's PC drops the player who is up: out at once with its name, the turn passes, and the game ends between the other two", async () => {
    const r = await starLobby(['a', 'b'], { balls: 2 });
    const drops = watchDrops(r);
    r.host.startMatch(['a', 'h', 'b']);
    await flush();
    expect(r.host.dropPlayer('a')).toBeNull();
    await flush();
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'h', ballNumber: 1 });
    expect(logged(r).filter((x) => x.startsWith('FORFEIT'))).toEqual(['FORFEIT(a: dropped by H)']);
    expect(drops).toEqual(['a by h: dropped by H']);
    // A's own engine heard it, and A is in the lobby still.
    expect(r.events['a']).toContain('forfeit a');
    expect(r.host.members().map((m) => m.playerId)).toEqual(['h', 'a', 'b']);
    await playGame(r);
    // A's link was up: the result says forfeit, not disconnected.
    expect(resultOf(r, 'b')).toEqual({ a: 'forfeit', h: 'finished', b: 'finished' });
  });

  it('a player asks the lobby\'s PC to drop another (PARTICIPANT_UPDATE `dropPlayer`): carried out there, with the asker\'s name; what is not theirs to ask is refused with a sentence', async () => {
    const r = await starLobby(['a', 'b', 'w'], { balls: 2, stances: { w: 'watch' } });
    const drops = watchDrops(r);
    r.host.startMatch(['h', 'a', 'b']);
    await flush();
    // A watcher is not a player of the game; nobody drops themselves.
    expect(client(r, 'w').dropPlayer('a')).toBe(true);
    await flush();
    expect(r.said['w']?.at(-1)).toBe("Only the players of this game and the lobby's PC can drop a player.");
    expect(client(r, 'a').dropPlayer('a')).toBe(true);
    await flush();
    expect(r.said['a']?.at(-1)).toBe('To leave the game yourself, give it up.');
    expect(r.host.state.players['a']?.status).toBe('playing');
    // B's link drops while A waits for H's ball; A does not wait out the clock.
    await r.cut('b');
    await r.tick(8000);
    expect(client(r, 'a').dropPlayer('b')).toBe(true);
    await flush();
    expect(r.host.state.players['b']?.status).toBe('forfeit');
    expect(logged(r).filter((x) => x.startsWith('FORFEIT'))).toEqual(['FORFEIT(b: dropped by A)']);
    expect(drops).toEqual(['b by a: dropped by A']);
    // Twice is refused, kindly.
    expect(client(r, 'a').dropPlayer('b')).toBe(true);
    await flush();
    expect(r.said['a']?.at(-1)).toBe('B is out of this game already.');
    // B, out of the game, cannot drop anybody (back on its link to ask).
    await r.mend('b');
    expect(client(r, 'b').dropPlayer('a')).toBe(true);
    await flush();
    expect(r.said['b']?.at(-1)).toBe('You are out of this game: only its players can drop a player.');
    await playGame(r);
    // B's link is up again at the end: the result says forfeit, as for any player out of a game who is there (result.ts).
    expect(resultOf(r, 'a')).toEqual({ h: 'finished', a: 'finished', b: 'forfeit' });
  });

  it('a drop that leaves one player: that player plays the game out alone, and wins it', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2 });
    const results = hostResults(r);
    r.host.startMatch(['a', 'b', 'h']);
    await flush();
    expect(r.host.dropPlayer('a')).toBeNull();
    await flush();
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'b', ballNumber: 1 });
    expect(client(r, 'b').dropPlayer('h')).toBe(true);
    await flush();
    expect(r.host.state.players['h']?.status).toBe('forfeit');
    expect(r.host.state.phase).toBe('running');
    await playGame(r);
    expect(results.at(-1)?.winner).toBe('b');
    expect(resultOf(r, 'b')).toEqual({ a: 'forfeit', b: 'finished', h: 'forfeit' });
    // Nothing more to drop once the game is over.
    expect(r.host.dropPlayer('b')).toBe('No game is being played.');
  });

  it('a player who leaves the lobby on their own turn: the game goes on at once with the others', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2 });
    r.host.startMatch(['a', 'h', 'b']);
    await flush();
    expect(client(r, 'a').myGrant).toMatchObject({ player: 'a', ballNumber: 1 });
    expect(client(r, 'a').leave()).toBe(true);
    await flush();
    await r.tick(1000);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.paused).toBeNull();
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'h', ballNumber: 1 });
    expect(r.host.members().map((m) => m.playerId)).toEqual(['h', 'b']);
    await playGame(r);
    expect(resultOf(r, 'b')).toMatchObject({ h: 'finished', b: 'finished' });
  });
});
