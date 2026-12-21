/**
 * The review of PR 144: what the Match tab itself decides about what a person reads (the rest is the controller's and
 * is held by the story tests): the row of the game's own presses, the lobby's invite (collapsed once somebody has
 * joined, open while alone, its region always there for `aria-controls`), and "starts from the table" only while the
 * lobby has a table. Drawn with React's server renderer: no window needed.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GhostLobbyCard, GhostPlayCard, ghostDay, ghostShows, inGhostLobby } from './Ghost.js';
import { hasControls, HeadsetPreset, headsetOutput, headsetPlan, LobbyInvite, LobbyOrder, memberWords, ordinal } from './Match.js';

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

describe('D2.16: the headset preset under "Voices play on" (HeadsetPreset)', () => {
  const vd = { deviceId: 'vd', label: 'Speakers (Virtual Desktop Audio)' };
  const speakers = { deviceId: 'foc', label: 'Speakers (2- Focusrite USB Audio)' };
  const draw = (outputs: Array<{ deviceId: string; label: string }>, voice: string | null, table: string | null): string =>
    renderToStaticMarkup(createElement(HeadsetPreset, { outputs, voiceOutputId: voice, tableOutputId: table, pick: () => undefined }));

  it('finds the output of Virtual Desktop and of Meta Link by name, and none on a PC without a headset', () => {
    expect(headsetOutput([speakers, vd])).toEqual(vd);
    expect(headsetOutput([{ deviceId: 'o', label: 'Headphones (Oculus Virtual Audio Device)' }])?.deviceId).toBe('o');
    expect(headsetOutput([speakers, { deviceId: 's', label: 'Speakers (Steam Streaming Speakers)' }])).toBeNull();
    expect(draw([speakers], null, null)).toBe('');
  });

  it('offers the button until the voices are on the headset, then says where they play', () => {
    expect(draw([speakers, vd], null, null)).toContain('Voices in the headset');
    const set = draw([speakers, vd], 'vd', 'foc');
    expect(set).not.toContain('<button');
    expect(set).toContain('The voices play in the headset (Speakers (Virtual Desktop Audio)).');
    expect(set).toContain('set the same one in VPX');
  });

  it('asks for the speakers by name while the tables are on Windows default, on the headset, or on an output that is gone', () => {
    expect(headsetPlan([speakers, vd], 'vd', null)?.tablePick).toBe(true);
    expect(headsetPlan([speakers, vd], 'vd', 'vd')?.tablePick).toBe(true);
    expect(headsetPlan([speakers, vd], 'vd', 'gone')?.tablePick).toBe(true);
    expect(headsetPlan([speakers, vd], 'vd', 'foc')?.tablePick).toBe(false);
    expect(draw([speakers, vd], 'vd', null)).toContain('pick the speakers by name');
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

describe('ghost match on the Match tab (Ghost.tsx)', () => {
  type Play = NonNullable<GhostStatus['play']>;
  const play = (o: Partial<Play> = {}): Play => ({
    state: 'opened',
    file: 'Krobs - Monster Bash - 2026-12-10.castghost',
    player: 'Krobs',
    table: 'Monster Bash (Williams 1998)',
    recordedAt: '2026-12-10T20:00:00.000Z',
    ballsPerGame: 3,
    voice: false,
    localTable: 'Monster Bash (Williams 1998) 2.1',
    tableLine: 'The table file this ghost was recorded on is on this PC: Monster Bash (Williams 1998) 2.1.',
    joined: false,
    waiting: null,
    warning: null,
    turn: null,
    problem: null,
    ...o,
  });
  const ghost = (o: { play?: Play | null; record?: Partial<GhostStatus['record']>; openErrors?: string[] | null } = {}): GhostStatus => ({
    openErrors: o.openErrors ?? null,
    play: o.play ?? null,
    record: { offered: false, state: 'idle', failed: null, saved: null, voice: false, recordingVoice: false, ready: [], ...o.record },
  });
  const none = { role: 'none', phase: 'idle' } as unknown as MatchStatus;
  const bridge = {} as CastcadeBridge;
  const playCard = (g: GhostStatus | null, blocked: string | null = null): string => renderToStaticMarkup(createElement(GhostPlayCard, { bridge, g, blocked }));
  const lobbyCard = (g: GhostStatus | null, st: MatchStatus = status()): string => renderToStaticMarkup(createElement(GhostLobbyCard, { bridge, g, st }));
  const game = { id: 'a1b2c3d4', table: 'Monster Bash', recordedAt: '2026-12-12T20:00:00.000Z', ballsPerGame: 3, voice: false, sound: null };

  it('Play a ghost is offered only while no lobby is open or being joined', () => {
    expect(ghostShows(none, ghost())).toMatchObject({ play: true, lobby: false, record: false });
    expect(ghostShows({ role: 'none', phase: 'connecting' } as unknown as MatchStatus, ghost()).play).toBe(false);
    expect(ghostShows(status(), ghost()).play).toBe(false);
    expect(ghostShows(status({ st: { role: 'client' } }), ghost()).play).toBe(false);
    // Before the main process has answered there is nothing to show.
    expect(ghostShows(none, null)).toEqual({ play: false, lobby: false, record: false, ready: false, skip: false });
    expect(playCard(null)).toBe('');
  });

  it('the card of an opened ghost: who, the table, the day, the balls, the voice track, this PC`s table, Start; and never a score', () => {
    const html = playCard(ghost({ play: play() }));
    for (const text of ['Krobs', 'Monster Bash (Williams 1998)', 'Recorded 2026-12-10', '3 balls a game', 'no voice track', 'The table file this ghost was recorded on is on this PC', '>Start<', 'Put it away']) expect(html).toContain(text);
    expect(html).not.toContain('Play a ghost…');
    expect(html).not.toMatch(/final score|points/i);
    expect(playCard(ghost({ play: play({ voice: true }) }))).toContain('with a voice track · ');
    // The voice plays with the ghost's balls: nothing says otherwise any more.
    expect(playCard(ghost({ play: play({ voice: true }) }))).not.toContain('not played yet');
    expect(playCard(ghost({ play: play({ state: 'starting' }) }))).toContain('Opening the lobby');
    expect(ghostDay('2026-12-10T20:00:00.000Z')).toBe('2026-12-10');
  });

  it('a file that cannot be played says why, and the button stays; a 3D watch session holds the press', () => {
    const html = playCard(ghost({ openErrors: ['This file is not a Castcade ghost.'] }));
    expect(html).toContain('This file cannot be played');
    expect(html).toContain('This file is not a Castcade ghost.');
    expect(html).toContain('Play a ghost…');
    const held = playCard(ghost(), 'Leave the 3D watch session below to play a ghost.');
    expect(held).toMatch(/<button[^>]*disabled=""[^>]*>Play a ghost…<\/button>/);
    expect(held).toContain('Leave the 3D watch session below to play a ghost.');
  });

  it('in a ghost`s lobby: the warning has its one press, and Skip is there only while the ghost is up', () => {
    const g = ghost({ play: play({ state: 'lobby', joined: true }) });
    expect(inGhostLobby(g)).toBe(true);
    expect(inGhostLobby(ghost({ play: play() }))).toBe(false);
    expect(inGhostLobby(null)).toBe(false);
    expect(ghostShows(status(), g)).toMatchObject({ play: false, lobby: true, record: false, skip: false });
    const quiet = lobbyCard(g);
    expect(quiet).toContain('Nobody else can join this lobby');
    expect(quiet).not.toContain('>Skip<');
    expect(quiet).not.toContain('Play anyway');

    const up = ghost({ play: play({ state: 'lobby', joined: true, turn: { line: "Krobs' recorded ball 2" } }) });
    expect(ghostShows(status({ st: { phase: 'playing' } }), up).skip).toBe(true);
    const turn = lobbyCard(up, status({ st: { phase: 'playing' } }));
    expect(turn).toContain('Krobs&#x27; recorded ball 2');
    expect(turn).toContain('>Skip<');

    const message = 'The table is not running in the Castcade VPX build yet. You can still play.';
    const warned = lobbyCard(ghost({ play: play({ state: 'lobby', warning: { message, passed: false } }) }));
    expect(warned).toContain(message);
    expect(warned).toContain('Play anyway');
    const passed = lobbyCard(ghost({ play: play({ state: 'lobby', joined: true, warning: { message, passed: true } }) }));
    expect(passed).toContain(message);
    expect(passed).not.toContain('Play anyway');
  });

  it('Record a ghost: offered alone in one`s own lobby, armed, recording, ready with Save ghost; nothing in a lobby with others', () => {
    expect(lobbyCard(ghost())).toBe('');
    expect(ghostShows(status(), ghost()).record).toBe(false);
    expect(lobbyCard(ghost({ record: { offered: true } }))).toContain('>Record a ghost</button>');
    const armed = lobbyCard(ghost({ record: { offered: true, state: 'armed' } }));
    expect(armed).toContain('The next game you start on the table is recorded as a ghost.');
    expect(armed).toContain('Do not record');
    expect(armed).not.toContain('>Record a ghost</button>');
    const recording = lobbyCard(ghost({ record: { state: 'recording' } }));
    expect(recording).toContain('Recording this game as a ghost');
    expect(recording).not.toContain('Do not record');
    const ready = lobbyCard(ghost({ record: { offered: true, ready: [game] } }));
    expect(ready).toContain('Your ghost is ready.');
    expect(ready).toContain('Save ghost…');
    expect(ready).toContain('Monster Bash · 2026-12-12 · 3 balls a game · without your voice');
    const failed = lobbyCard(ghost({ record: { failed: 'The game was not played to its end, so it cannot be saved as a ghost.' } }));
    expect(failed).toContain('The game was not played to its end, so it cannot be saved as a ghost.');
    // A recorded game also waits on the card of a PC that is in no lobby, and in a lobby with others.
    expect(playCard(ghost({ record: { ready: [game] } }))).toContain('Save ghost…');
    expect(lobbyCard(ghost({ record: { ready: [game] } }))).toContain('Save ghost…');
  });

  it('the voice: "Record my voice too" is off until the player ticks it, "Recording your voice" marks a recording that holds it, and Save ghost offers to leave it out', () => {
    // The checkbox, before the recording and while it is armed; not ticked by default.
    const offered = lobbyCard(ghost({ record: { offered: true } }));
    expect(offered).toMatch(/<input type="checkbox"\/?><span>Record my voice too<\/span>/);
    expect(offered).toContain('The table&#x27;s sound is recorded with the game. Your microphone is not.');
    const ticked = lobbyCard(ghost({ record: { offered: true, voice: true } }));
    expect(ticked).toMatch(/<input type="checkbox" checked=""\/?><span>Record my voice too<\/span>/);
    expect(ticked).toContain('whoever plays against the ghost hears you');
    expect(ticked).toContain('Nothing is recorded while your microphone is muted.');
    expect(lobbyCard(ghost({ record: { offered: true, state: 'armed', voice: true } }))).toContain('Record my voice too');
    // While a game is recorded: the mark, only when the voice is in fact recorded; the choice is not changed mid-game.
    const silent = lobbyCard(ghost({ record: { state: 'recording', voice: true, recordingVoice: false } }));
    expect(silent).not.toContain('Recording your voice');
    expect(silent).not.toContain('Record my voice too');
    const voiced = lobbyCard(ghost({ record: { state: 'recording', voice: true, recordingVoice: true } }));
    expect(voiced).toContain('Recording your voice');
    expect(voiced).toContain('Recording this game as a ghost');
    // A recorded game with the voice: both ways to save it. Without: one.
    const withVoice = lobbyCard(ghost({ record: { offered: true, ready: [{ ...game, voice: true }] } }));
    expect(withVoice).toContain('Monster Bash · 2026-12-12 · 3 balls a game · with your voice');
    expect(withVoice).toContain('>Save ghost…</button>');
    expect(withVoice).toContain('>Save without my voice…</button>');
    expect(lobbyCard(ghost({ record: { offered: true, ready: [game] } }))).not.toContain('Save without my voice');
    expect(playCard(ghost({ record: { ready: [{ ...game, voice: true }] } }))).toContain('>Save without my voice…</button>');
    // What a recorded game lacks of its sound is said under it, in the main process's sentence.
    const noSound = 'This ghost was recorded without sound: Castcade cannot record sound on this PC.';
    expect(lobbyCard(ghost({ record: { ready: [{ ...game, sound: noSound }] } }))).toContain(noSound);
  });
});
