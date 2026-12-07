/**
 * The review of PR 144: what the Match tab itself decides about what a person reads (the rest is the controller's and
 * is held by the story tests): the row of the game's own presses, the lobby's invite (collapsed once somebody has
 * joined, open while alone, its region always there for `aria-controls`), and "starts from the table" only while the
 * lobby has a table. Drawn with React's server renderer: no window needed.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { hasControls, LobbyInvite, LobbyOrder, memberWords, ordinal } from './Match.js';

type Lobby = NonNullable<MatchStatus['lobby']>;
type Member = Lobby['members'][number];

const member = (id: string, o: Partial<Member> = {}): Member => ({ id, name: id[0]!.toUpperCase() + id.slice(1), rig: 'vr_headset', stance: 'play', opener: false, me: false, starter: false, inMatch: false, flags: [], awaySince: null, ...o });

/** A Match status in a lobby, with what a case needs (the rest empty). */
function status(o: { lobby?: Partial<Lobby>; st?: Partial<MatchStatus> } = {}): MatchStatus {
  const lobby = {
    stance: 'play',
    starter: 'owner',
    members: [member('owner', { opener: true, me: true, starter: true })],
    match: null,
    table: { name: 'Monster Bash (Williams 1998)', pickedBy: 'owner', pickedByName: 'Owner', off: null, endsMatch: false, changing: false },
    order: { players: [], off: null, kept: true, fixed: false },
    start: null,
    startButton: { label: 'Start match', line: '', off: null },
    tabLine: null,
    newMatch: null,
    gameKey: '',
    startWithout: null,
    end: null,
    giveUp: false,
    hostAway: null,
    over: false,
    lastMatch: null,
    waitedFor: null,
    awayQuestion: null,
    ...o.lobby,
  } as unknown as Lobby;
  return { role: 'host', phase: 'lobby', transfer: null, canResume: false, pass: null, endBall: null, invite: 'JHDFEF', via: 'relay', relayNote: null, lastError: null, directInvite: null, portMapping: null, ipSource: null, port: 27401, hostId: 'owner', participants: [], lobby, ...o.st } as unknown as MatchStatus;
}

describe('the row of the game`s own presses (hasControls)', () => {
  it('is not drawn in a lobby with nothing to press (it stood empty, a band of space)', () => {
    expect(hasControls(status())).toBe(false);
    expect(hasControls(status({ st: { role: 'client' } }))).toBe(false);
  });

  it('is drawn for each of its six buttons, by that button`s own condition', () => {
    expect(hasControls(status({ st: { phase: 'paused', canResume: true } }))).toBe(true);
    expect(hasControls(status({ st: { phase: 'paused', canResume: true, transfer: { reason: 'host_left', proposer: 'x', newHost: null } as never } }))).toBe(false);
    expect(hasControls(status({ st: { role: 'client', phase: 'paused', canResume: true } }))).toBe(false);
    expect(hasControls(status({ st: { phase: 'playing', pass: { name: 'Krobs', ball: 1, score: 10 } as never } }))).toBe(true);
    expect(hasControls(status({ st: { role: 'client', phase: 'playing', endBall: { score: 10 } as never } }))).toBe(true);
    expect(hasControls(status({ st: { phase: 'lobby', endBall: { score: 10 } as never } }))).toBe(false);
    expect(hasControls(status({ lobby: { giveUp: true } }))).toBe(true);
    expect(hasControls(status({ lobby: { end: 'match' } }))).toBe(true);
    expect(hasControls(status({ lobby: { end: 'everyone' } }))).toBe(true);
  });
});

describe('the lobby`s invite (LobbyInvite)', () => {
  const one = { link: 'https://arcaid.app/castcade/join/JHDFEF', message: 'Castcade lobby: https://arcaid.app/castcade/join/JHDFEF' } as unknown as OneStepStatus;
  const draw = (members: number): string =>
    renderToStaticMarkup(createElement(LobbyInvite, { bridge: {} as CastcadeBridge, st: status({ lobby: { members: ['owner', 'krobs', 'chuck', 'dana'].slice(0, members).map((id) => member(id)) } }), one }));

  it('is open while the lobby`s PC is alone: the link and how to send it are in sight', () => {
    const html = draw(1);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toMatch(/<div id="lobby-invite-more" class="cc-stack">/);
    expect(html).toContain('Send the code or the link');
  });

  it('is its Copy buttons once somebody has joined; what opens is still there, hidden, so the toggle`s aria-controls names it', () => {
    const html = draw(2);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="lobby-invite-more"');
    expect(html).toMatch(/<div id="lobby-invite-more" class="cc-stack" hidden="">/);
    for (const copy of ['Copy code', 'Copy link', 'Copy for chat']) expect(html).toContain(copy);
  });
});

describe('a member`s row (memberWords)', () => {
  it('says the starter "starts from the table" only while the lobby has a table, and not during a game', () => {
    expect(memberWords(status(), 'owner', 0).text).toBe(' · VR · PLAY · starts from the table');
    expect(memberWords(status({ lobby: { table: { name: null, pickedBy: null, pickedByName: null, off: null, endsMatch: false, changing: false } } }), 'owner', 0).text).toBe(' · VR · PLAY');
    expect(memberWords(status({ st: { phase: 'playing' } }), 'owner', 0).text).toBe(' · VR · PLAY');
  });

  it('says AWAY with the time since, as this PC has known it', () => {
    const st = status({ lobby: { members: [member('owner', { starter: true }), member('dana', { rig: 'pc', flags: ['away'], awaySince: 0 })] } });
    expect(memberWords(st, 'dana', 42_000)).toEqual({ text: ' · PC · PLAY', flags: ['AWAY 0:42'] });
  });
});

describe('A17.17: the order of play on the Match tab (LobbyOrder)', () => {
  const players = [
    { id: 'owner', name: 'MekelburgJ', me: true },
    { id: 'chuck', name: 'ChuckRibbits', me: false },
    { id: 'krobs', name: 'Krobs', me: false },
  ];
  const draw = (order: Partial<Lobby['order']>, busy = false): string =>
    renderToStaticMarkup(createElement(LobbyOrder, { st: status({ lobby: { order: { players, off: null, kept: true, fixed: false, ...order } } }), busy, move: () => undefined }));

  it('lists the players of the next start by place, each with an up and a down arrow; the first cannot go up, the last cannot go down', () => {
    const html = draw({});
    expect(html).toContain('Order of play');
    expect(html.indexOf('MekelburgJ')).toBeLessThan(html.indexOf('ChuckRibbits'));
    expect(html.indexOf('ChuckRibbits')).toBeLessThan(html.indexOf('Krobs'));
    expect(html).toContain('>1st<');
    expect(html).toContain('>3rd<');
    expect(html).toContain('(you)');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move MekelburgJ up"/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move ChuckRibbits up"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move Krobs down"/);
    expect(html).toContain('Whoever presses Start goes first, then the others in this order.');
  });

  it('says that every game follows the order once somebody set it; with a reason every arrow is off and the reason is said; an older lobby PC gets no arrows', () => {
    expect(draw({ fixed: true })).toContain('Every game goes in this order, whoever presses Start.');
    const off = draw({ off: 'A match is starting: cancel the start to change the order.' });
    expect(off).toContain('A match is starting: cancel the start to change the order.');
    expect(off.match(/<button/g)?.length).toBe(6);
    expect(off.match(/disabled=""/g)?.length).toBe(6);
    const old = draw({ kept: false, off: "The lobby's PC runs an older Castcade: whoever presses Start goes first." });
    expect(old).not.toContain('<button');
    expect(old).toContain('runs an older Castcade');
    // Nothing to order with one player, nor busy arrows that do something.
    expect(draw({ players: players.slice(0, 1) })).toBe('');
    expect(draw({}, true).match(/disabled=""/g)?.length).toBe(6);
  });

  it('ordinals', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd']);
  });
});
