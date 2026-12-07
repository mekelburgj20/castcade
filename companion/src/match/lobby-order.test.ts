/**
 * A17.17 (2026-12-06, the owner after the three-player night: "We need a way to determine the player order before
 * starting a match. We should be able to assign who goes first, second, etc by reordering the players ... up arrow or
 * down arrow"): the lobby's order of play, held by the lobby's PC and said to every member in HELLO_ACK `order`.
 * Anyone moves anyone (PARTICIPANT_UPDATE `orderMove`); from the first move on every start follows it, whoever
 * asked; until then the rule before it stands (the asker first). Names are the ids in capitals
 * (`lobby.test-support.ts`).
 */
import { describe, expect, it } from 'vitest';
import type { PayloadOf } from '@castcade/protocol';
import type { ClientMatch } from './client.js';
import { countDown, flush, playGame, starLobby, type StarRig } from './lobby.test-support.js';

const start = (r: StarRig, id = 'a'): PayloadOf<'HELLO_ACK'>['start'] => r.lobby(id).start;
const client = (r: StarRig, id: string): ClientMatch => r.clients[id] as ClientMatch;
const order = (r: StarRig, id = 'a'): PayloadOf<'HELLO_ACK'>['order'] => r.lobby(id).order;

describe('A17.17: the order of play', () => {
  it('until somebody sets it, whoever asks goes first, then the others as the order has them (the rule before A17.17); every member is told the order and that nobody set it', async () => {
    const r = await starLobby(['a', 'b']);
    for (const id of ['a', 'b']) expect(order(r, id)).toEqual({ ids: ['h', 'a', 'b'], fixed: false });
    expect(r.host.orderIsFixed).toBe(false);
    expect(client(r, 'b').requestStart()).toBe(true);
    await flush();
    expect(start(r)).toMatchObject({ by: 'b', players: ['b', 'h', 'a'] });
    await countDown(r);
    await playGame(r);
    // Between games the order goes by the game just played; the next asker goes first again.
    expect(order(r)).toEqual({ ids: ['b', 'h', 'a'], fixed: false });
    expect(client(r, 'a').requestStart()).toBe(true);
    await flush();
    expect(start(r, 'b')).toMatchObject({ by: 'a', players: ['a', 'b', 'h'], newMatch: false });
  });

  it('a member moves somebody else: every PC hears the order, fixed; the starter is its first; a start asked by anyone follows it, and so does MATCH_READY', async () => {
    const r = await starLobby(['a', 'b']);
    const moved: string[] = [];
    r.host.on('orderChanged', (o) => moved.push(`${o.by}: ${o.order.join(' ')}`));
    // A puts B before H: B goes first.
    expect(client(r, 'a').moveInOrder('b', 'h')).toBe(true);
    await flush();
    for (const id of ['a', 'b']) expect(order(r, id)).toEqual({ ids: ['b', 'h', 'a'], fixed: true });
    expect(r.host.order()).toEqual(['b', 'h', 'a']);
    expect(moved).toEqual(['a: b h a']);
    expect(r.lobby('a').starter).toBe('b');
    expect(r.said['a']).toEqual([]);
    // A asks: A is not put first; the order holds.
    expect(client(r, 'a').requestStart()).toBe(true);
    await flush();
    expect(start(r, 'b')).toMatchObject({ by: 'a', players: ['b', 'h', 'a'], newMatch: true });
    await countDown(r);
    expect(r.host.state.playerOrder).toEqual(['b', 'h', 'a']);
    expect(r.host.state.currentGrant?.grant.player).toBe('b');
    // The lobby's PC moves somebody too, during the game: it counts from the next start, and the game goes on as it began.
    expect(r.host.moveInOrder('a', 'b')).toBeNull();
    await flush();
    expect(order(r, 'b')).toEqual({ ids: ['a', 'b', 'h'], fixed: true });
    expect(r.host.state.playerOrder).toEqual(['b', 'h', 'a']);
    await playGame(r);
    // The next game, asked for by H: in the order as it is now, A first, and A is the starter.
    expect(r.lobby('b').starter).toBe('a');
    expect(r.host.requestStart()).toBeNull();
    await flush();
    expect(start(r, 'b')).toMatchObject({ by: 'h', players: ['a', 'b', 'h'], newMatch: false });
    await countDown(r);
    expect(r.host.state.playerOrder).toEqual(['a', 'b', 'h']);
    expect(r.host.state.gameNumber).toBe(2);
  });

  it('once set, the starter starts from their own table and goes first; anybody else`s table is never a request', async () => {
    const r = await starLobby(['a', 'b']);
    r.host.moveInOrder('b', 'h');
    await flush();
    client(r, 'a').requestStart({ fromTable: true });
    await flush();
    expect(r.said['a']).toEqual(['Only B starts a match from the table. To start it yourself, use Start in the menu.']);
    expect(start(r)).toBeNull();
    client(r, 'b').requestStart({ fromTable: true });
    await flush();
    expect(start(r)).toMatchObject({ by: 'b', players: ['b', 'h', 'a'], waitsFor: null });
  });

  it('no change while a start is announced (the sentence is said to who asked); a move to where the player is already changes nothing and fixes nothing; nobody outside the lobby is moved', async () => {
    const r = await starLobby(['a', 'b']);
    expect(r.host.moveInOrder('h', 'a')).toBeNull();
    expect(r.host.orderIsFixed).toBe(false);
    expect(r.host.moveInOrder('zz', 'h')).toBe('That player is not in the lobby any more.');
    expect(r.host.moveInOrder('a', 'zz')).toBe('That player is not in the lobby any more.');
    client(r, 'b').requestStart();
    await flush();
    client(r, 'a').moveInOrder('b', 'h');
    await flush();
    expect(r.said['a']).toEqual(['A match is starting: cancel the start to change the order.']);
    expect(order(r)).toEqual({ ids: ['h', 'a', 'b'], fixed: false });
    expect(start(r)).toMatchObject({ players: ['b', 'h', 'a'] });
    // Cancelled: the order can be changed again.
    client(r, 'a').cancelStart();
    await flush();
    client(r, 'a').moveInOrder('b', 'h');
    await flush();
    expect(order(r)).toEqual({ ids: ['b', 'h', 'a'], fixed: true });
  });

  it('a watcher keeps their place and plays there once set to Play; a newcomer comes last; a member who leaves is out of the order', async () => {
    const r = await starLobby(['a', 'b'], { stances: { a: 'watch' } });
    r.host.moveInOrder('a', 'h');
    await flush();
    expect(order(r, 'b')).toEqual({ ids: ['a', 'h', 'b'], fixed: true });
    // A watches: the start is H and B, in the order.
    client(r, 'b').requestStart();
    await flush();
    expect(start(r, 'b')).toMatchObject({ players: ['h', 'b'] });
    client(r, 'b').cancelStart();
    await flush();
    client(r, 'a').setStance('play');
    await flush();
    client(r, 'b').requestStart();
    await flush();
    expect(start(r, 'b')).toMatchObject({ players: ['a', 'h', 'b'] });
    client(r, 'b').cancelStart();
    await flush();
    // C joins: last.
    await r.join('c');
    expect(order(r, 'c')).toEqual({ ids: ['a', 'h', 'b', 'c'], fixed: true });
    // A leaves: out of the order. (A PC that comes back after a leave is a newcomer: last, as C was.)
    client(r, 'a').leave();
    await flush();
    expect(order(r, 'b')).toEqual({ ids: ['h', 'b', 'c'], fixed: true });
    expect(r.host.savedLobby().order).toEqual(['h', 'b', 'c']);
  });

  it('the lobby saves the order once it is set, and only then', async () => {
    const r = await starLobby(['a', 'b']);
    expect(r.host.savedLobby()).not.toHaveProperty('order');
    r.host.moveInOrder('b', 'h');
    expect(r.host.savedLobby().order).toEqual(['b', 'h', 'a']);
  });
});
