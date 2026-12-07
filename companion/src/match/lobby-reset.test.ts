/**
 * A19 (2026-12-07, the owner: "What happens in the lobby stays in the lobby until a match begins"): a start that would
 * wait for a warm-up game on a player's table asks that table back to its start (`start.resetting`) when its PC said it
 * can (`canReset`); the starter from the table keeps their game; one limit for the start, after which the start waits
 * for that game to end as before (`start.notReset`). The lobby's PC side; the controller's is in controller-reset.test.ts.
 */
import { describe, expect, it } from 'vitest';
import type { PayloadOf } from '@castcade/protocol';
import type { ClientMatch } from './client.js';
import { countDown, flush, starLobby, type StarRig } from './lobby.test-support.js';
import { DEFAULT_RESET_LIMIT_MS } from './host.js';

const start = (r: StarRig, id = 'a'): PayloadOf<'HELLO_ACK'>['start'] => r.lobby(id).start;
const client = (r: StarRig, id: string): ClientMatch => r.clients[id] as ClientMatch;

describe('A19: warm-up games at a match start', () => {
  it('no warm-up game: nothing is reset, and the start says nothing of resets', async () => {
    const r = await starLobby(['a', 'b']);
    for (const id of ['a', 'b']) client(r, id).updateParticipant({ canReset: true });
    r.host.updateLocal({ canReset: true });
    await flush();
    client(r, 'a').requestStart();
    await flush();
    expect(start(r)).toEqual({ by: 'a', players: ['a', 'h', 'b'], newMatch: true, waitsFor: null, waitsOn: [], leftMs: 5000 });
    await countDown(r);
    expect(r.host.state.playerOrder).toEqual(['a', 'h', 'b']);
  });

  it('one warm-up game on a PC that can reset: its table is asked back, and the start goes once that game is gone', async () => {
    const r = await starLobby(['a', 'b']);
    client(r, 'b').updateParticipant({ canReset: true, ownGame: true });
    await flush();
    client(r, 'a').requestStart();
    await flush();
    expect(start(r)).toEqual({ by: 'a', players: ['a', 'h', 'b'], newMatch: true, waitsFor: 'own_games', waitsOn: ['b'], resetting: ['b'], leftMs: DEFAULT_RESET_LIMIT_MS });
    expect(start(r, 'b')).toMatchObject({ resetting: ['b'] });
    // B's PC ended the game (posted nowhere) and the table is at its start: it says its game is over.
    await r.tick(2000);
    client(r, 'b').updateParticipant({ ownGame: false });
    await flush();
    expect(start(r)).toEqual({ by: 'a', players: ['a', 'h', 'b'], newMatch: true, waitsFor: null, waitsOn: [], leftMs: 5000 });
    await countDown(r);
    expect(r.host.state.phase).toBe('running');
    expect(r.host.state.playerOrder).toEqual(['a', 'h', 'b']);
    // The first turn is A's, as at any start: nobody's table was started for them.
    expect(client(r, 'a').myGrant).toMatchObject({ player: 'a', ballNumber: 1 });
  });

  it('two warm-up games: both are asked at once, under one limit; a PC that cannot reset is waited for as before', async () => {
    const r = await starLobby(['a', 'b', 'c']);
    client(r, 'a').updateParticipant({ canReset: true, ownGame: true });
    client(r, 'b').updateParticipant({ canReset: true, ownGame: true });
    // C's PC is an older Castcade (it never says canReset): its game is waited for.
    client(r, 'c').updateParticipant({ ownGame: true });
    await flush();
    r.host.requestStart();
    await flush();
    expect(start(r)).toMatchObject({ by: 'h', waitsFor: 'own_games', waitsOn: ['a', 'b', 'c'], resetting: ['a', 'b'], leftMs: DEFAULT_RESET_LIMIT_MS });
    expect(start(r)?.notReset).toBeUndefined();
    await r.tick(1500);
    client(r, 'a').updateParticipant({ ownGame: false });
    await flush();
    // The limit counts from the first ask, not from each answer.
    expect(start(r)).toMatchObject({ waitsOn: ['b', 'c'], resetting: ['b'], leftMs: DEFAULT_RESET_LIMIT_MS - 1500 });
    client(r, 'b').updateParticipant({ ownGame: false });
    await flush();
    expect(start(r)).toMatchObject({ waitsFor: 'own_games', waitsOn: ['c'], leftMs: null });
    expect(start(r)?.resetting).toBeUndefined();
    client(r, 'c').updateParticipant({ ownGame: false });
    await flush();
    expect(start(r)).toMatchObject({ waitsFor: null, leftMs: 5000 });
    await countDown(r);
    expect(r.host.state.phase).toBe('running');
  });

  it('the starter from the table keeps their game: it is the match`s first, never reset', async () => {
    const r = await starLobby(['a', 'b']);
    r.host.updateLocal({ canReset: true, ownGame: true });
    client(r, 'b').updateParticipant({ canReset: true, ownGame: true });
    await flush();
    expect(r.host.requestStart({ fromTable: true })).toBeNull();
    await flush();
    expect(start(r)).toMatchObject({ by: 'h', waitsFor: 'own_games', waitsOn: ['b'], resetting: ['b'] });
    client(r, 'b').updateParticipant({ ownGame: false });
    await flush();
    expect(start(r)?.resetting).toBeUndefined();
    await countDown(r);
    expect(r.host.state.playerOrder).toEqual(['h', 'a', 'b']);
    expect(r.host.state.currentGrant?.grant.player).toBe('h');
  });

  it('a PC that cannot reset in time: at the limit it is not asked any more, and the start waits for its game as before', async () => {
    const r = await starLobby(['a', 'b'], { lobby: { resetLimitMs: 10_000 } });
    client(r, 'b').updateParticipant({ canReset: true, ownGame: true });
    await flush();
    client(r, 'a').requestStart();
    await flush();
    expect(start(r)).toMatchObject({ waitsFor: 'own_games', waitsOn: ['b'], resetting: ['b'], leftMs: 10_000 });
    await r.tick(9_999);
    expect(start(r)).toMatchObject({ resetting: ['b'] });
    await r.tick(1);
    expect(start(r)).toMatchObject({ waitsFor: 'own_games', waitsOn: ['b'], notReset: ['b'], leftMs: null });
    expect(start(r)?.resetting).toBeUndefined();
    // Never asked again in this start, even if its PC says it can.
    client(r, 'b').updateParticipant({ canReset: false });
    await flush();
    client(r, 'b').updateParticipant({ canReset: true });
    await flush();
    expect(start(r)?.resetting).toBeUndefined();
    // Its game ends (the player drained the ball): the start goes, as before A19.
    client(r, 'b').updateParticipant({ ownGame: false });
    await flush();
    expect(start(r)).toMatchObject({ waitsFor: null, leftMs: 5000 });
    expect(start(r)?.notReset).toBeUndefined();
    await countDown(r);
    expect(r.host.state.phase).toBe('running');
  });

  it('a PC that says it cannot after all (its reset failed) is named in notReset, and the start waits for its game', async () => {
    const r = await starLobby(['a', 'b']);
    client(r, 'b').updateParticipant({ canReset: true, ownGame: true });
    await flush();
    client(r, 'a').requestStart();
    await flush();
    expect(start(r)).toMatchObject({ resetting: ['b'] });
    client(r, 'b').updateParticipant({ canReset: false });
    await flush();
    expect(start(r)).toMatchObject({ waitsFor: 'own_games', waitsOn: ['b'], notReset: ['b'], leftMs: null });
    // The limit that was set changes nothing any more.
    await r.tick(DEFAULT_RESET_LIMIT_MS);
    expect(start(r)).toMatchObject({ waitsFor: 'own_games', notReset: ['b'] });
  });

  it('a start that is cancelled leaves no reset behind: the next start asks afresh', async () => {
    const r = await starLobby(['a', 'b'], { lobby: { resetLimitMs: 10_000 } });
    client(r, 'b').updateParticipant({ canReset: true, ownGame: true });
    await flush();
    client(r, 'a').requestStart();
    await r.tick(10_000);
    expect(start(r)).toMatchObject({ notReset: ['b'] });
    r.host.cancelStart();
    await flush();
    expect(start(r)).toBeNull();
    client(r, 'a').requestStart();
    await flush();
    expect(start(r)).toMatchObject({ resetting: ['b'], leftMs: 10_000 });
  });
});
