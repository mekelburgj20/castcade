/**
 * A17 step 6 (2026-11-25, alpha-match.md §11.7, §11.8, §11.8a): people who are away, and people who come back, with
 * the lobby option on. A link that drops changes the game only for the person whose link it is, and only when the
 * game needs that person: a watcher, a waiting player, the player who is up, and the lobby's PC itself; the two
 * clocks on a manual clock; RECONNECT in every phase, its `restart`, its one use, and the head every answer names;
 * a place that ran out and the HELLO that follows.
 */
import { describe, expect, it } from 'vitest';
import { buildMessage, PROTOCOL_VERSION, type AnyMessage, type PlayerId } from '@castcade/protocol';
import type { ClientMatch } from './client.js';
import { generateKeys, signCanonical } from './keys.js';
import { expectHeadsNamed, flush, NO_TABLE, playGame, starLobby, TABLE, type StarRig } from './lobby.test-support.js';
import { helloProofBody } from './result.js';

const client = (r: StarRig, id: string): ClientMatch => r.clients[id] as ClientMatch;
const logged = (r: StarRig): string[] => r.host.log.entries().map((e) => `${e.message?.type ?? e.event?.type}${e.message?.type === 'PAUSE' ? `(${e.message.payload.reason} ${e.message.payload.player})` : ''}`);
const MIN = 60_000;
/**
 * A18.2 (2026-12-07): a player of the game who has no link for 30 s is out of it (`lobby-drop.test.ts`). The tests of
 * the clocks under that one (the turn clock, the time to return) run with the drop clock off, as `dropMs: null` does.
 */
const NO_DROP = { dropMs: null } as const;
/** Every answer of this run names the head of the log it carries (and there was at least one answer to look at). */
function headsNamed(r: StarRig): void {
  const seen = expectHeadsNamed(r, (ok, what) => expect(ok, what).toBe(true));
  expect(seen).toBeGreaterThan(0);
}

describe('A17 step 6: a member who is away keeps their place, for a while', () => {
  it('a watcher drops: no player sees anything but the row; back by itself; the place goes after 3 minutes, and a later return is a new join', async () => {
    const r = await starLobby(['a', 'b'], { stances: { b: 'watch' }, balls: 2 });
    const left: string[] = [];
    const removed: string[] = [];
    r.host.on('peerLeft', (p) => left.push(p));
    r.host.on('memberRemoved', (p) => removed.push(p));
    r.host.start();
    await flush();
    const before = logged(r);
    await r.cut('b');
    // Inside A18's grace nobody is told.
    expect(r.lobby('a').away).toEqual([]);
    await r.tick(5000);
    expect(left).toEqual(['b']);
    expect(r.lobby('a').away).toEqual(['b']);
    expect(r.lobby('a').participants.map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    // The match: nothing logged, nothing paused, the grant where it was.
    expect(logged(r)).toEqual(before);
    expect(r.host.state.paused).toBeNull();
    // Back inside the three minutes: the entries it missed, and it is a watcher as before.
    r.host.localBallEnd(10, 'nvram');
    await r.tick(60_000);
    await r.mend('b');
    expect(r.events['b']?.slice(-2)).toEqual(['peerLeft h', 'reconnected 2']);
    expect(r.lobby('a').away).toEqual([]);
    expect(client(r, 'b').log.head()).toEqual(r.host.log.head());
    // Away again, and this time for longer than the place is kept.
    await r.cut('b');
    await r.tick(5000);
    await r.tick(3 * MIN - 1);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    await r.tick(1);
    expect(removed).toEqual(['b']);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a']);
    expect(r.lobby('a').participants.map((p) => p.playerId)).toEqual(['h', 'a']);
    expect(logged(r).filter((t) => t.startsWith('PAUSE'))).toEqual([]);
    // A later return: the RECONNECT finds no place, and a fresh HELLO on a link of its own follows: a newcomer, with the log.
    const at = r.events['b']?.length ?? 0;
    await r.mend('b');
    expect(r.events['b']?.slice(at)).toEqual(['reconnectRejected unknown_player', 'rejoining', 'joined', 'ready JHDFEF-1', `caughtUp JHDFEF-1 ${r.host.log.length}`]);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    expect(r.host.stanceOf('b')).toBe('watch');
    expect(client(r, 'b').log.head()).toEqual(r.host.log.head());
    await playGame(r);
    expect(r.results['b']?.slice(-1)[0]?.logMatches).toBe(true);
    headsNamed(r);
  });

  it('in the lobby and between games a drop is away, never a leave: the member comes back with RECONNECT while no match is open', async () => {
    const r = await starLobby(['a', 'b']);
    await r.cut('a');
    await r.tick(5000);
    expect(r.lobby('b').away).toEqual(['a']);
    expect(r.lobby('b').participants.map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    // While away they do not play a match that starts, and are not the starter.
    expect(r.host.playSet()).toEqual(['h', 'b']);
    const from = r.frames.length;
    await r.mend('a');
    const ask = r.sent('a', 'h', from)[0];
    if (ask?.type !== 'RECONNECT') throw new Error('no RECONNECT');
    // The lobby's form: the lobby's code in the envelope, no match held.
    expect([ask.matchId, ask.payload.match, ask.payload.logLength]).toEqual(['JHDFEF', null, 0]);
    const ack = r.sent('h', 'a', from)[0];
    expect(ack?.type === 'RECONNECT_ACK' && [ack.matchId, ack.payload.accept, ack.payload.restart, ack.payload.match]).toEqual(['JHDFEF', true, true, null]);
    expect(r.events['a']?.slice(-2)).toEqual(['peerLeft h', 'reconnected 0']);
    expect(r.lobby('b').away).toEqual([]);
    expect(r.host.playSet()).toEqual(['h', 'a', 'b']);
    // Between games: a player of the open match is away; the game does not need them, so the place clock runs.
    r.host.start();
    await flush();
    await playGame(r);
    await r.cut('b');
    await r.tick(5000);
    expect(r.lobby('a').away).toEqual(['b']);
    expect(r.host.nextGameBlocker()).toBeNull();
    await r.tick(3 * MIN);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a']);
    // The next game is without them, and their HELLO, when they are back, is a join into the open match as a watcher.
    r.host.requestStart();
    await r.tick(5000);
    expect(r.host.state.playerOrder).toEqual(['h', 'a']);
    await r.mend('b');
    expect(r.events['b']?.slice(-5)).toEqual(['rejoining', 'joined', 'ready JHDFEF-1', 'nextGame 2', `caughtUp JHDFEF-1 ${r.host.log.length}`]);
    expect(r.host.state.players['b']).toBeUndefined();
    headsNamed(r);
  });

  it('a HELLO in the name of a member who is away, that is not that member`s own return, is refused; the member`s row and counter stay as they were', async () => {
    const r = await starLobby(['a', 'b']);
    await r.cut('a');
    await r.mend('a');
    const old = r.frames.filter((f) => f.by === 'a').map((f) => JSON.parse(f.frame) as AnyMessage).find((m) => m.type === 'RECONNECT');
    if (!old) throw new Error('no RECONNECT recorded');
    await r.cut('a');
    await r.tick(5000);
    const codes: string[] = [];
    r.host.on('refused', (x) => codes.push(`${x.refuse.code}: ${x.refuse.message}`));
    r.host.on('reconnectRejected', (x) => codes.push(`reconnect ${x.code}`));
    // A's first HELLO, a second time: its signature is over a `seq` that was taken long ago.
    const hello = r.frames.map((f) => JSON.parse(f.frame) as AnyMessage).find((m) => m.type === 'HELLO' && m.from === 'a');
    if (!hello) throw new Error('no HELLO recorded');
    r.host.handle('a', hello);
    // Refused, A's row is A's, and A's counter did not start over: the RECONNECT A sent before is still stale.
    r.host.handle('a', old);
    await flush();
    expect(codes).toEqual(['duplicate_player: a is in this lobby and away: the place is kept for a few minutes', 'reconnect stale_seq']);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    expect(r.lobby('b').away).toEqual(['a']);
  });
});

describe('A17 step 6: the turn clock runs only from the pause at that player`s own turn', () => {
  it('a waiting player drops: nothing is logged and nothing pauses during another player`s ball; at their turn the game waits 3 minutes, then goes on without them', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2, lobby: NO_DROP });
    r.host.start();
    await flush();
    const before = logged(r);
    await r.cut('b');
    await r.tick(5000);
    // H is up and B is away: H's ball is H's, with the same grant; the lobby's row says AWAY and that is all.
    expect(logged(r)).toEqual(before);
    expect(r.host.state.paused).toBeNull();
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'h', grantSeq: 1 });
    expect(r.lobby('a').away).toEqual(['b']);
    expect(r.host.waitedFor()).toBeNull();
    // However long H's ball takes, B's clock does not run: they are still in the lobby and in the game.
    await r.tick(10 * MIN);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    expect(r.host.state.players['b']?.status).toBe('playing');
    r.host.localBallEnd(10, 'nvram');
    await flush();
    client(r, 'a').reportBallEnd(20, 'script');
    await flush();
    // The turn reaches B: now the game waits for them, and the clock starts here.
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'b' });
    expect(r.host.waitedFor()).toMatchObject({ player: 'b', asked: false });
    expect(logged(r).slice(-1)).toEqual(['PAUSE(disconnect b)']);
    await r.tick(3 * MIN - 1);
    expect(r.host.state.players['b']?.status).toBe('playing');
    await r.tick(1);
    expect(logged(r).slice(-4)).toEqual(['PAUSE(disconnect b)', 'FORFEIT', 'RESUME', 'TURN_GRANT']);
    expect(r.host.state.players['b']?.status).toBe('forfeit');
    expect(r.host.state.currentGrant?.grant).toMatchObject({ player: 'h', ballNumber: 2 });
    expect(r.host.waitedFor()).toBeNull();
    // The game no longer needs them: now their place has its three minutes.
    await r.tick(3 * MIN);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a']);
    await playGame(r);
    expect(r.results['a']?.[0]?.result.entries.map((e) => [e.playerId, e.status])).toEqual([
      ['h', 'finished'],
      ['a', 'finished'],
      ['b', 'disconnected'],
    ]);
  });

  it('waited for at their turn, the player comes back: their own RESUME, then the grant; and the owner can play on without them sooner', async () => {
    const r = await starLobby(['a', 'b'], { lobby: NO_DROP });
    r.host.startMatch(['h', 'b', 'a']);
    await flush();
    await r.cut('b');
    await r.tick(5000);
    r.host.localBallEnd(10, 'nvram');
    await r.tick(2 * MIN);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'b' });
    await r.mend('b');
    // The pause is in the entries it missed; the shell answers it with this player's own RESUME (`resumeAfterMyDrop`).
    expect(r.events['b']?.slice(-3)).toEqual(['peerLeft h', 'pause disconnect b', 'reconnected 2']);
    expect(r.host.waitedFor()).toBeNull();
    client(r, 'b').resume();
    await flush();
    expect(client(r, 'b').myGrant).toMatchObject({ player: 'b', ballNumber: 1 });
    // Play on without Krobs, before the three minutes are up.
    const q = await starLobby(['a', 'b'], { lobby: NO_DROP });
    q.host.startMatch(['h', 'b', 'a']);
    await flush();
    await q.cut('b');
    await q.tick(5000);
    expect(q.host.playOnWithout('b')).toBe(false);
    q.host.localBallEnd(10, 'nvram');
    await q.tick(30_000);
    expect(q.host.playOnWithout('a')).toBe(false);
    expect(q.host.playOnWithout('b')).toBe(true);
    await flush();
    expect(q.host.state.players['b']?.status).toBe('forfeit');
    expect(q.host.state.currentGrant?.grant.player).toBe('a');
    headsNamed(r);
  });

  it('the player who is up drops: the pause at their own turn; after 3 minutes forfeited when nothing of theirs arrives any more', async () => {
    const r = await starLobby(['a', 'b'], { stances: { b: 'watch' } });
    const asked: unknown[] = [];
    r.host.on('awayQuestion', (x) => asked.push(x));
    r.host.startMatch(['a', 'h']);
    await flush();
    await r.cut('a');
    await r.tick(4999);
    expect(r.host.state.paused).toBeNull();
    await r.tick(1);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    expect(r.events['b']?.slice(-1)).toEqual(['pause disconnect a']);
    expect(r.host.waitedFor()).toMatchObject({ player: 'a' });
    await r.tick(3 * MIN);
    expect(asked).toEqual([]);
    expect(logged(r).slice(-3)).toEqual(['FORFEIT', 'RESUME', 'TURN_GRANT']);
    expect(r.host.state.currentGrant?.grant.player).toBe('h');
  });

  it('the player who is up drops and is still seen playing: never forfeited by a clock; the owner is asked, and answers', async () => {
    const seen = { a: true };
    const r = await starLobby(['a', 'b'], { balls: 2, stances: { b: 'watch' }, lobby: { stillSeen: (p: PlayerId) => p === 'a' && seen.a } });
    const asked: { player: PlayerId; waitedMs: number }[] = [];
    r.host.on('awayQuestion', (x) => asked.push(x));
    r.host.startMatch(['a', 'h']);
    await flush();
    await r.cut('a');
    await r.tick(5000);
    expect(r.host.answerAway('a', 'play_on')).toBe(false);
    await r.tick(3 * MIN);
    // Their picture still reaches the lobby's PC: they are playing. Nothing is done by itself.
    expect(asked).toEqual([{ player: 'a', waitedMs: 3 * MIN }]);
    expect(r.host.state.players['a']?.status).toBe('playing');
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    expect(r.host.waitedFor()).toMatchObject({ player: 'a', asked: true });
    await r.tick(30 * MIN);
    expect(asked).toHaveLength(1);
    // Keep waiting: asked again after another three minutes.
    expect(r.host.answerAway('a', 'wait')).toBe(true);
    expect(r.host.answerAway('a', 'wait')).toBe(false);
    await r.tick(3 * MIN);
    expect(asked).toHaveLength(2);
    expect(asked[1]?.waitedMs).toBe(36 * MIN);
    // End their ball (Pass the turn): the game goes on; their next turn waits for them again.
    expect(r.host.answerAway('a', 'end_ball')).toBe(true);
    await flush();
    expect(logged(r).slice(-3)).toEqual(['TURN_PASS', 'RESUME', 'TURN_GRANT']);
    expect(r.host.state.players['a']).toMatchObject({ status: 'playing', ballsPlayed: 1 });
    expect(r.host.state.currentGrant?.grant.player).toBe('h');
    r.host.localBallEnd(10, 'nvram');
    await flush();
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    // No grant is outstanding now: nobody is "still playing", so this time the clock ends it.
    await r.tick(3 * MIN);
    expect(asked).toHaveLength(2);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    // Play on without them, as the answer.
    const q = await starLobby(['a'], { lobby: { stillSeen: () => true } });
    q.host.startMatch(['a', 'h']);
    await flush();
    await q.cut('a');
    await q.tick(5000);
    await q.tick(3 * MIN);
    expect(q.host.answerAway('a', 'play_on')).toBe(true);
    await flush();
    expect(q.host.state.players['a']?.status).toBe('forfeit');
    expect(q.host.state.currentGrant?.grant.player).toBe('h');
  });
});

describe('A17 step 6: the lobby`s PC itself is cut off (design 11.8a)', () => {
  it('for five minutes during a ball: nobody is paused, both clocks stand still, the ball end is kept and reported when it is back', async () => {
    const r = await starLobby(['a', 'b'], { stances: { b: 'watch' } });
    const left: string[] = [];
    const back: string[] = [];
    r.host.on('peerLeft', (p) => left.push(p));
    r.host.on('reconnected', (x) => back.push(`${x.playerId}${x.quiet ? ' quiet' : ''}`));
    r.host.startMatch(['a', 'h']);
    await flush();
    const before = logged(r);
    // The lobby's PC loses ArcAid: every member's link drops at once, and none of them is at fault.
    r.host.setCutOff(true);
    await r.cut('a');
    await r.cut('b');
    await r.tick(5000);
    // On the lobby's PC: no leave, no pause. On each member's: the lobby's PC is away, and they wait up to 20 minutes.
    expect(left).toEqual([]);
    expect(r.host.state.paused).toBeNull();
    expect(r.events['a']?.slice(-1)).toEqual(['peerLeft h']);
    const away = client(r, 'a').hostAway();
    expect(away && away.until !== null && away.until - away.since).toBe(20 * MIN);
    // The ball in play finishes undisturbed, and its end is kept: nobody can take it yet.
    await r.tick(2 * MIN);
    expect(client(r, 'a').inputUnlocked).toBe(true);
    client(r, 'a').reportBallEnd(77, 'script');
    expect(client(r, 'a').inputUnlocked).toBe(false);
    await r.tick(3 * MIN);
    expect(logged(r)).toEqual(before);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    expect(r.host.waitedFor()).toBeNull();
    // Back: the members return by RECONNECT inside a grace that starts from zero, and nobody was ever told they left.
    r.host.setCutOff(false);
    await r.relink('a');
    await r.relink('b');
    expect(back).toEqual(['a quiet', 'b quiet']);
    expect(left).toEqual([]);
    expect(r.events['a']?.slice(-1)).toEqual(['reconnected 0']);
    expect(client(r, 'a').hostAway()).toBeNull();
    // The kept ball end was reported, once, and the next turn is out.
    const ends = r.host.log.entries().filter((e) => e.message?.type === 'BALL_END');
    expect(ends.map((e) => e.message?.type === 'BALL_END' && [e.from, e.message.payload.finalScore])).toEqual([['a', 77]]);
    expect(logged(r).filter((t) => t.startsWith('PAUSE'))).toEqual([]);
    expect(r.host.state.currentGrant?.grant.player).toBe('h');
    expect(client(r, 'b').log.head()).toEqual(r.host.log.head());
    await playGame(r);
    expect(r.results['a']?.[0]?.result.entries.map((e) => [e.playerId, e.score, e.status])).toEqual([
      ['a', 77, 'finished'],
      ['h', 101, 'finished'],
    ]);
    headsNamed(r);
  });

  it('a member who is still gone when the lobby`s PC is back gets the grace from zero, then is away, and the clocks start then', async () => {
    const r = await starLobby(['a', 'b'], { lobby: NO_DROP });
    const left: string[] = [];
    r.host.on('peerLeft', (p) => left.push(p));
    r.host.startMatch(['h', 'a', 'b']);
    await flush();
    r.host.setCutOff(true);
    await r.cut('a');
    await r.cut('b');
    // The lobby PC's own ball ends while it is cut off: the next player cannot be reached, and the game waits there.
    r.host.localBallEnd(10, 'nvram');
    await r.tick(10 * MIN);
    expect(r.host.state.paused).toBeNull();
    expect(r.host.state.currentGrant).toBeNull();
    expect(left).toEqual([]);
    r.host.setCutOff(false);
    await r.relink('b');
    // B is back; A is not. Inside the new grace A's grant waits; after it A is away and the game is paused for A.
    expect(r.host.state.currentGrant).toBeNull();
    expect(r.host.state.paused).toBeNull();
    await r.tick(4000);
    expect(left).toEqual(['a']);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    expect(r.lobby('b').away).toEqual(['a']);
    await r.tick(3 * MIN - 1);
    expect(r.host.state.players['a']?.status).toBe('playing');
    await r.tick(1);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.currentGrant?.grant.player).toBe('b');
  });

  it('step 7 (the review of PR 136): with a time to return named (`returnAllowMs`), a member who was away at the lobby PC`s return is away and paused for after the grace as ever, but neither clock counts against them until that time has passed: back at the latest moment their schedule allows, even after one failed ask, they have lost nothing', async () => {
    const ALLOW = 200_000;
    const r = await starLobby(['a', 'b'], { stances: { b: 'watch' }, lobby: { returnAllowMs: ALLOW, ...NO_DROP } });
    const left: string[] = [];
    const removed: string[] = [];
    const asked: string[] = [];
    r.host.on('peerLeft', (p) => left.push(p));
    r.host.on('memberRemoved', (p) => removed.push(p));
    r.host.on('awayQuestion', (q) => asked.push(q.player));
    r.host.startMatch(['a', 'h']);
    await flush();
    expect(r.host.state.currentGrant?.grant.player).toBe('a');
    // The lobby's PC is cut off for a minute; A (who is up) and B (who watches) lose their links with it.
    r.host.setCutOff(true);
    await r.cut('a');
    await r.cut('b');
    await r.tick(MIN);
    r.host.setCutOff(false);
    // The grace from zero, then both are away, and the game is paused for A at A's own turn: every panel says so.
    await r.tick(5000);
    expect(left.sort()).toEqual(['a', 'b']);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    expect(r.host.waitedFor()).toMatchObject({ player: 'a', asked: false });
    // 150 s after the return (the longest gap between two asks), plus an ask that failed and the engine's own 30 s
    // before the next: 189 s. Step 6's clock, from the end of the grace, would have 4 s of its 180 left here.
    await r.tick(189_000 - 5000);
    expect(r.host.state.players['a']?.status).toBe('playing');
    expect(removed).toEqual([]);
    expect(asked).toEqual([]);
    // Past the three minutes of both clocks, counted from the end of the grace: nothing was done to either.
    await r.tick(ALLOW - 189_000);
    expect(r.host.state.players['a']?.status).toBe('playing');
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    // A is back at that moment: the game goes on with A, who is still up (the pause was for A: A's own RESUME ends it).
    await r.relink('a');
    client(r, 'a').resume();
    await flush();
    expect(r.host.state.paused).toBeNull();
    expect(r.host.state.currentGrant?.grant.player).toBe('a');
    expect(r.host.waitedFor()).toBeNull();
    // A drops again, by itself this time: from here the turn clock is the three minutes it always was, in full.
    await r.cut('a');
    await r.tick(5000);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    await r.tick(3 * MIN - 1);
    expect(r.host.state.players['a']?.status).toBe('playing');
    await r.tick(1);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    // B never came back: the place went three minutes after the time to return had passed, not before.
    expect(removed).toEqual(['b']);
  });

  it('step 7 (the review of PR 136): a member who does not return at all is counted out when the time to return and then the clock have both passed, to the millisecond; the owner can play on without them at any time before', async () => {
    const ALLOW = 200_000;
    const r = await starLobby(['a', 'b'], { lobby: { returnAllowMs: ALLOW, ...NO_DROP } });
    r.host.startMatch(['a', 'h', 'b']);
    await flush();
    r.host.setCutOff(true);
    await r.cut('a');
    await r.cut('b');
    await r.tick(MIN);
    r.host.setCutOff(false);
    // (B's return takes a second of the clock in this rig.)
    await r.relink('b');
    await r.tick(4000);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    // The return was 5 s ago: what is left of the time to return, then three minutes.
    await r.tick(ALLOW - 5000 + 3 * MIN - 1);
    expect(r.host.state.players['a']?.status).toBe('playing');
    await r.tick(1);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.currentGrant?.grant.player).toBe('h');

    // The owner need not wait for any of it: Play on without them is there as soon as the game waits.
    const q = await starLobby(['a', 'b'], { lobby: { returnAllowMs: ALLOW, ...NO_DROP } });
    q.host.startMatch(['a', 'h', 'b']);
    await flush();
    q.host.setCutOff(true);
    await q.cut('a');
    await q.cut('b');
    q.host.setCutOff(false);
    await q.relink('b');
    await q.tick(5000);
    expect(q.host.playOnWithout('a')).toBe(true);
    expect(q.host.state.players['a']?.status).toBe('forfeit');
  });

  it('step 7 (the review of PR 138): the time to return is for members who were here when the lobby`s PC went away. One who was away by themselves before it gets none: their turn clock is the three minutes it was; and none for anybody when the caller says they cannot come back', async () => {
    const ALLOW = 200_000;
    const r = await starLobby(['a', 'b'], { lobby: { returnAllowMs: ALLOW, ...NO_DROP } });
    r.host.startMatch(['a', 'h', 'b']);
    await flush();
    // A, who is up, drops by itself; the game waits for A, and A's turn clock runs.
    await r.cut('a');
    await r.tick(5000);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    await r.tick(60_000);
    // Then the lobby's PC is cut off for half a minute and back. B was here when it went; A was not.
    r.host.setCutOff(true);
    await r.cut('b');
    await r.tick(30_000);
    r.host.setCutOff(false);
    // (B's return takes a second of the clock in this rig.)
    await r.relink('b');
    // A's clock starts from zero at the return (accepted), and is three minutes: not three minutes and the time to return.
    await r.tick(3 * MIN - 1000 - 1);
    expect(r.host.state.players['a']?.status).toBe('playing');
    await r.tick(1);
    expect(r.host.state.players['a']?.status).toBe('forfeit');

    // `returning: false`: the room the members came through is closed for good.
    const q = await starLobby(['a', 'b'], { lobby: { returnAllowMs: ALLOW, ...NO_DROP } });
    q.host.startMatch(['a', 'h', 'b']);
    await flush();
    q.host.setCutOff(true);
    await q.cut('a');
    await q.cut('b');
    await q.tick(10_000);
    q.host.setCutOff(false, { returning: false });
    await q.tick(5000);
    expect(q.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    await q.tick(3 * MIN - 1);
    expect(q.host.state.players['a']?.status).toBe('playing');
    await q.tick(1);
    expect(q.host.state.players['a']?.status).toBe('forfeit');
  });

  it('a member waits 20 minutes for the lobby`s PC, not thirty attempts; then the lobby is gone for it', async () => {
    const r = await starLobby(['a', 'b'], { stances: { b: 'watch' } });
    r.host.startMatch(['h', 'a']);
    await flush();
    const gaps: (number | null | undefined)[] = [];
    const left: number[] = [];
    client(r, 'a').on('reconnectFailed', (x) => {
      gaps.push(x.nextInMs);
      left.push(x.attemptsLeft);
    });
    await r.cut('a');
    await r.cut('b');
    for (let i = 0; i < 200; i++) await r.tick(1000);
    // Not thirty attempts and then nothing; and not one a second either: a second apart at first, then further
    // apart, half a minute at most. The count left is "some": a whole number a shell can pass on.
    expect(gaps.slice(0, 8)).toEqual([1000, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
    expect(gaps.length).toBeLessThan(20);
    expect(left.every((n) => Number.isSafeInteger(n) && n > 1000)).toBe(true);
    expect(r.events['a']).not.toContain('hostLost');
    for (let i = 0; i < 32; i++) await r.tick(30_000);
    expect(r.events['a']).not.toContain('hostLost');
    for (let i = 0; i < 4; i++) await r.tick(30_000);
    // A player of the game being played: the host is lost, and for this PC the lobby is closed. A watcher holds
    // the same log, and hears the same. Once, and nothing after it.
    expect(r.events['a']?.slice(-2)).toEqual(['hostLost', 'lobbyClosed']);
    expect(r.events['b']?.slice(-2)).toEqual(['hostLost', 'lobbyClosed']);
    expect(gaps.slice(-1)).toEqual([null]);
    expect(client(r, 'a').hostAway()).toBeNull();
    expect(client(r, 'a').matchEnded).toBe(true);
    const n = r.events['a']?.length;
    await r.tick(10 * MIN);
    expect(r.events['a']?.length).toBe(n);
    // With no match open it is `hostGone`.
    const q = await starLobby(['a'], { client: { reconnect: { delayMs: 1000, maxMs: 5000 } } });
    await q.cut('a');
    for (let i = 0; i < 12; i++) await q.tick(1000);
    expect(q.events['a']?.slice(-3)).toEqual(['peerLeft h', 'hostGone', 'lobbyClosed']);
    // The relay says the room is gone before the 20 minutes are up: the wait ends at once, cleanly.
    const w = await starLobby(['a']);
    await w.cut('a');
    await w.tick(5000);
    expect(client(w, 'a').hostAway()).not.toBeNull();
    expect(client(w, 'a').hostLeft('The lobby is closed: its PC left.')).toBe(true);
    expect(client(w, 'a').hostLeft('again')).toBe(false);
    expect(w.events['a']?.slice(-1)).toEqual(['lobbyClosed']);
    expect(client(w, 'a').hostAway()).toBeNull();
    const m = w.events['a']?.length;
    await w.tick(10 * MIN);
    expect(w.events['a']?.length).toBe(m);
  });
});

describe('A17 step 6: RECONNECT in every phase', () => {
  it('the match the member held was closed while it was away: the rest of its log, then the open one whole; a match closed before that one: `restart`', async () => {
    const r = await starLobby(['a', 'b'], { stances: { b: 'watch' }, lobby: { logPageSize: 3 } });
    r.host.start();
    await flush();
    await r.cut('b');
    await r.tick(5000);
    // While B is away: the game ends, the match is ended, a new one starts and a ball of it is played.
    await playGame(r);
    r.host.endMatch('next');
    r.host.start();
    await flush();
    r.host.localBallEnd(10, 'nvram');
    await flush();
    expect(client(r, 'b').state.matchId).toBe('JHDFEF-1');
    const from = r.frames.length;
    const at = r.events['b']?.length ?? 0;
    await r.mend('b');
    const ask = r.sent('b', 'h', from)[0];
    expect(ask?.type === 'RECONNECT' && [ask.matchId, ask.payload.match]).toEqual(['JHDFEF', 'JHDFEF-1']);
    // The match B holds is the one that was closed last: B is brought to its end (the entries B lacks, its RESULT,
    // its MATCH_END as everyone got it), and then sent the open one from entry 0.
    const got = r.sent('h', 'b', from);
    const ack = got[0];
    const closedLength = r.host.previousMatch()?.log.length ?? 0;
    expect(ack?.type === 'RECONNECT_ACK' && [ack.payload.accept, ack.payload.closed, ack.payload.restart, ack.payload.match, ack.payload.more, ack.payload.entries.length]).toEqual([true, true, undefined, 'JHDFEF-2', undefined, 3]);
    expect(closedLength).toBe(5);
    expect(got.map((m) => `${m.type}${m.type === 'MATCH_LOG' ? (m.payload.restart ? ' restart' : '') : ''} ${m.matchId}`).slice(1)).toEqual([
      'RESULT JHDFEF-1',
      'MATCH_END JHDFEF-1',
      'MATCH_LOG restart JHDFEF',
      'MATCH_LOG JHDFEF',
      'HELLO_ACK null',
    ]);
    expect(r.events['b']?.slice(at)).toEqual(['reconnected 3', 'matchEnded 1', 'ready JHDFEF-2', `caughtUp JHDFEF-2 ${r.host.log.length}`]);
    expect(r.results['b']?.map((x) => [x.result.matchId, x.logMatches, x.signatureValid])).toEqual([['JHDFEF-1', true, true]]);
    expect(client(r, 'b').previousMatch()?.matchId).toBe('JHDFEF-1');
    expect(client(r, 'b').previousMatch()?.log.head()).toEqual(r.host.previousMatch()?.log.head());
    expect(client(r, 'b').log.head()).toEqual(r.host.log.head());
    expect(client(r, 'b').holdsOpenLog).toBe(true);
    // None open on the return: back in the lobby, with nothing to be sent.
    await r.cut('b');
    await r.tick(5000);
    client(r, 'a').reportBallEnd(20, 'script');
    await flush();
    await flush();
    r.host.endMatch('done');
    await flush();
    const then = r.frames.length;
    await r.mend('b');
    // Closed with no other open: the same, and nothing follows but the lobby.
    expect(r.sent('h', 'b', then).map((m) => m.type)).toEqual(['RECONNECT_ACK', 'RESULT', 'MATCH_END', 'HELLO_ACK']);
    expect(r.events['b']?.slice(-2)).toEqual(['reconnected 1', 'matchEnded 1']);
    expect(client(r, 'b').state.phase).toBe('lobby');
    expect(r.lobby('b').match).toBeNull();
    // Two matches closed while it was away: the one it holds is not the last one closed. Its log is put away
    // (`restart`), and what it hears of that match's end is what it can know itself.
    await r.cut('b');
    await r.tick(5000);
    r.host.start();
    await flush();
    await playGame(r);
    r.host.endMatch('three');
    r.host.start();
    await flush();
    await playGame(r);
    r.host.endMatch('four');
    await flush();
    const later = r.frames.length;
    await r.mend('b');
    const plain = r.sent('h', 'b', later)[0];
    expect(plain?.type === 'RECONNECT_ACK' && [plain.payload.accept, plain.payload.restart, plain.payload.closed, plain.payload.match, plain.payload.logLength]).toEqual([true, true, undefined, null, 0]);
    expect(r.events['b']?.slice(-1)).toEqual(['reconnected 0']);
    expect(r.dropped['b']).toEqual([]);
    headsNamed(r);
  });

  it('a RECONNECT is good for one use: sent again as it was it is stale, in a new envelope its signature does not cover the new seq', async () => {
    const r = await starLobby(['a', 'b']);
    r.host.start();
    await flush();
    await r.cut('a');
    await r.mend('a');
    const old = r.frames.filter((f) => f.by === 'a').map((f) => JSON.parse(f.frame) as AnyMessage).find((m) => m.type === 'RECONNECT');
    if (!old || old.type !== 'RECONNECT') throw new Error('no RECONNECT recorded');
    const codes: string[] = [];
    r.host.on('reconnectRejected', (x) => codes.push(`${x.playerId} ${x.code}`));
    const left: string[] = [];
    r.host.on('peerLeft', (p) => left.push(p));
    const head = r.host.log.head();
    const from = r.frames.length;
    // The same frame, a second time.
    r.host.handle('a', old);
    // And its payload in a new envelope with a higher seq (and a later time): the signature is over the old seq.
    r.host.handle('a', { ...old, seq: old.seq + 1_000_000, ts: old.ts + 1 });
    // And one for another lobby's code, or naming somebody else.
    r.host.handle('a', { ...old, seq: old.seq + 2_000_000, matchId: 'OTHERS' });
    await flush();
    expect(codes).toEqual(['a stale_seq', 'a bad_signature', 'a bad_signature']);
    const answers = r.sent('h', 'a', from).filter((m) => m.type === 'RECONNECT_ACK');
    expect(answers.map((m) => m.type === 'RECONNECT_ACK' && [m.payload.accept, m.payload.code, m.payload.entries.length])).toEqual([
      [false, 'stale_seq', 0],
      [false, 'bad_signature', 0],
      [false, 'bad_signature', 0],
    ]);
    // A is where A was: in the lobby, on its link, in the game; nobody was told anything, nothing was paused.
    expect(left).toEqual([]);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    expect(r.lobby('b').away).toEqual([]);
    expect(r.host.state.paused).toBeNull();
    expect(r.host.log.head()).toEqual(head);
    expect(r.bus.isConnected('a')).toBe(true);
    r.host.localBallEnd(10, 'nvram');
    await flush();
    expect(client(r, 'a').myGrant?.player).toBe('a');
    // A's own next reconnect, with its own next seq, is taken.
    await r.cut('a');
    await r.mend('a');
    expect(r.events['a']?.slice(-1)).toEqual(['reconnected 0 quiet']);
    // Somebody who is not in the lobby: the place is not theirs.
    r.host.handle('zed', { ...old, from: 'zed', seq: 5, payload: { ...old.payload, player: 'zed' } });
    await flush();
    expect(codes.slice(-1)).toEqual(['zed unknown_player']);
    headsNamed(r);
  });

  it('a player comes back in the middle of a long game: the first page in the answer, the rest in MATCH_LOG, each naming its own head', async () => {
    const r = await starLobby(['a', 'b'], { balls: 4, lobby: { logPageSize: 2 } });
    r.host.startMatch(['h', 'a', 'b']);
    await flush();
    await r.cut('b');
    r.host.localBallEnd(10, 'nvram');
    await flush();
    client(r, 'a').reportBallEnd(20, 'script');
    await flush();
    const held = client(r, 'b').log.length;
    const from = r.frames.length;
    await r.mend('b');
    const got = r.sent('h', 'b', from);
    expect(got.map((m) => m.type)).toEqual(['RECONNECT_ACK', 'MATCH_LOG', 'HELLO_ACK', 'TURN_GRANT']);
    const ack = got[0];
    expect(ack?.type === 'RECONNECT_ACK' && [ack.payload.more, ack.payload.match, ack.payload.entries.length, ack.payload.logLength]).toEqual([true, 'JHDFEF-1', 2, held + 2]);
    const page = got[1];
    // Three entries were missed (the grant for B itself waited for B): two in the answer, one in the page.
    expect(page?.type === 'MATCH_LOG' && [page.payload.restart, page.payload.more, page.payload.entries.length, page.payload.logLength]).toEqual([false, false, 1, held + 3]);
    expect(r.events['b']?.slice(-2)).toEqual([`caughtUp JHDFEF-1 ${held + 3}`, 'reconnected 3 quiet']);
    expect(client(r, 'b').myGrant?.player).toBe('b');
    expect(client(r, 'b').log.head()).toEqual(r.host.log.head());
    expect(r.dropped['b']).toEqual([]);
    expect(r.events['b']?.filter((e) => e.startsWith('desync'))).toEqual([]);
    headsNamed(r);
  });

  it('a start, and a member who goes away during it', async () => {
    const r = await starLobby(['a', 'b'], { lobby: { countdownMs: 20_000 } });
    r.host.requestStart();
    await r.tick(1000);
    await r.cut('b');
    await r.tick(5000);
    // Away: taken out of the start; with two left it goes on.
    expect(r.lobby('a').start).toMatchObject({ players: ['h', 'a'], waitsFor: null });
    await r.tick(14_000);
    expect(r.host.state.playerOrder).toEqual(['h', 'a']);
    // A start that waits belongs to its asker: it is off when they are away.
    const q = await starLobby(['a', 'b']);
    client(q, 'b').updateParticipant({ ownGame: true });
    client(q, 'a').requestStart();
    await flush();
    expect(q.lobby('b').start).toMatchObject({ by: 'a', waitsFor: 'own_games' });
    await q.cut('a');
    await q.tick(5000);
    expect(q.lobby('b').start).toBeNull();
    expect(q.lobby('b').startOff).toBe('A is away: the start is off.');
  });
});

describe('A17 step 6, the review of 2026-11-25: what a member said, and what it missed', () => {
  it('a choice, a table and a game of one`s own said while the link was down are said again on the return', async () => {
    const r = await starLobby(['a', 'b'], { tables: { a: NO_TABLE } });
    expect(r.lobby('b').loading).toEqual(['a']);
    await r.cut('a');
    // All of this goes into a link that is down. The engine records each as said.
    expect(client(r, 'a').setStance('watch')).toBe(true);
    expect(client(r, 'a').updateParticipant({ game: TABLE, ballEndReady: true, rig: 'vr_headset', ownGame: true, noCopy: true })).toBe(true);
    await r.tick(2000);
    expect(r.host.stanceOf('a')).toBe('play');
    await r.mend('a');
    // Back inside the grace: the lobby's PC holds the row as the member last gave it.
    expect(r.events['a']?.slice(-1)).toEqual(['reconnected 0 quiet']);
    expect(r.host.stanceOf('a')).toBe('watch');
    const seen = r.lobby('b');
    expect(seen.stances?.find((s) => s.playerId === 'a')?.stance).toBe('watch');
    expect(seen.loading).toEqual([]);
    expect(seen.ownGame).toEqual(['a']);
    expect(seen.noCopy).toEqual(['a']);
    expect(seen.ballEndReady).toContainEqual({ playerId: 'a', ready: true });
    expect(seen.participants.find((p) => p.playerId === 'a')?.rig).toBe('vr_headset');
    // And what the member reads back from the lobby is what it holds itself.
    expect(r.lobby('a').stances?.find((s) => s.playerId === 'a')?.stance).toBe(client(r, 'a').stance);
    // A match that starts now is without A, who is set to Watch.
    r.host.requestStart();
    await r.tick(5000);
    expect(r.host.state.playerOrder).toEqual(['h', 'b']);
  });

  it('after a rejoin by HELLO the lobby`s PC holds `noCopy` and `ownGame` again', async () => {
    const r = await starLobby(['a', 'b']);
    client(r, 'a').updateParticipant({ noCopy: true, ownGame: true });
    await flush();
    expect(r.host.playSet()).toEqual(['h', 'b']);
    await r.cut('a');
    await r.tick(5000);
    await r.tick(3 * MIN);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'b']);
    await r.mend('a');
    expect(r.events['a']?.slice(-3)).toEqual(['reconnectRejected unknown_player', 'rejoining', 'joined']);
    // The new row was told what a HELLO does not carry.
    expect(r.lobby('b').noCopy).toEqual(['a']);
    expect(r.lobby('b').ownGame).toEqual(['a']);
    expect(r.host.playSet()).toEqual(['h', 'b']);
    // And the member can still take them back.
    expect(client(r, 'a').updateParticipant({ noCopy: false, ownGame: false })).toBe(true);
    await flush();
    expect(r.host.playSet()).toEqual(['h', 'b', 'a']);
  });

  it('a player who was away when the RESULT and MATCH_END went out gets that RESULT on the return', async () => {
    const r = await starLobby(['a', 'b']);
    r.host.startMatch(['b', 'a', 'h']);
    await flush();
    // B plays first, the best score, and then is away while the others finish and somebody ends the match.
    client(r, 'b').reportBallEnd(500, 'script');
    await flush();
    await r.cut('b');
    await r.tick(5000);
    client(r, 'a').reportBallEnd(20, 'script');
    await flush();
    r.host.localBallEnd(30, 'nvram');
    await flush();
    await flush();
    expect(r.host.resultOut).toBe(true);
    expect(client(r, 'a').requestEnd()).toBe(true);
    await flush();
    expect(r.results['a']?.map((x) => x.result.winner)).toEqual(['b']);
    expect(r.results['b']).toEqual([]);
    await r.mend('b');
    // The same tally on every PC: the winner sees the result, and the match's real end.
    expect(r.results['b']?.map((x) => [x.result.winner, x.logMatches, x.signatureValid])).toEqual([['b', true, true]]);
    expect(r.results['b']?.[0]?.result).toEqual(r.results['a']?.[0]?.result);
    expect(r.events['b']?.slice(-2)).toEqual(['reconnected 3', 'matchEnded 1']);
    expect(client(r, 'b').previousMatch()?.log.head()).toEqual(r.host.previousMatch()?.log.head());
    expect(client(r, 'b').state.phase).toBe('lobby');
    // Nothing was reported into the closed match, and nothing unlocked for it.
    expect(r.rejects).toEqual([]);
    expect(client(r, 'b').inputUnlocked).toBe(false);
    headsNamed(r);
  });

  it('a member inside the grace at End match for everyone hears `abandoned`', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2 });
    r.host.start();
    await flush();
    await playGame(r);
    r.host.requestStart();
    await r.tick(5000);
    expect(r.host.state.gameNumber).toBe(2);
    // B is up in game 2 after H's ball... H plays, then A holds the grant; B's link blinks.
    r.host.localBallEnd(10, 'nvram');
    await flush();
    await r.cut('b');
    await r.tick(1000);
    expect(r.host.endMatch('enough')).toBe(true);
    await flush();
    expect(r.events['a']?.slice(-1)).toEqual(['matchEnded 1 abandoned 2']);
    await r.mend('b');
    expect(r.events['b']?.slice(-2)).toEqual(['reconnected 0 quiet', 'matchEnded 1 abandoned 2']);
    // Game 2 has no result on any PC; game 1's is the tally, the same everywhere.
    for (const id of ['a', 'b']) expect(r.results[id]?.map((x) => x.result.game), id).toEqual([1]);
    expect(client(r, 'b').inputUnlocked).toBe(false);
    expect(r.rejects).toEqual([]);
  });

  it('a match that closes while a returning member is still being sent its log: the member is back, once', async () => {
    const r = await starLobby(['a', 'b'], { balls: 3, lobby: { logPageSize: 1, logPageGapMs: 200 } });
    r.host.startMatch(['h', 'a', 'b']);
    await flush();
    await r.cut('b');
    r.host.localBallEnd(10, 'nvram');
    await flush();
    client(r, 'a').reportBallEnd(20, 'script');
    await flush();
    await r.tick(5000);
    const at = r.events['b']?.length ?? 0;
    await r.relink('b');
    // The answer said `more`; the rest comes page by page, 200 ms apart. The match is ended before the last page.
    expect(client(r, 'b').holdsOpenLog).toBe(false);
    expect(r.events['b']?.slice(at).filter((e) => e.startsWith('reconnected'))).toEqual([]);
    r.host.endMatch('enough');
    await flush();
    // Back (it says so once, with what had reached it), and then the end of the match as everyone heard it.
    const after = r.events['b']?.slice(at).filter((e) => !e.startsWith('pause')) ?? [];
    expect(after).toHaveLength(2);
    expect(after[0]).toMatch(/^reconnected \d+$/);
    expect(after[1]).toBe('matchEnded 0 abandoned 1');
    expect(client(r, 'b').hostAway()).toBeNull();
    expect(client(r, 'b').holdsOpenLog).toBe(true);
    const n = r.events['b']?.length;
    await r.tick(60_000);
    expect(r.events['b']?.length).toBe(n);
    expect(r.lobby('b').match).toBeNull();
  });

  it('a page that does not chain: the member puts the log away, asks for the whole of it once, and ends on the host`s head', async () => {
    const r = await starLobby(['a'], { balls: 3 });
    r.host.start();
    await flush();
    r.host.localBallEnd(10, 'nvram');
    await flush();
    const c = await r.join('c');
    expect(c.log.head()).toEqual(r.host.log.head());
    const at = r.events['c']?.length ?? 0;
    // A page that cannot follow what C holds (a bug at the other end, a frame that went astray).
    const bad = r.host.session.build('MATCH_LOG', { match: 'JHDFEF-1', restart: true, entries: [{ ...(r.host.log.at(1) as object) } as never], logHash: r.host.log.head().hash, logLength: 1, more: false }, 'JHDFEF');
    r.host.session.transport.send('c', bad);
    await flush();
    expect(r.events['c']?.slice(at)).toEqual(['desync matchlog.entries', 'ready JHDFEF-1', `caughtUp JHDFEF-1 ${r.host.log.length}`, `reconnected ${r.host.log.length}`]);
    expect(c.holdsOpenLog).toBe(true);
    expect(c.log.head()).toEqual(r.host.log.head());
    // Once per match: a second page that does not chain is not answered with another ask.
    const frames = r.frames.filter((f) => f.by === 'c').length;
    r.host.session.transport.send('c', r.host.session.build('MATCH_LOG', { ...bad.payload }, 'JHDFEF'));
    await flush();
    expect(r.frames.filter((f) => f.by === 'c').length).toBe(frames);
    expect(c.holdsOpenLog).toBe(false);
  });
});

describe('A17 step 6, the review of 2026-11-25: leaving, coming back, and a lobby that is closed', () => {
  it('a member who leaves is out at once: the row goes, the start they were in is judged again, a fifth person can join', async () => {
    const r = await starLobby(['a', 'b', 'c']);
    const left: string[] = [];
    r.host.on('memberLeft', (p) => left.push(p));
    client(r, 'a').requestStart();
    await r.tick(1000);
    expect(r.lobby('b').start).toMatchObject({ players: ['a', 'h', 'b', 'c'] });
    expect(client(r, 'c').leave()).toBe(true);
    expect(client(r, 'c').leave()).toBe(false);
    await flush();
    expect(left).toEqual(['c']);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    expect(r.lobby('b').participants.map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    expect(r.lobby('b').away).toEqual([]);
    expect(r.lobby('b').start).toMatchObject({ players: ['a', 'h', 'b'], waitsFor: null });
    // The place is free at once.
    const e = await r.join('e');
    expect(e.refused).toBeNull();
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b', 'e']);
    // The one who left does not come back by itself when its link closes.
    await r.cut('c');
    await r.tick(60_000);
    expect(r.events['c']?.filter((x) => x.startsWith('reconnect') || x === 'rejoining')).toEqual([]);
    await r.tick(4000);
    expect(r.host.state.playerOrder).toEqual(['a', 'h', 'b']);
    // A player who leaves during a game gives it up first; the others carry on.
    expect(r.host.state.currentGrant?.grant.player).toBe('a');
    client(r, 'a').leave();
    await flush();
    expect(r.host.log.entries().slice(-2).map((x) => x.message?.type)).toEqual(['FORFEIT', 'TURN_GRANT']);
    expect(r.host.state.players['a']?.status).toBe('forfeit');
    expect(r.host.state.paused).toBeNull();
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'b', 'e']);
    await playGame(r);
    expect(r.results['b']?.[0]?.result.entries.map((x) => [x.playerId, x.status])).toEqual([
      ['a', 'forfeit'],
      ['h', 'finished'],
      ['b', 'finished'],
    ]);
    // The asker of a start leaves: the start is off, and everyone is told who.
    client(r, 'e').requestStart({ newMatch: true });
    await flush();
    expect(r.lobby('b').start).toMatchObject({ by: 'e' });
    client(r, 'e').leave();
    await flush();
    expect(r.lobby('b').start).toBeNull();
    expect(r.lobby('b').startOff).toBe('E left the lobby: the start is off.');
  });

  it('a member whose Castcade started again says HELLO afresh while its place is kept: taken as that member when the HELLO is signed with the row`s key', async () => {
    const r = await starLobby(['a', 'b'], { stances: { a: 'watch' } });
    // Every HELLO of a lobby's client is signed.
    const first = r.sent('a', 'h')[0];
    if (first?.type !== 'HELLO' || first.payload.proof === undefined) throw new Error('the HELLO carries no proof');
    r.host.startMatch(['h', 'b']);
    await flush();
    await r.cut('a');
    await r.tick(5000);
    expect(r.lobby('b').away).toEqual(['a']);
    const back: string[] = [];
    const refused: string[] = [];
    r.host.on('reconnected', (x) => back.push(`${x.playerId} ${x.entries}`));
    r.host.on('refused', (x) => refused.push(x.refuse.code));
    const keys = r.keys['a'];
    if (!keys) throw new Error('no keys');
    const hello = (seq: number, signer = keys, key = keys.publicKeyB64): AnyMessage =>
      buildMessage(
        'HELLO',
        { protocolVersion: PROTOCOL_VERSION, companionVersion: '0.2.51', throwdownCode: 'JHDFEF', participant: { playerId: 'a', displayName: 'A', publicKey: key, rig: 'vr_headset' }, game: TABLE, stance: 'play', proof: signCanonical(helloProofBody('JHDFEF', 'a', seq), signer.privateKey) },
        { matchId: null, seq, from: 'a', ts: r.clock.now() },
      );
    // Signed with another key, or with the right key for a counter that was already taken: refused, the row untouched.
    const other = generateKeys();
    r.host.handle('a', hello(9_000_000, other));
    r.host.handle('a', hello(9_000_001, other, other.publicKeyB64));
    r.host.handle('a', hello(1));
    await flush();
    expect(refused).toEqual(['duplicate_player', 'duplicate_player', 'duplicate_player']);
    expect(back).toEqual([]);
    expect(r.host.stanceOf('a')).toBe('watch');
    expect(r.lobby('b').away).toEqual(['a']);
    // The member's own: taken. The row is theirs, with what the new HELLO says; the open match's log follows.
    const from = r.frames.length;
    const own = hello(9_000_002);
    r.host.handle('a', own);
    await flush();
    expect(back).toEqual(['a 0']);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a', 'b']);
    expect(r.lobby('b').away).toEqual([]);
    expect(r.host.stanceOf('a')).toBe('play');
    expect(r.lobby('b').participants.find((p) => p.playerId === 'a')?.rig).toBe('vr_headset');
    expect(r.sent('h', 'a', from).map((m) => m.type)).toEqual(['HELLO_ACK', 'MATCH_LOG']);
    // The same frame a second time is not.
    r.host.handle('a', own);
    await flush();
    expect(refused.slice(-1)).toEqual(['duplicate_player']);
    expect(back).toEqual(['a 0']);
  });

  it('a counter that fell behind is no reason to stay out: `stale_seq` says where it stands, and the member comes back above it', async () => {
    const r = await starLobby(['a', 'b']);
    // The lobby's PC has taken a higher `seq` from A than A's engine will use next (a Castcade started again without its counter).
    const floor = 5_000_000_000_000;
    expect(r.host.session.checkSeq('a', floor)).toBe(true);
    await r.cut('a');
    await r.tick(5000);
    const from = r.frames.length;
    const at = r.events['a']?.length ?? 0;
    await r.mend('a');
    await r.tick(1000);
    const acks = r.sent('h', 'a', from).filter((m) => m.type === 'RECONNECT_ACK');
    expect(acks.map((m) => m.type === 'RECONNECT_ACK' && [m.payload.accept, m.payload.code, m.payload.seqAbove])).toEqual([
      [false, 'stale_seq', floor],
      [true, null, undefined],
    ]);
    expect(r.events['a']?.slice(at)).toEqual(['reconnectRejected stale_seq', 'reconnected 0 quiet']);
    expect(r.lobby('b').away).toEqual([]);
    // The counter moved forward only, on both sides; what A says next is taken.
    expect(r.host.session.lastSeqFrom('a')).toBeGreaterThan(floor);
    expect(client(r, 'a').setStance('watch')).toBe(true);
    await flush();
    expect(r.host.stanceOf('a')).toBe('watch');
    expect(r.rejects).toEqual([]);
  });

  it('a member who was away when the lobby closed is told so when it returns', async () => {
    const r = await starLobby(['a', 'b']);
    await r.cut('b');
    await r.tick(5000);
    r.host.closeLobby('good night');
    await flush();
    expect(r.events['a']?.slice(-1)).toEqual(['lobbyClosed']);
    expect(client(r, 'b').hostAway()).not.toBeNull();
    const closed: string[] = [];
    client(r, 'b').on('lobbyClosed', (x) => closed.push(x.reason));
    await r.mend('b');
    expect(closed).toEqual(['good night']);
    expect(client(r, 'b').hostAway()).toBeNull();
    expect(client(r, 'b').matchEnded).toBe(true);
    const n = r.events['b']?.length;
    await r.tick(21 * MIN);
    expect(r.events['b']?.length).toBe(n);
  });
});

describe('A17 step 6, the review of 2026-11-25: the clocks, and the lobby`s PC cut off', () => {
  it('the lobby`s PC cut off for 4 s during a member`s ball: nobody is paused at second 5, and nobody at second 8 when the member is back by then', async () => {
    const r = await starLobby(['a', 'b'], { stances: { b: 'watch' } });
    const left: string[] = [];
    const own: (readonly string[])[] = [];
    r.host.on('peerLeft', (p) => left.push(p));
    r.host.on('lobby', (ack) => own.push(ack.away ?? []));
    r.host.startMatch(['a', 'h']);
    await flush();
    r.host.setCutOff(true);
    await r.cut('a');
    await r.cut('b');
    await r.tick(4000);
    r.host.setCutOff(false);
    // Second 5: the members' first grace would have ended here. It was held, and began again at second 4.
    await r.tick(1000);
    expect(left).toEqual([]);
    expect(r.host.state.paused).toBeNull();
    expect(own.every((away) => away.length === 0)).toBe(true);
    await r.relink('a');
    await r.relink('b');
    // Second 8 and after: both are back; nobody was told anything, and nothing is paused.
    await r.tick(10_000);
    expect(left).toEqual([]);
    expect(r.host.state.paused).toBeNull();
    expect(r.host.log.entries().filter((e) => e.message?.type === 'PAUSE')).toEqual([]);
    expect(own.every((away) => away.length === 0)).toBe(true);
    expect(r.lobby('b').away).toEqual([]);
    // A member that is not back when the new grace is over is away then, counted from the return of the lobby's PC.
    r.host.setCutOff(true);
    await r.cut('b');
    await r.tick(60_000);
    r.host.setCutOff(false);
    await r.tick(4999);
    expect(left).toEqual([]);
    await r.tick(1);
    expect(left).toEqual(['b']);
  });

  it('a game that ends while the lobby`s PC is cut off waits for the signatures it would have waited for; no timeout runs against a player meanwhile', async () => {
    const r = await starLobby(['a'], { balls: 1 });
    r.host.startMatch(['a', 'h']);
    await flush();
    client(r, 'a').reportBallEnd(10, 'script');
    await flush();
    // The lobby PC's own ball is the last of the game, and it ends while the relay is away.
    r.host.setCutOff(true);
    await r.cut('a');
    r.host.localBallEnd(20, 'nvram');
    await flush();
    expect(r.host.state.phase).toBe('ended');
    // Not at once with nobody's signature, and not after the ten seconds of the log-sign wait either.
    await r.tick(5 * MIN);
    expect(r.host.resultOut).toBe(false);
    r.host.setCutOff(false);
    await r.relink('a');
    await flush();
    expect(r.host.resultOut).toBe(true);
    expect(r.results['a']?.map((x) => [x.result.signatures.map((s) => s.playerId), x.logMatches])).toEqual([[['a'], true]]);
    // The ball-end timeout (20 minutes) does not run against a player the lobby's PC cannot hear.
    const q = await starLobby(['a']);
    q.host.startMatch(['a', 'h']);
    await flush();
    await q.tick(15 * MIN);
    q.host.setCutOff(true);
    await q.cut('a');
    await q.tick(10 * MIN);
    // (Twenty-five minutes since the grant by now.)
    expect(q.host.state.paused).toBeNull();
    q.host.setCutOff(false);
    await q.relink('a');
    // From zero when it is back: not after the five minutes that were left, but after twenty.
    await q.tick(19 * MIN);
    expect(q.host.state.paused).toBeNull();
    await q.tick(MIN);
    expect(q.host.state.paused).toEqual({ reason: 'ball_end_timeout', player: 'a' });
  });

  it('End their ball passes the turn at the score the shell gives; a question that is no longer open says so', async () => {
    const r = await starLobby(['a', 'b'], { balls: 2, stances: { b: 'watch' }, lobby: { stillSeen: () => true } });
    const asked: string[] = [];
    r.host.on('awayQuestion', (x) => asked.push(`asked ${x.player}`));
    r.host.on('awayQuestionOff', (x) => asked.push(`off ${x.player}`));
    r.host.startMatch(['a', 'h']);
    await flush();
    client(r, 'a').reportState({ ballNumber: 1, score: 123_456, ballInPlay: true, tilt: false });
    await flush();
    await r.cut('a');
    await r.tick(5000);
    await r.tick(3 * MIN);
    expect(asked).toEqual(['asked a']);
    // The score as it stands is the shell's to give (it has A's last STATE); without it the pass would be at 0.
    expect(r.host.answerAway('a', 'end_ball', 123_456)).toBe(true);
    await flush();
    const pass = r.host.log.entries().find((e) => e.message?.type === 'TURN_PASS')?.message;
    expect(pass?.type === 'TURN_PASS' && [pass.payload.player, pass.payload.score]).toEqual(['a', 123_456]);
    expect(r.host.state.players['a']).toMatchObject({ score: 123_456, ballsPlayed: 1 });
    // An answer is not a question going stale.
    expect(asked).toEqual(['asked a']);
    // Asked again at A's next turn (A is still seen, but holds no grant: forfeited by the clock)... so make A up again.
    r.host.localBallEnd(10, 'nvram');
    await flush();
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    // A comes back while nobody has been asked: nothing to withdraw.
    await r.mend('a');
    client(r, 'a').resume();
    await flush();
    expect(client(r, 'a').myGrant?.ballNumber).toBe(2);
    expect(asked).toEqual(['asked a']);
    // Up, away, asked about; and then back before the owner answers: the question is withdrawn.
    await r.cut('a');
    await r.tick(5000);
    await r.tick(3 * MIN);
    expect(asked).toEqual(['asked a', 'asked a']);
    expect(r.host.waitedFor()).toMatchObject({ player: 'a', asked: true });
    await r.mend('a');
    client(r, 'a').resume();
    await flush();
    expect(asked).toEqual(['asked a', 'asked a', 'off a']);
    expect(r.host.waitedFor()).toBeNull();
    expect(r.host.answerAway('a', 'play_on')).toBe(false);
    expect(r.host.state.players['a']?.status).toBe('playing');
  });

  it('the place clock took a finished player`s row: that game`s RESULT does not wait for their signature', async () => {
    const r = await starLobby(['a', 'b']);
    r.host.startMatch(['b', 'a', 'h']);
    await flush();
    client(r, 'b').reportBallEnd(500, 'script');
    await flush();
    // B's game is over; B drops, and the place runs out while A takes a long ball.
    await r.cut('b');
    await r.tick(5000);
    await r.tick(3 * MIN);
    expect(r.host.members().map((p) => p.playerId)).toEqual(['h', 'a']);
    client(r, 'a').reportBallEnd(20, 'script');
    await flush();
    r.host.localBallEnd(30, 'nvram');
    await flush();
    await flush();
    // At once: not after the ten seconds the lobby's PC waits for a signature that can still come.
    expect(r.host.resultOut).toBe(true);
    expect(r.results['a']?.[0]?.result.signatures.map((s) => s.playerId)).toEqual(['a']);
    expect(r.results['a']?.[0]?.result.winner).toBe('b');
  });

  it('the final review (finding 3): a Resume is refused while the game waits for a member who is away: nothing is logged, the grant of a player who is up and away stays theirs, and the question about them is still asked', async () => {
    // A: a waiting player is away at their own turn. A press of Resume changed nothing and logged RESUME, PAUSE each time.
    const r = await starLobby(['a', 'b'], { lobby: NO_DROP });
    r.host.startMatch(['h', 'b', 'a']);
    await flush();
    await r.cut('b');
    await r.tick(5000);
    r.host.localBallEnd(10, 'nvram');
    await r.tick(MIN);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'b' });
    const before = logged(r).length;
    expect(r.host.resumeBlocker()).toBe('B is away: the game goes on when they are back, or with Play on without B');
    expect(r.host.resume()).toBe(false);
    expect(r.host.resume()).toBe(false);
    expect(logged(r).length).toBe(before);
    // Another member's RESUME for it is refused with the same sentence, and logged nowhere.
    client(r, 'a').resume();
    await flush();
    expect(r.said['a']?.at(-1)).toBe('B is away: the game goes on when they are back, or with Play on without B');
    expect(logged(r).length).toBe(before);
    expect(r.host.state.paused).toEqual({ reason: 'disconnect', player: 'b' });
    // The player who is waited for comes back: their own RESUME is taken, as ever.
    await r.mend('b');
    expect(r.host.resumeBlocker()).toBeNull();
    client(r, 'b').resume();
    await flush();
    expect(client(r, 'b').myGrant).toMatchObject({ player: 'b', ballNumber: 1 });

    // B: the player who is up is away and still seen playing. A press of Resume withdrew their grant, and the clock
    // then counted them out with no question (`[RESUME, PAUSE, FORFEIT, RESUME, TURN_GRANT]`).
    const q = await starLobby(['a', 'b'], { balls: 2, stances: { b: 'watch' }, lobby: { stillSeen: (p: PlayerId) => p === 'a' } });
    const asked: PlayerId[] = [];
    q.host.on('awayQuestion', (x) => asked.push(x.player));
    q.host.startMatch(['a', 'h']);
    await flush();
    await q.cut('a');
    await q.tick(5000);
    expect(q.host.state.paused).toEqual({ reason: 'disconnect', player: 'a' });
    const grant = q.host.state.currentGrant?.grant.grantSeq;
    expect(grant).toBeDefined();
    const logBefore = logged(q).length;
    expect(q.host.resume()).toBe(false);
    expect(logged(q).length).toBe(logBefore);
    expect(q.host.state.currentGrant?.grant.grantSeq).toBe(grant);
    expect(q.host.passTurnBlocker()).toBeNull();
    await q.tick(3 * MIN);
    expect(asked).toEqual(['a']);
    expect(q.host.state.players['a']?.status).toBe('playing');
    expect(logged(q)).not.toContain('FORFEIT');
    // The owner's answers still work, and they are what ends the wait: End their ball resumes by itself.
    expect(q.host.answerAway('a', 'end_ball')).toBe(true);
    await flush();
    expect(logged(q).slice(-3)).toEqual(['TURN_PASS', 'RESUME', 'TURN_GRANT']);
    // A pause that a press can end keeps its Resume: one that the lobby's PC asked for.
    q.host.pause('requested', null);
    await flush();
    expect(q.host.resumeBlocker()).toBeNull();
    expect(q.host.resume()).toBe(true);
    expect(q.host.state.paused).toBeNull();
  });
});
