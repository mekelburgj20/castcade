import { describe, expect, it } from 'vitest';
import { DEFAULT_MATCH_SETTINGS, patchMatchSettings } from '../main/match-setup.js';
import { DEFAULT_VR_VIEW, vrViewMode } from './controller.js';
import { MENU_CHANGED_NOTE, MENU_CLOSED, MENU_TABLES_MAX, awayQuestionLine, menuAdjusts, menuDrawn, menuLobbyOf, cleanShortcut, endBallQuestion, menuItems, menuPoint, skipRecordedQuestion, menuPress, menuSettle, menuView, tablesNote, readMenuKey, shortcutWords, steppedVolume, type MenuFacts, type MenuKey, type MenuLobby, type MenuState } from './match-menu.js';

const facts = (over: Partial<MenuFacts> = {}): MenuFacts => ({
  role: 'host',
  phase: 'lobby',
  players: 2,
  startWarnings: [],
  seriesOver: false,
  nextGameBlocker: null,
  voice: 150,
  theirTable: 100,
  myTable: 100,
  mic: 'open',
  scoreboardPlace: null,
  ...over,
});

/** Presses in a row against fixed facts; the effects that came out, and the state at the end. */
function run(f: MenuFacts, keys: MenuKey[], from: MenuState = MENU_CLOSED) {
  let state = from;
  const effects: unknown[] = [];
  for (const k of keys) {
    const r = menuPress(state, menuItems(f), f, k);
    state = r.state;
    if (r.effect) effects.push(r.effect);
  }
  return { state, effects };
}

describe('the in-game menu (D8.10, 2026-11-14)', () => {
  it('holds the lines the match calls for', () => {
    const ids = (f: MenuFacts) => menuItems(f).map((i) => i.id);
    expect(ids(facts())).toEqual(['start', 'voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    expect(ids(facts({ role: 'client' }))).toEqual(['voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    expect(ids(facts({ phase: 'playing' }))).toEqual(['voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    expect(ids(facts({ phase: 'over' }))).toEqual(['next', 'voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    expect(ids(facts({ phase: 'over', seriesOver: true }))).not.toContain('next');
    // The host's leave between games ends the match for everyone, and says so.
    expect(menuItems(facts({ phase: 'over' })).find((i) => i.id === 'leave')).toMatchObject({ label: 'End match', confirm: 'Choose again to end the match for everyone' });
    expect(menuItems(facts({ phase: 'playing' })).find((i) => i.id === 'leave')).toMatchObject({ label: 'Leave match' });
    expect(menuItems(facts()).find((i) => i.id === 'voice')?.value).toBe('150 %');
    expect(menuItems(facts({ mic: 'muted' })).find((i) => i.id === 'mic')?.value).toBe('MUTED');
  });

  it('opens on the menu key only, and the menu key walks down the lines and round again', () => {
    expect(run(facts(), ['choose', 'down', 'right']).state).toBe(MENU_CLOSED);
    expect(run(facts(), ['menu']).state).toEqual({ open: true, at: 'start', confirming: null, note: null });
    expect(run(facts(), ['menu', 'menu', 'menu']).state.at).toBe('theirTable');
    expect(run(facts(), ['menu', 'up']).state.at).toBe('close');
    expect(run(facts(), ['menu', 'menu', 'menu', 'menu', 'menu', 'menu', 'menu', 'menu']).state.at).toBe('start');
  });

  it('starts the match with one choose; a lobby that cannot start says why and stays open', () => {
    const ok = run(facts(), ['menu', 'choose']);
    expect(ok.effects).toEqual([{ kind: 'start', anyway: false }]);
    expect(ok.state).toBe(MENU_CLOSED);
    const alone = run(facts({ players: 1 }), ['menu', 'choose']);
    expect(alone.effects).toEqual([]);
    expect(alone.state).toMatchObject({ open: true, at: 'start', note: 'Nobody has joined yet' });
  });

  it('asks before a start with a warning and before leaving; moving away withdraws the question', () => {
    const warned = facts({ startWarnings: ["Krobs's table cannot report ball ends"] });
    const asked = run(warned, ['menu', 'choose']);
    expect(asked.effects).toEqual([]);
    expect(asked.state).toMatchObject({ confirming: 'start', note: "Krobs's table cannot report ball ends. Choose again to start anyway" });
    expect(run(warned, ['choose'], asked.state).effects).toEqual([{ kind: 'start', anyway: true }]);
    const f = facts({ role: 'client', phase: 'playing' });
    const leave: MenuKey[] = ['menu', 'menu', 'menu', 'menu', 'menu'];
    expect(run(f, leave).state.at).toBe('leave');
    expect(run(f, [...leave, 'choose']).effects).toEqual([]);
    expect(run(f, [...leave, 'choose', 'choose']).effects).toEqual([{ kind: 'leave' }]);
    // Away and back: the question is asked again.
    expect(run(f, [...leave, 'choose', 'down', 'up', 'choose']).effects).toEqual([]);
  });

  it('moves a volume: the arrows up and down inside the range, the choose key up and round to the lowest', () => {
    const f = facts({ role: 'client', phase: 'playing', voice: 275 });
    expect(run(f, ['menu', 'right']).effects).toEqual([{ kind: 'volume', which: 'voice', to: 300 }]);
    expect(run(f, ['menu', 'left']).effects).toEqual([{ kind: 'volume', which: 'voice', to: 250 }]);
    const top = facts({ role: 'client', phase: 'playing', voice: 300, myTable: 10 });
    expect(run(top, ['menu', 'right']).effects).toEqual([]);
    expect(run(top, ['menu', 'choose']).effects).toEqual([{ kind: 'volume', which: 'voice', to: 0 }]);
    expect(run(top, ['menu', 'menu', 'menu', 'left']).effects).toEqual([]);
    expect(run(top, ['menu', 'menu', 'menu', 'choose']).effects).toEqual([{ kind: 'volume', which: 'myTable', to: 20 }]);
    expect(steppedVolume('theirTable', 295, 1, false)).toBe(300);
    // A volume press keeps the menu open on its line.
    expect(run(f, ['menu', 'choose']).state).toMatchObject({ open: true, at: 'voice' });
  });

  it('mutes and unmutes the microphone, and refuses without one', () => {
    const f = facts({ role: 'client', phase: 'playing' });
    const mic: MenuKey[] = ['menu', 'menu', 'menu', 'menu'];
    expect(run(f, [...mic, 'choose']).effects).toEqual([{ kind: 'mic', muted: true }]);
    expect(run({ ...f, mic: 'muted' }, [...mic, 'choose']).effects).toEqual([{ kind: 'mic', muted: false }]);
    const none = run({ ...f, mic: 'unavailable' }, [...mic, 'choose']);
    expect(none.effects).toEqual([]);
    expect(none.state.note).toBe('No microphone on this PC');
  });

  it('D8.12.3: "Put the scoreboard where I look": there only while the scoreboard is held in the room, one choose places it and closes the menu', () => {
    const f = facts({ role: 'client', phase: 'playing', scoreboardPlace: 'ready' });
    // No such line without a scoreboard in the room (a desktop rig, the lobby, "follows my head"): the menu is the D8.10 one.
    expect(menuItems(facts({ role: 'client', phase: 'playing' })).map((i) => i.id)).toEqual(['voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    expect(menuItems(f).map((i) => i.id)).toEqual(['voice', 'theirTable', 'myTable', 'mic', 'scoreboard', 'leave', 'close']);
    expect(menuItems(f).find((i) => i.id === 'scoreboard')).toEqual({ id: 'scoreboard', label: 'Put the scoreboard where I look', value: null, off: null, confirm: null });
    const to: MenuKey[] = ['menu', 'menu', 'menu', 'menu', 'menu'];
    expect(run(f, to).state.at).toBe('scoreboard');
    const chosen = run(f, [...to, 'choose']);
    expect(chosen.effects).toEqual([{ kind: 'placeScoreboard' }]);
    expect(chosen.state).toBe(MENU_CLOSED); // the panel goes, so the scoreboard is seen at its new place at once
    expect(run(f, [...to, 'right']).effects).toEqual([{ kind: 'placeScoreboard' }]);
    expect(run(f, [...to, 'left']).effects).toEqual([]);
    // The layer VPX loaded cannot do it, or none is connected: the line says why, nothing is asked, the menu stays.
    const old = run({ ...f, scoreboardPlace: 'old_layer' }, [...to, 'choose']);
    expect(old.effects).toEqual([]);
    expect(old.state).toMatchObject({ open: true, at: 'scoreboard', note: 'Restart VPX first: until then the scoreboard follows your head' });
    const none = run({ ...f, scoreboardPlace: 'not_connected' }, [...to, 'choose']);
    expect(none.effects).toEqual([]);
    expect(none.state.note).toBe('The headset is not showing Castcade yet');
    expect(menuView(old.state, menuItems({ ...f, scoreboardPlace: 'old_layer' }), '')?.items[4]).toEqual({ label: 'Put the scoreboard where I look', value: null, off: true });
    // Leave match is one line further down, and still asks twice.
    expect(run(f, [...to, 'menu', 'choose', 'choose']).effects).toEqual([{ kind: 'leave' }]);
  });

  it('A17 step 4 (2026-11-24): the End my ball line: there for the player who is up, host or client, after the scoreboard line and before Leave match; it says the score and asks twice', () => {
    const f = facts({ role: 'client', phase: 'playing', endBall: { ball: 2, score: 12_345_670 } });
    expect(menuItems(f).map((i) => i.id)).toEqual(['voice', 'theirTable', 'myTable', 'mic', 'endBall', 'leave', 'close']);
    expect(menuItems({ ...f, role: 'host', scoreboardPlace: 'ready' }).map((i) => i.id)).toEqual(['voice', 'theirTable', 'myTable', 'mic', 'scoreboard', 'endBall', 'leave', 'close']);
    expect(menuItems(f).find((i) => i.id === 'endBall')).toEqual({ id: 'endBall', label: 'End my ball', value: null, off: null, confirm: 'Choose again to end your ball at 12,345,670' });
    // Not this player's ball, the match paused, or facts from before the line existed: no such line.
    expect(menuItems({ ...f, endBall: null }).map((i) => i.id)).not.toContain('endBall');
    expect(menuItems(facts({ role: 'client', phase: 'playing' })).map((i) => i.id)).not.toContain('endBall');
    const to: MenuKey[] = ['menu', 'menu', 'menu', 'menu', 'menu'];
    expect(run(f, to).state.at).toBe('endBall');
    // The first choose asks, with the score; nothing is done yet.
    const asked = run(f, [...to, 'choose']);
    expect(asked.effects).toEqual([]);
    expect(asked.state).toEqual({ open: true, at: 'endBall', confirming: 'endBall', note: 'Choose again to end your ball at 12,345,670', confirmFor: null });
    // The second does it and closes the menu; the arrow to the right chooses like the choose key; left does nothing.
    const done = run(f, [...to, 'choose', 'choose']);
    expect(done.effects).toEqual([{ kind: 'endBall' }]);
    expect(done.state).toBe(MENU_CLOSED);
    expect(run(f, [...to, 'right', 'right']).effects).toEqual([{ kind: 'endBall' }]);
    expect(run(f, [...to, 'choose', 'left']).effects).toEqual([]);
    // Moving away withdraws the question: coming back asks again.
    expect(run(f, [...to, 'choose', 'up', 'down', 'choose']).effects).toEqual([]);
    // A ball that has no score yet says so as a number.
    expect(menuItems({ ...f, endBall: { ball: 1, score: 0 } }).find((i) => i.id === 'endBall')?.confirm).toBe('Choose again to end your ball at 0');
    // Leave match is one line further down, and still asks twice.
    expect(run(f, [...to, 'menu', 'choose', 'choose']).effects).toEqual([{ kind: 'leave' }]);
  });

  it('A17 step 4 (the review of PR 131): the question of End my ball is about one grant: the answer carries it, a choose under another grant only asks again, and the question says when the ball stays on the table', () => {
    const to: MenuKey[] = ['menu', 'menu', 'menu', 'menu', 'menu'];
    const f = facts({ role: 'host', phase: 'playing', endBall: { grantSeq: 7, ball: 1, score: 1_000_000, tableBall: true } });
    const QUESTION = 'Choose again to end your ball at 1,000,000. The ball on your table is played out first at your next turn';
    expect(endBallQuestion({ score: 1_000_000, tableBall: true })).toBe(QUESTION);
    expect(endBallQuestion({ score: 1_000_000, tableBall: false })).toBe('Choose again to end your ball at 1,000,000');
    const asked = run(f, [...to, 'choose']);
    expect(asked.state).toEqual({ open: true, at: 'endBall', confirming: 'endBall', note: QUESTION, confirmFor: 7 });
    // The same grant: the second choose ends that ball, and says which.
    expect(run(f, ['choose'], asked.state).effects).toEqual([{ kind: 'endBall', grantSeq: 7 }]);
    // The table ended the ball with an extra ball meanwhile: ball 1 again under grant 8, at another score. The second
    // choose does not end it: it asks about this one.
    const regranted = { ...f, endBall: { grantSeq: 8, ball: 1, score: 1_050_000, tableBall: true } };
    const again = run(regranted, ['choose'], asked.state);
    expect(again.effects).toEqual([]);
    expect(again.state).toEqual({ open: true, at: 'endBall', confirming: 'endBall', note: 'Choose again to end your ball at 1,050,000. The ball on your table is played out first at your next turn', confirmFor: 8 });
    expect(run(regranted, ['right'], again.state).effects).toEqual([{ kind: 'endBall', grantSeq: 8 }]);
    // Leave match keeps no grant: its second choose leaves, whatever the turn did meanwhile.
    const leaving = run(f, [...to, 'menu', 'choose']);
    expect(leaving.state).toEqual({ open: true, at: 'leave', confirming: 'leave', note: 'Choose again to leave the match' });
    expect(run({ ...f, endBall: null }, ['choose'], leaving.state).effects).toEqual([{ kind: 'leave' }]);
  });

  it('keeps its place when a line goes (the match started while the menu was open)', () => {
    const open = run(facts(), ['menu', 'menu']).state; // on Voice volume
    const playing = facts({ phase: 'playing' });
    expect(menuView(open, menuItems(playing), 'keys')).toMatchObject({ index: 0, hint: 'keys' });
    expect(menuView(open, menuItems(playing), 'keys')?.items[0]).toEqual({ label: 'Voice volume', value: '150 %', off: false, adjust: true });
    // The chosen line is gone: the first line stands in.
    const onStart = run(facts(), ['menu']).state;
    expect(menuView(onStart, menuItems(playing), '')?.index).toBe(0);
    expect(menuView(MENU_CLOSED, menuItems(playing), '')).toBeNull();
  });

  it('reads the menu key by its distance from the last press', () => {
    expect(readMenuKey(null)).toBe('single');
    expect(readMenuKey(33)).toBe('repeat'); // a held key
    expect(readMenuKey(180)).toBe('double');
    expect(readMenuKey(349)).toBe('double');
    expect(readMenuKey(350)).toBe('single');
  });

  it('takes a shortcut as typed, and refuses the keys VPX or the menu itself needs', () => {
    expect(cleanShortcut('ctrl + alt + m')).toBe('Control+Alt+M');
    expect(cleanShortcut('Alt+Control+Shift+F9')).toBe('Control+Alt+Shift+F9');
    expect(cleanShortcut('F9')).toBe('F9');
    expect(cleanShortcut('Num 5')).toBe('num5');
    expect(cleanShortcut('numadd')).toBe('numadd');
    expect(cleanShortcut('Home')).toBe('Home');
    for (const bad of ['M', '7', 'Enter', 'Escape', 'Space', 'Tab', 'Control+Alt', 'Control+Control+M', 'F25', '', 'Up', 'Control+Alt+Up', 'Super+M', 'x'.repeat(41), 5, null]) {
      expect(cleanShortcut(bad)).toBeNull();
    }
    expect(shortcutWords('Control+Alt+M')).toBe('Ctrl+Alt+M');
  });

  it('saves the two keys, never the same key twice, and keeps the old one for a key it cannot take', () => {
    expect(DEFAULT_MATCH_SETTINGS).toMatchObject({ menuKey: 'Control+Alt+M', menuChooseKey: 'Control+Alt+K' });
    expect(patchMatchSettings(DEFAULT_MATCH_SETTINGS, { menuKey: 'f9', menuChooseKey: 'F10' })).toMatchObject({ menuKey: 'F9', menuChooseKey: 'F10' });
    expect(patchMatchSettings(DEFAULT_MATCH_SETTINGS, { menuKey: 'Enter' }).menuKey).toBe('Control+Alt+M');
    expect(patchMatchSettings(DEFAULT_MATCH_SETTINGS, { menuChooseKey: null }).menuChooseKey).toBeNull();
    expect(patchMatchSettings(DEFAULT_MATCH_SETTINGS, { menuChooseKey: 'Escape' }).menuChooseKey).toBe('Control+Alt+K');
    expect(patchMatchSettings(DEFAULT_MATCH_SETTINGS, { menuKey: 'Control+Alt+K' })).toMatchObject({ menuKey: 'Control+Alt+K', menuChooseKey: null });
  });
});

describe('the headset view with the menu and a quiet lobby (D8.9 / D8.10)', () => {
  const at = (phase: 'idle' | 'playing' | 'paused' | 'over', myTurn: boolean, playerUp: string | null) => ({ phase, myTurn, playerUp });
  it('shows the panel while the menu is open, whatever the turn', () => {
    expect(vrViewMode(at('playing', true, 'me'), DEFAULT_VR_VIEW, { menuOpen: true })).toBe('panel');
    expect(vrViewMode(at('playing', false, 'krobs'), DEFAULT_VR_VIEW, { menuOpen: true })).toBe('panel');
    expect(vrViewMode(at('idle', false, null), DEFAULT_VR_VIEW, { menuOpen: true, lobbyQuiet: true })).toBe('panel');
  });
  it('shows nothing in a quiet lobby, and the panel in every other gap as before', () => {
    expect(vrViewMode(at('idle', false, null), DEFAULT_VR_VIEW, { lobbyQuiet: true })).toBe('hidden');
    expect(vrViewMode(at('idle', false, null), DEFAULT_VR_VIEW, { lobbyQuiet: false })).toBe('panel');
    expect(vrViewMode(at('over', false, null), DEFAULT_VR_VIEW, { lobbyQuiet: true })).toBe('panel');
    expect(vrViewMode(at('paused', false, 'krobs'), DEFAULT_VR_VIEW, { lobbyQuiet: true })).toBe('panel');
    expect(vrViewMode(at('playing', false, 'krobs'), DEFAULT_VR_VIEW, { lobbyQuiet: true })).toBe('theater');
  });
});

describe("the in-game menu in a lobby (A17 step 7, 2026-11-25, alpha-match.md section 11.9)", () => {
  const lobby = (over: Partial<MenuLobby> = {}): MenuLobby => ({
    opener: false,
    stance: 'play',
    start: { label: 'Start match', off: null },
    announced: null,
    newMatch: null,
    end: null,
    giveUp: false,
    waitedFor: null,
    awayQuestion: null,
    ...over,
  });
  const inLobby = (l: Partial<MenuLobby> = {}, f: Partial<MenuFacts> = {}): MenuFacts => facts({ role: 'client', lobby: lobby(l), ...f });
  const ids = (f: MenuFacts) => menuItems(f).map((i) => i.id);
  const line = (f: MenuFacts, id: string) => menuItems(f).find((i) => i.id === id);
  /** The presses that put the cursor on `id` in the menu of `f`, from closed. */
  const to = (f: MenuFacts, id: string): MenuKey[] => ['menu', ...Array.from({ length: ids(f).indexOf(id as never) }, () => 'down' as const)];
  /** One press against the facts as they are at that press: the lines may have changed since the last one. */
  const press = (state: MenuState, f: MenuFacts, key: MenuKey) => menuPress(state, menuItems(f), f, key);

  it('anybody starts: the start line is on every PC, with its words, and is not there while a game is played', () => {
    expect(ids(inLobby())).toEqual(['start', 'stance', 'voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    expect(line(inLobby(), 'start')).toMatchObject({ label: 'Start match', off: null, confirm: null });
    // A17 step 9: the next game of the open match is a line of its own (`nextGame`), with the same effect.
    const next = inLobby({ start: { label: 'Next game', off: null }, game: 'JHDFEF-1/1/between' }, { phase: 'over' });
    expect(line(next, 'nextGame')?.label).toBe('Next game');
    expect(line(next, 'start')).toBeUndefined();
    expect(run(next, ['menu', 'choose'])).toEqual({ state: MENU_CLOSED, effects: [{ kind: 'start', anyway: false }] });
    expect(ids(inLobby({}, { phase: 'playing' }))).toEqual(['stance', 'voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    expect(ids(inLobby({}, { phase: 'paused' }))).not.toContain('start');
    // One choose starts; a start that cannot be made says why and stays open.
    expect(run(inLobby(), ['menu', 'choose'])).toEqual({ state: MENU_CLOSED, effects: [{ kind: 'start', anyway: false }] });
    const off = run(inLobby({ start: { label: 'Start match', off: 'Waiting for a second player: only you are set to Play' } }), ['menu', 'choose']);
    expect(off.effects).toEqual([]);
    expect(off.state).toMatchObject({ open: true, note: 'Waiting for a second player: only you are set to Play' });
    // A table that differs is asked about first (the warnings are the lobby's as they were the match's).
    const warned = inLobby({}, { startWarnings: ['Krobs has another build of the table'] });
    expect(run(warned, ['menu', 'choose']).effects).toEqual([]);
    expect(run(warned, ['menu', 'choose', 'choose']).effects).toEqual([{ kind: 'start', anyway: true }]);
  });

  it('a start that is announced: Cancel the start for anybody; while it waits, a line of its own starts without what it waits for', () => {
    const counting = inLobby({ announced: { without: null } });
    expect(ids(counting).slice(0, 2)).toEqual(['cancelStart', 'stance']);
    expect(run(counting, ['menu', 'choose']).effects).toEqual([{ kind: 'cancelStart' }]);
    const waiting = inLobby({ announced: { without: 'Start without Dana' } });
    // The review of PR 136: not the line `start` with other words: its own id, so that a cursor left on Start match
    // never becomes a choose of this.
    expect(menuItems(waiting).slice(0, 2).map((i) => [i.id, i.label])).toEqual([
      ['startNow', 'Start without Dana'],
      ['cancelStart', 'Cancel the start'],
    ]);
    // The press says what it was about (the review of PR 138): the shell refuses it when the start waits for something else by then.
    expect(run(waiting, ['menu', 'choose']).effects).toEqual([{ kind: 'start', anyway: false, now: true, without: 'Start without Dana' }]);
    expect(run(waiting, ['menu', 'down', 'choose']).effects).toEqual([{ kind: 'cancelStart' }]);
    // With the lobby's PC away neither would reach it: both are off and say so.
    const away = inLobby({ announced: { without: 'Start without Dana' }, hostAway: true });
    expect(menuItems(away).slice(0, 2).map((i) => i.off)).toEqual(["The lobby's PC is away: this waits until it is back", "The lobby's PC is away: this waits until it is back"]);
    expect(run(away, ['menu', 'choose']).effects).toEqual([]);
  });

  it('Play or watch switches with one choose and keeps the menu open; Start a new match asks first, with what the new match\'s tables cannot do', () => {
    const sw = run(inLobby(), ['menu', 'down', 'choose']);
    expect(sw.effects).toEqual([{ kind: 'stance', to: 'watch' }]);
    expect(sw.state).toMatchObject({ open: true, at: 'stance' });
    expect(line(inLobby({ stance: 'watch' }), 'stance')?.value).toBe('WATCH');
    expect(run(inLobby({ stance: 'watch' }), ['menu', 'down', 'choose']).effects).toEqual([{ kind: 'stance', to: 'play' }]);

    const between = inLobby({ start: { label: 'Next game', off: null }, newMatch: { warnings: [] }, end: 'match', game: 'JHDFEF-1/1/between' }, { phase: 'over' });
    expect(ids(between)).toEqual(['nextGame', 'newMatch', 'stance', 'voice', 'theirTable', 'myTable', 'mic', 'endMatch', 'leave', 'close']);
    const asked = run(between, to(between, 'newMatch').concat('choose'));
    expect(asked.effects).toEqual([]);
    expect(asked.state).toMatchObject({ confirming: 'newMatch', note: 'Choose again: the open match ends' });
    expect(run(between, to(between, 'newMatch').concat('choose', 'choose')).effects).toEqual([{ kind: 'newMatch', anyway: false }]);
    // The review of PR 136: a player of the NEW match whose table cannot report ball ends (the next game's players
    // may all be fine): the question says so, and the choose that answers it starts anyway.
    const dana = "Dana's table cannot report ball ends: it is not patched, an original table, or a machine whose ball ends cannot be read";
    const unreadable = inLobby({ start: { label: 'Next game', off: null }, newMatch: { warnings: [dana] }, end: 'match', game: 'JHDFEF-1/1/between' }, { phase: 'over' });
    expect(line(unreadable, 'newMatch')?.confirm).toBe(`${dana}. Choose again to start anyway: the open match ends`);
    expect(line(unreadable, 'nextGame')?.confirm).toBeNull();
    expect(run(unreadable, to(unreadable, 'newMatch').concat('choose', 'choose')).effects).toEqual([{ kind: 'newMatch', anyway: true }]);
  });

  it('the review of PR 136: End match and End match for everyone are two lines with two ids and two effects; a question asked about the one is never answered as the other', () => {
    const between = inLobby({ opener: true, start: { label: 'Next game', off: null }, end: 'match', game: 'JHDFEF-1/1/between' }, { role: 'host', phase: 'over' });
    const during = inLobby({ opener: true, end: 'everyone', game: 'JHDFEF-1/2/game' }, { role: 'host', phase: 'playing' });
    expect(line(between, 'endMatch')).toMatchObject({ label: 'End match', confirm: 'Choose again to end the match; everyone stays in the lobby' });
    expect(line(between, 'endMatchAll')).toBeUndefined();
    expect(line(during, 'endMatchAll')).toMatchObject({ label: 'End match for everyone', confirm: 'Choose again to end the match for everyone: the game being played gets no result' });
    expect(line(during, 'endMatch')).toBeUndefined();
    expect(run(between, to(between, 'endMatch').concat('choose', 'choose')).effects).toEqual([{ kind: 'endMatch', everyone: false }]);
    expect(run(during, to(during, 'endMatchAll').concat('choose', 'choose')).effects).toEqual([{ kind: 'endMatch', everyone: true }]);
    // Never without its question, however the cursor got there.
    expect(run(during, to(during, 'endMatchAll').concat('choose')).effects).toEqual([]);
    // A member never has the line during a game.
    expect(ids(inLobby({}, { phase: 'playing' })).filter((i) => i.startsWith('endMatch'))).toEqual([]);

    // The sequence of the review: between games, End match is chosen once ("Choose again to end the match; everyone
    // stays in the lobby"); somebody's start counts down and the game begins; the second choose comes then.
    const asked = run(between, to(between, 'endMatch').concat('choose')).state;
    expect(asked).toMatchObject({ confirming: 'endMatch', at: 'endMatch' });
    const second = press(asked, during, 'choose');
    expect(second.effect).toBeNull();
    expect(second.state).toMatchObject({ open: true, confirming: null, note: MENU_CHANGED_NOTE });
    // And a third choose, on the line the cursor was put on, ends nothing either: it is not that line.
    expect(press(second.state, during, 'choose').effect?.kind).not.toBe('endMatch');
  });

  it('the review of PR 136: the lines change under the cursor: a choose never lands on another line, and a question whose subject is gone is closed', () => {
    // B has the cursor on Start match; the starter's start is announced, so the first line is Cancel the start now.
    const open = run(inLobby(), ['menu']).state;
    expect(open.at).toBe('start');
    const counting = inLobby({ announced: { without: null } });
    const a = press(open, counting, 'choose');
    expect(a.effect).toBeNull();
    expect(a.state).toEqual({ open: true, at: 'cancelStart', confirming: null, note: MENU_CHANGED_NOTE });
    // The same press with the right arrow, or the left: nothing either.
    expect(press(open, counting, 'right').effect).toBeNull();
    expect(press(open, counting, 'left').effect).toBeNull();
    // The picture of the menu meanwhile: the note of the line that is gone is not shown over another line.
    const noted: MenuState = { open: true, at: 'start', confirming: 'start', note: 'Krobs has another build of the table. Choose again to start anyway' };
    expect(menuView(noted, menuItems(counting), 'hint')).toMatchObject({ index: 0, note: null });
    // Only after the cursor has been put on a line that is there does a choose count, for that line.
    expect(press(a.state, counting, 'choose').effect).toEqual({ kind: 'cancelStart' });

    // "Choose again to give up this game" is open and the game ends: the choose does not press Next game.
    const playing = inLobby({ giveUp: true, game: 'JHDFEF-1/1/game' }, { phase: 'playing' });
    const givingUp = run(playing, to(playing, 'giveUp').concat('choose')).state;
    expect(givingUp).toMatchObject({ confirming: 'giveUp', confirmSubject: 'JHDFEF-1/1/game' });
    const between = inLobby({ start: { label: 'Next game', off: null }, end: 'match', game: 'JHDFEF-1/1/between' }, { phase: 'over' });
    expect(press(givingUp, between, 'choose')).toMatchObject({ effect: null, state: { confirming: null, note: MENU_CHANGED_NOTE } });
    // The next game begins before any press: the line is back, but the question was about the game before: asked again.
    const next = inLobby({ giveUp: true, game: 'JHDFEF-1/2/game' }, { phase: 'playing' });
    const again = press(givingUp, next, 'choose');
    expect(again.effect).toBeNull();
    expect(again.state).toMatchObject({ confirming: 'giveUp', confirmSubject: 'JHDFEF-1/2/game', note: 'Choose again to give up this game' });
    expect(press(again.state, next, 'choose').effect).toEqual({ kind: 'giveUp' });

    // An away answer's question is open and the question is withdrawn: the choose does not flip Play / Watch.
    const asked = inLobby({ opener: true, waitedFor: 'Krobs', awayQuestion: { name: 'Krobs', score: 500 }, end: 'everyone', game: 'JHDFEF-1/1/game' }, { role: 'host', phase: 'paused' });
    const ending = run(asked, to(asked, 'awayEnd').concat('choose')).state;
    const back = inLobby({ opener: true, end: 'everyone', game: 'JHDFEF-1/1/game' }, { role: 'host', phase: 'playing' });
    expect(press(ending, back, 'choose')).toMatchObject({ effect: null, state: { confirming: null } });
    // The same question about another player by now: asked again, with that player's name and score.
    const other = inLobby({ opener: true, waitedFor: 'Chuck', awayQuestion: { name: 'Chuck', score: 900 }, end: 'everyone', game: 'JHDFEF-1/1/game' }, { role: 'host', phase: 'paused' });
    const re = press(ending, other, 'choose');
    expect(re.effect).toBeNull();
    expect(re.state.note).toBe("Choose again to end Chuck's ball at 900; the turn passes");

    // A new-match question is open and someone starts: the choose does not cancel their start.
    const nm = inLobby({ start: { label: 'Next game', off: null }, newMatch: { warnings: [] }, end: 'match', game: 'JHDFEF-1/1/between' }, { phase: 'over' });
    const asking = run(nm, to(nm, 'newMatch').concat('choose')).state;
    const started = inLobby({ announced: { without: null }, game: 'JHDFEF-1/1/between' }, { phase: 'over' });
    expect(press(asking, started, 'choose')).toMatchObject({ effect: null, state: { at: 'cancelStart', confirming: null, note: MENU_CHANGED_NOTE } });
  });

  it('the review of PR 136: `menuSettle` closes a question when its line is gone, asks something else, or is about another game; and leaves everything else as it is', () => {
    const playing = inLobby({ giveUp: true, game: 'JHDFEF-1/1/game' }, { phase: 'playing' });
    const asked = run(playing, to(playing, 'giveUp').concat('choose')).state;
    // Nothing changed: the very same state.
    expect(menuSettle(asked, menuItems(playing))).toBe(asked);
    expect(menuSettle(MENU_CLOSED, menuItems(playing))).toBe(MENU_CLOSED);
    const idle = run(playing, ['menu']).state;
    expect(menuSettle(idle, menuItems(inLobby({}, { phase: 'over' })))).toBe(idle);
    // The line is gone; the same line in the next game; the cursor stays where it was, by id.
    const between = inLobby({ start: { label: 'Next game', off: null }, game: 'JHDFEF-1/1/between' }, { phase: 'over' });
    expect(menuSettle(asked, menuItems(between))).toEqual({ open: true, at: 'giveUp', confirming: null, note: null });
    const next = inLobby({ giveUp: true, game: 'JHDFEF-1/2/game' }, { phase: 'playing' });
    expect(menuSettle(asked, menuItems(next))).toEqual({ open: true, at: 'giveUp', confirming: null, note: null });
    // End my ball keeps its own rule (the grant it was asked about).
    const ball: MenuState = { open: true, at: 'endBall', confirming: 'endBall', note: 'x', confirmFor: 3 };
    expect(menuSettle(ball, menuItems(between))).toBe(ball);
    // And its second choose counts though the score in its words has moved meanwhile: the same grant, the same question.
    const up = (score: number): MenuFacts => inLobby({ giveUp: true, game: 'JHDFEF-1/1/game' }, { phase: 'playing', endBall: { ball: 1, score, grantSeq: 3 } });
    const first = run(up(1000), to(up(1000), 'endBall').concat('choose')).state;
    expect(first).toMatchObject({ confirming: 'endBall', confirmFor: 3 });
    expect(press(first, up(1500), 'choose').effect).toEqual({ kind: 'endBall', grantSeq: 3 });
    // The same grant number in another match (a match numbers its grants from 1 again) is another ball: asked again.
    const other = inLobby({ giveUp: true, game: 'JHDFEF-2/1/game' }, { phase: 'playing', endBall: { ball: 1, score: 0, grantSeq: 3 } });
    const re = press(first, other, 'choose');
    expect(re.effect).toBeNull();
    expect(re.state).toMatchObject({ confirming: 'endBall', confirmFor: 3, confirmSubject: 'JHDFEF-2/1/game' });
  });

  it("leaving: a member's line is Leave lobby, the opener's is Close lobby, and each says what it does before it does it", () => {
    expect(line(inLobby(), 'leave')).toMatchObject({ label: 'Leave lobby', confirm: 'Choose again to leave the lobby' });
    // A17 step 9: three lines, three ids: a member goes, a member goes and gives up their game by it, the lobby's PC closes the lobby.
    expect(line(inLobby({ opener: true }, { role: 'host' }), 'closeLobby')).toMatchObject({ label: 'Close lobby', confirm: 'Choose again to close the lobby for everyone' });
    expect(line(inLobby({ opener: true }, { role: 'host' }), 'leave')).toBeUndefined();
    const f = inLobby({ opener: true }, { role: 'host' });
    expect(run(f, to(f, 'closeLobby').concat('choose')).effects).toEqual([]);
    expect(run(f, to(f, 'closeLobby').concat('choose', 'choose')).effects).toEqual([{ kind: 'leave' }]);
  });

  it('A17 step 9: a question asked about one line is never answered as the line that took its place', () => {
    // Leave lobby is asked between games; a game begins and this member is one of its players: the same key now
    // gives the game up, so it asks again, in its own words, and only the second choose after that leaves.
    const before = inLobby({ game: 'JHDFEF-1/1/between' }, { phase: 'over' });
    const asked = run(before, to(before, 'leave').concat('choose'));
    expect(asked.state).toMatchObject({ confirming: 'leave', note: 'Choose again to leave the lobby' });
    const during = inLobby({ game: 'JHDFEF-1/2/game', giveUp: true }, { phase: 'playing' });
    expect(line(during, 'leaveGame')).toMatchObject({ label: 'Leave lobby', confirm: 'Choose again to leave the lobby: you give up the game you are playing' });
    expect(line(during, 'leave')).toBeUndefined();
    const settled = menuSettle(asked.state, menuItems(during));
    expect(settled.confirming).toBeNull();
    const again = run(during, to(during, 'leaveGame').concat('choose'));
    expect(again.effects).toEqual([]);
    expect(again.state).toMatchObject({ confirming: 'leaveGame', confirmSubject: 'JHDFEF-1/2/game' });
    expect(run(during, ['choose'], again.state).effects).toEqual([{ kind: 'leave' }]);
    // Start match with a warning is asked; the match is started by somebody else and its first game ends: the first
    // line is Next game now, and the question about Start match does not start it.
    const warned = inLobby({}, { startWarnings: ["Krobs's table cannot report ball ends"] });
    const q = run(warned, ['menu', 'choose']);
    expect(q.state.confirming).toBe('start');
    const next = inLobby({ start: { label: 'Next game', off: null }, game: 'JHDFEF-1/1/between' }, { phase: 'over', startWarnings: ["Krobs's table cannot report ball ends"] });
    expect(menuSettle(q.state, menuItems(next)).confirming).toBeNull();
    expect(run(next, ['choose'], menuSettle(q.state, menuItems(next))).effects).toEqual([]);
  });

  it("the lobby's PC and a player who is away: Play on without them at their own turn; the three answers when they are up and still seen playing; Give up this game for a player of the game", () => {
    const waited = inLobby({ opener: true, waitedFor: 'Chuck', end: 'everyone' }, { role: 'host', phase: 'paused' });
    expect(line(waited, 'playOn')).toMatchObject({ label: 'Play on without Chuck', confirm: 'Choose again: Chuck is out of this game' });
    const asked = inLobby({ opener: true, waitedFor: 'Krobs', awayQuestion: { name: 'Krobs', score: 1_234_500 }, end: 'everyone' }, { role: 'host', phase: 'paused' });
    expect(ids(asked)).not.toContain('playOn');
    // Design 11.8: "End Krobs' ball" (a name that ends in s takes the apostrophe alone).
    expect(menuItems(asked).filter((i) => i.id.startsWith('away')).map((i) => [i.label, i.confirm])).toEqual([
      ['Keep waiting for Krobs', null],
      ["End Krobs' ball", "Choose again to end Krobs' ball at 1,234,500; the turn passes"],
      ['Play on without Krobs', 'Choose again: Krobs is out of this game'],
    ]);
    expect(line(inLobby({ opener: true, waitedFor: 'Dana', awayQuestion: { name: 'Dana', score: 5 } }, { role: 'host', phase: 'paused' }), 'awayEnd')?.label).toBe("End Dana's ball");
    expect(run(asked, to(asked, 'awayWait').concat('choose')).effects).toEqual([{ kind: 'away', answer: 'wait' }]);
    expect(run(asked, to(asked, 'awayEnd').concat('choose')).effects).toEqual([]);
    expect(run(asked, to(asked, 'awayEnd').concat('choose', 'choose')).effects).toEqual([{ kind: 'away', answer: 'end_ball' }]);
    expect(run(asked, to(asked, 'awayPlayOn').concat('choose', 'choose')).effects).toEqual([{ kind: 'away', answer: 'play_on' }]);
    // A member never has these lines: the question is the lobby PC's.
    expect(ids(inLobby({}, { phase: 'paused' })).filter((i) => i.startsWith('away') || i === 'playOn')).toEqual([]);

    const playing = inLobby({ giveUp: true }, { phase: 'playing' });
    expect(line(playing, 'giveUp')).toMatchObject({ label: 'Give up this game', confirm: 'Choose again to give up this game' });
    expect(ids(inLobby({ stance: 'watch' }, { phase: 'playing' }))).not.toContain('giveUp');
  });

  it('a lobby that is over on this PC (it lingers a moment before it closes): the volumes, the microphone and Close menu are what is left; nothing that would be sent, saved or started', () => {
    const over = inLobby({ over: true, giveUp: true, end: 'match', newMatch: { warnings: [] } }, { phase: 'over' });
    expect(ids(over)).toEqual(['voice', 'theirTable', 'myTable', 'mic', 'close']);
  });

  it('without a lobby the menu is the one of a match, line for line (the option-off path)', () => {
    expect(menuItems(facts({ lobby: null }))).toEqual(menuItems(facts()));
    expect(menuItems(facts({ lobby: null })).map((i) => i.id)).toEqual(['start', 'voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    // The review of PR 136 holds here too: the match starts while the cursor is on Start match: the choose is nothing.
    const open = run(facts(), ['menu']).state;
    const started = facts({ phase: 'playing' });
    expect(menuPress(open, menuItems(started), started, 'choose')).toMatchObject({ effect: null, state: { at: 'voice', note: MENU_CHANGED_NOTE } });
  });

  it('the final review (finding 9): while the lobby\'s PC is asked about a player who is up and away, the three answers are the first lines of the menu', () => {
    const asked = inLobby({ opener: true, waitedFor: 'Krobs', awayQuestion: { name: 'Krobs', score: 2_345_670 }, end: 'everyone', giveUp: true }, { role: 'host', phase: 'paused' });
    expect(ids(asked).slice(0, 4)).toEqual(['awayWait', 'awayEnd', 'awayPlayOn', 'stance']);
    expect(ids(asked).filter((x) => x.startsWith('away'))).toHaveLength(3);
    // The menu opens on the first of them: one choose keeps waiting, and no line has to be looked for.
    expect(run(asked, ['menu']).state.at).toBe('awayWait');
    expect(run(asked, ['menu', 'choose']).effects).toEqual([{ kind: 'away', answer: 'wait' }]);
    // The panel's line for it names the key that opens the menu.
    expect(awayQuestionLine('Krobs', 'Ctrl+Alt+M')).toBe('Krobs is out of reach and still playing. Keep waiting, end their ball, or play on without them: open the menu (Ctrl+Alt+M) or the Match tab');
  });

  it('the final review (finding 12): Start without … sends what the line said when it was drawn, not what it says at the press', () => {
    const dana = inLobby({ announced: { without: 'Start without Dana' } });
    const drawn = menuDrawn(run(dana, ['menu']).state, menuItems(dana));
    expect(drawn).toMatchObject({ at: 'startNow', drawn: 'Start without Dana' });
    // The start turned to wait for something else between the draw and the press: the press still says Dana, and
    // the shell, which compares it with what the start waits for now, does nothing.
    const now3d = inLobby({ announced: { without: 'Start without 3D' } });
    expect(menuPress(drawn, menuItems(now3d), now3d, 'choose').effect).toEqual({ kind: 'start', anyway: false, now: true, without: 'Start without Dana' });
    // Drawn again, it is what it says now; and a menu that was never drawn falls back on the line's own words.
    expect(menuPress(menuDrawn(drawn, menuItems(now3d)), menuItems(now3d), now3d, 'choose').effect).toMatchObject({ without: 'Start without 3D' });
    expect(run(dana, ['menu', 'choose']).effects).toEqual([{ kind: 'start', anyway: false, now: true, without: 'Start without Dana' }]);
    // The note moves with the cursor, and a closed menu holds none.
    expect(menuDrawn(MENU_CLOSED, menuItems(dana))).toBe(MENU_CLOSED);
    const moved = menuDrawn(menuPress(drawn, menuItems(dana), dana, 'down').state, menuItems(dana));
    expect(moved).toMatchObject({ at: 'cancelStart', drawn: 'Cancel the start' });
  });
});

describe('the pointer and Change table (D8.10.3 / D8.10.4, 2026-12-04)', () => {
  const lobby = (over: Partial<MenuLobby> = {}): MenuLobby => ({
    opener: false,
    stance: 'play',
    start: { label: 'Start match', off: null },
    announced: null,
    newMatch: null,
    end: null,
    giveUp: false,
    waitedFor: null,
    awayQuestion: null,
    game: '',
    table: { name: 'Monster Bash', off: null, endsMatch: false },
    ...over,
  });
  const inLobby = (l: Partial<MenuLobby> = {}, f: Partial<MenuFacts> = {}): MenuFacts => facts({ role: 'client', lobby: lobby(l), tablePick: true, ...f });
  const ids = (f: MenuFacts) => menuItems(f).map((i) => i.id);
  const open = (f: MenuFacts): MenuState => menuPress(MENU_CLOSED, menuItems(f), f, 'menu').state;
  const point = (state: MenuState, f: MenuFacts, kind: 'hover' | 'choose' | 'left' | 'right', id: string) => {
    const items = menuItems(f);
    const index = items.findIndex((it) => it.id === id);
    return menuPoint(state, items, f, { kind, index, label: items[index]!.label });
  };
  const tables = { state: 'ready' as const, list: [{ path: 'C:\\t\\Monster Bash.vpx', name: 'Monster Bash' }, { path: 'C:\\t\\Medieval Madness.vpx', name: 'Medieval Madness' }] };

  it('a hover puts the cursor on the line under the pointer; a click chooses it (Start match with one click)', () => {
    const f = inLobby();
    const s0 = open(f);
    const s1 = point(s0, f, 'hover', 'mic');
    expect(s1.state.at).toBe('mic');
    expect(s1.effect).toBeNull();
    const start = point(s1.state, f, 'choose', 'start');
    expect(start.effect).toEqual({ kind: 'start', anyway: false });
    expect(start.state).toBe(MENU_CLOSED);
    // A closed menu takes no pointing.
    expect(point(MENU_CLOSED, f, 'choose', 'start')).toEqual({ state: MENU_CLOSED, effect: null });
  });

  it('a question stays through a hover elsewhere and is answered by its own line clicked again; another line asks its own', () => {
    const f = inLobby();
    const asked = point(open(f), f, 'choose', 'leave');
    expect(asked.effect).toBeNull();
    expect(asked.state).toMatchObject({ confirming: 'leave', note: 'Choose again to leave the lobby' });
    const wandered = point(asked.state, f, 'hover', 'voice').state;
    expect(wandered).toMatchObject({ at: 'voice', confirming: 'leave' });
    expect(point(wandered, f, 'choose', 'leave').effect).toEqual({ kind: 'leave' });
    // A click on another line never answers it.
    const other = point(asked.state, f, 'choose', 'mic');
    expect(other.effect).toEqual({ kind: 'mic', muted: true });
    expect(other.state.confirming).toBeNull();
  });

  it('a volume line: its words only take the cursor; its − and + lower and raise it, without wrapping', () => {
    const f = inLobby({}, { voice: 300 });
    const s = open(f);
    expect(point(s, f, 'choose', 'voice')).toMatchObject({ state: { at: 'voice' }, effect: null });
    expect(point(s, f, 'left', 'voice').effect).toEqual({ kind: 'volume', which: 'voice', to: 275 });
    expect(point(s, f, 'right', 'voice').effect).toBeNull(); // at the top: stays there
    expect(menuView(s, menuItems(f), 'h')?.items.find((it) => it.label === 'Voice volume')).toMatchObject({ adjust: true });
    expect(menuView(s, menuItems(f), 'h')?.items.find((it) => it.label === 'Microphone')).not.toHaveProperty('adjust');
  });

  it('a click on a line whose words changed under the pointer chooses nothing and says so; such a hover is ignored', () => {
    const f = inLobby();
    const s = open(f);
    const items = menuItems(f);
    const at = items.findIndex((it) => it.id === 'start');
    expect(menuPoint(s, items, f, { kind: 'choose', index: at, label: 'Next game' })).toMatchObject({ state: { note: MENU_CHANGED_NOTE }, effect: null });
    expect(menuPoint(s, items, f, { kind: 'choose', index: 99, label: 'Start match' }).effect).toBeNull();
    expect(menuPoint(s, items, f, { kind: 'hover', index: at, label: 'Next game' }).state).toBe(s);
  });

  it('Start without Dana by the pointer goes with the words that were clicked', () => {
    const f = inLobby({ announced: { without: 'Start without Dana' } });
    const r = point(open(f), f, 'choose', 'startNow');
    expect(r.effect).toEqual({ kind: 'start', anyway: false, now: true, without: 'Start without Dana' });
  });

  it('Change table is a lobby line between matches, off with the lobby\'s reason; not during a game nor while a start is announced', () => {
    expect(ids(inLobby())).toEqual(['start', 'changeTable', 'stance', 'voice', 'theirTable', 'myTable', 'mic', 'leave', 'close']);
    expect(ids(inLobby({}, { tablePick: false }))).not.toContain('changeTable');
    expect(ids(inLobby({ table: null }))).not.toContain('changeTable');
    expect(ids(inLobby({}, { phase: 'playing' }))).not.toContain('changeTable');
    expect(ids(inLobby({ announced: { without: null } }))).not.toContain('changeTable');
    expect(menuItems(inLobby({ table: { name: 'X', off: "The lobby's PC is away.", endsMatch: false } })).find((it) => it.id === 'changeTable')?.off).toBe("The lobby's PC is away.");
    // Without a lobby (the menu of before A17) there is none.
    expect(menuItems(facts({ tablePick: true })).map((it) => it.id)).not.toContain('changeTable');
  });

  it('Change table opens its page (the host loads the tables); a table chosen twice is picked; Back returns', () => {
    const f = inLobby({ game: 'M1/1/between', table: { name: 'Monster Bash', off: null, endsMatch: true } });
    const opened = point(open(f), f, 'choose', 'changeTable');
    expect(opened.effect).toEqual({ kind: 'listTables' });
    expect(opened.state).toMatchObject({ open: true, at: 'back', page: 'tables' });
    // While loading: Back and Close menu, and the page says it is looking.
    const loading = { ...f, tables: { state: 'loading' as const } };
    expect(ids(loading)).toEqual(['back', 'close']);
    expect(menuView(opened.state, menuItems(loading), 'h', loading.tables)).toMatchObject({ title: 'Change table', note: 'Looking for your tables…' });
    // Loaded: the lobby's own table is marked and off; another asks first, then is picked with the lobby's game key.
    const ready = { ...f, tables };
    expect(ids(ready)).toEqual(['back', 'table:C:\\t\\Monster Bash.vpx', 'table:C:\\t\\Medieval Madness.vpx', 'close']);
    const mine = menuItems(ready)[1]!;
    expect(mine).toMatchObject({ value: 'NOW', off: "This is the lobby's table now" });
    const now = point(opened.state, ready, 'choose', mine.id);
    expect(now.effect).toBeNull();
    expect(now.state.note).toBe("This is the lobby's table now");
    const mm = 'table:C:\\t\\Medieval Madness.vpx';
    const ask = point(opened.state, ready, 'choose', mm);
    expect(ask.state).toMatchObject({ page: 'tables', confirming: mm, note: "Choose again: the lobby's table becomes Medieval Madness. The match that is open ends" });
    // The keys move on the page and stay on it.
    expect(menuPress(ask.state, menuItems(ready), ready, 'down').state.page).toBe('tables');
    const pick = point(ask.state, ready, 'choose', mm);
    expect(pick.effect).toEqual({ kind: 'pickTable', path: 'C:\\t\\Medieval Madness.vpx', name: 'Medieval Madness', about: 'M1/1/between' });
    expect(pick.state).toEqual({ open: true, at: 'changeTable', confirming: null, note: 'Asking the lobby for Medieval Madness…' });
    // Back: the menu's own lines, the cursor on Change table.
    const back = point(opened.state, ready, 'choose', 'back');
    expect(back.state).toEqual({ open: true, at: 'changeTable', confirming: null, note: null });
    // The keys do the same.
    expect(menuPress(opened.state, menuItems(ready), ready, 'choose').state).toEqual({ open: true, at: 'changeTable', confirming: null, note: null });
  });

  it('D8.10.5: Open <table> is the first line while the Match tab offers Open it, and one choose opens it', () => {
    const f = inLobby({}, { openOffer: { table: 'Metallica' } });
    expect(ids(f)[0]).toBe('openTable');
    expect(menuItems(f)[0]).toMatchObject({ label: 'Open Metallica', off: null, confirm: null });
    expect(ids(inLobby())).not.toContain('openTable');
    const r = point(open(f), f, 'choose', 'openTable');
    expect(r).toEqual({ state: MENU_CLOSED, effect: { kind: 'openTable', table: 'Metallica' } });
    // The menu opens on it: one press of the choose key from the menu key.
    expect(menuPress(open(f), menuItems(f), f, 'choose').effect).toEqual({ kind: 'openTable', table: 'Metallica' });
  });

  it('the page lists at most MENU_TABLES_MAX tables, and says when there are none or the list failed', () => {
    const many = { state: 'ready' as const, list: Array.from({ length: 15 }, (_, i) => ({ path: `p${i}`, name: `T${i}` })) };
    expect(ids(inLobby({}, { tables: many })).filter((id) => id.startsWith('table:'))).toHaveLength(MENU_TABLES_MAX);
    expect(tablesNote({ state: 'ready', list: [] })).toBe('No tables yet: import one on the Tables tab');
    expect(tablesNote({ state: 'failed', why: 'boom' })).toBe('boom');
    expect(tablesNote(tables)).toBeNull();
    expect(tablesNote(null)).toBeNull();
  });

  it('a game that begins while the page is open: the menu\'s own lines again, and a press there says the menu changed', () => {
    const f = inLobby({}, { tables });
    const onPage: MenuState = { open: true, at: 'back', confirming: null, note: null, page: 'tables' };
    const playing = { ...f, phase: 'playing' as const };
    expect(ids(playing)).not.toContain('back');
    expect(menuPress(onPage, menuItems(playing), playing, 'choose').state.note).toBe(MENU_CHANGED_NOTE);
  });
});

describe('the left thumbstick in the menu (D8.10.6, 2026-12-06)', () => {
  it('menuAdjusts: the cursor on a volume line (Left and Right lower and raise it); on any other line, or closed, not', () => {
    const f = facts();
    const items = menuItems(f);
    const at = (id: string): MenuState => ({ open: true, at: id as MenuState['at'], confirming: null, note: null });
    for (const id of ['voice', 'theirTable', 'myTable']) expect(menuAdjusts(at(id), items)).toBe(true);
    for (const id of ['start', 'mic', 'leave', 'close']) expect(menuAdjusts(at(id), items)).toBe(false);
    expect(menuAdjusts({ ...at('voice'), open: false }, items)).toBe(false);
    expect(menuAdjusts(at('gone'), items)).toBe(false);
  });

  it('the stick as keys: down and up move the cursor round the lines, its click chooses', () => {
    const f = facts();
    const r = run(f, ['menu', 'down', 'down', 'up']);
    expect(r.state.at).toBe('voice');
    // Each press against the same facts (the voice at 150 %): + raises it, − lowers it.
    const v = run(f, ['menu', 'down', 'right', 'left']);
    expect(v.effects).toEqual([
      { kind: 'volume', which: 'voice', to: 175 },
      { kind: 'volume', which: 'voice', to: 125 },
    ]);
    expect(run(f, ['menu', 'up']).state.at).toBe('close');
    expect(run(f, ['menu', 'up', 'choose']).state).toBe(MENU_CLOSED);
  });
});

describe('A17.17: the order of play in the headset menu', () => {
  const base: MenuLobby = { opener: false, stance: 'play', start: { label: 'Start match', off: null }, announced: null, newMatch: null, end: null, giveUp: false, waitedFor: null, awayQuestion: null };
  const order = { players: [ { id: 'h', name: 'MekelburgJ' }, { id: 'c', name: 'ChuckRibbits' }, { id: 'k', name: 'Krobs' } ], off: null };
  const inLobby = (l: Partial<MenuLobby> = {}, f: Partial<MenuFacts> = {}): MenuFacts => facts({ role: 'client', lobby: { ...base, order, ...l }, ...f });
  const lines = (f: MenuFacts) => menuItems(f).filter((i) => i.id.startsWith('order:'));

  it('a line per player of the next start, after Play or watch: the first goes first, the others move up with a choose and the menu stays on their line', () => {
    const f = inLobby();
    const ids = menuItems(f).map((i) => i.id);
    expect(ids.slice(0, 5)).toEqual(['start', 'stance', 'order:h', 'order:c', 'order:k']);
    expect(lines(f).map((i) => [i.label, i.value, i.off])).toEqual([
      ['1st MekelburgJ', 'FIRST', 'MekelburgJ goes first'],
      ['2nd ChuckRibbits', 'MOVE UP', null],
      ['3rd Krobs', 'MOVE UP', null],
    ]);
    const at: MenuState = { open: true, at: 'order:k', confirming: null, note: null };
    expect(menuPress(at, menuItems(f), f, 'choose')).toEqual({ state: at, effect: { kind: 'moveUp', player: 'k' } });
    expect(menuPress(at, menuItems(f), f, 'right').effect).toEqual({ kind: 'moveUp', player: 'k' });
    expect(menuPress(at, menuItems(f), f, 'left').effect).toBeNull();
    // The first line is off: a choose says why.
    const first: MenuState = { ...at, at: 'order:h' };
    expect(menuPress(first, menuItems(f), f, 'choose')).toEqual({ state: { ...first, note: 'MekelburgJ goes first' }, effect: null });
  });

  it('not during a game, nor while a start is announced, nor with fewer than two; off with the lobby`s sentence', () => {
    expect(lines(inLobby({}, { phase: 'playing' }))).toEqual([]);
    expect(lines(inLobby({ announced: { without: null } }))).toEqual([]);
    expect(lines(inLobby({ order: { players: [{ id: 'h', name: 'H' }], off: null } }))).toEqual([]);
    expect(lines(inLobby({ order: null }))).toEqual([]);
    const away = inLobby({ order: { ...order, off: "The lobby's PC is away." } });
    expect(lines(away).every((i) => i.off === "The lobby's PC is away.")).toBe(true);
  });

  it("the menu's lobby facts take the order only from a lobby's PC that keeps one", () => {
    const l = {
      stance: 'play' as const,
      startButton: { label: 'Start match' as const, off: null },
      start: null,
      startWithout: null,
      newMatch: null,
      gameKey: '',
      hostAway: null,
      over: false,
      end: null,
      giveUp: false,
      waitedFor: null,
      awayQuestion: null,
    };
    const players = [{ id: 'h', name: 'H', me: true }, { id: 'c', name: 'C', me: false }];
    expect(menuLobbyOf({ ...l, order: { players, off: null, kept: true } }, true).order).toEqual({ players: [{ id: 'h', name: 'H' }, { id: 'c', name: 'C' }], off: null });
    expect(menuLobbyOf({ ...l, order: { players, off: 'x', kept: false } }, true)).not.toHaveProperty('order');
  });
});

describe('Ghost match: Skip this recorded ball in the menu (WORK A19.6)', () => {
  const lobby = (over: Partial<MenuLobby> = {}): MenuLobby => ({ opener: true, stance: 'play', start: { label: 'Start match', off: null }, announced: null, newMatch: null, end: 'everyone', giveUp: false, waitedFor: null, awayQuestion: null, game: 'GHOSTA-1/1/game', ...over });
  const ghostUp = (line: string | null = "Krobs' recorded ball 2", l: Partial<MenuLobby> = {}, f: Partial<MenuFacts> = {}): MenuFacts => facts({ role: 'host', phase: 'playing', lobby: lobby(l), skipRecorded: line === null ? null : { line }, ...f });
  const ids = (f: MenuFacts) => menuItems(f).map((i) => i.id);
  const to = (f: MenuFacts, id: string): MenuKey[] => ['menu', ...Array.from({ length: ids(f).indexOf(id as never) }, () => 'down' as const)];

  it('the line is there only while a recorded player is up, where End my ball stands on this player`s own ball', () => {
    expect(ids(ghostUp())).toEqual(['stance', 'voice', 'theirTable', 'myTable', 'mic', 'skipRecorded', 'endMatchAll', 'closeLobby', 'close']);
    expect(menuItems(ghostUp()).find((i) => i.id === 'skipRecorded')).toEqual({
      id: 'skipRecorded',
      label: 'Skip this recorded ball',
      value: null,
      off: null,
      confirm: "Choose again to skip Krobs' recorded ball 2: it ends now, with the score it was recorded with",
      subject: "GHOSTA-1/1/game|Krobs' recorded ball 2",
    });
    // No score of the ghost is in the question.
    expect(skipRecordedQuestion("Krobs' recorded ball 2")).not.toMatch(/\d{3}/);
    // Nobody recorded is up: this player's own ball, the lobby, the result.
    expect(ids(ghostUp(null))).not.toContain('skipRecorded');
    const mine = facts({ role: 'host', phase: 'playing', lobby: lobby(), endBall: { ball: 1, score: 500, grantSeq: 2 } });
    expect(ids(mine)).toContain('endBall');
    expect(ids(mine)).not.toContain('skipRecorded');
    expect(ids(ghostUp("Krobs' recorded ball 3", { over: true }, { phase: 'over' }))).not.toContain('skipRecorded');
    // A menu with no word of ghosts is as it was.
    expect(ids(facts({ role: 'host', phase: 'playing' }))).not.toContain('skipRecorded');
  });

  it('it asks once, then skips: the effect the match host hands to the ghost, and the menu closes', () => {
    const f = ghostUp();
    const asked = run(f, to(f, 'skipRecorded').concat('choose'));
    expect(asked.effects).toEqual([]);
    expect(asked.state).toMatchObject({ open: true, at: 'skipRecorded', confirming: 'skipRecorded', note: "Choose again to skip Krobs' recorded ball 2: it ends now, with the score it was recorded with" });
    const done = menuPress(asked.state, menuItems(f), f, 'choose');
    expect(done.effect).toEqual({ kind: 'skipRecorded' });
    expect(done.state).toEqual(MENU_CLOSED);
  });

  it('a question asked about one recorded ball is not answered for the next: it is asked again, and closed when the ball is over', () => {
    const f = ghostUp();
    const asked = run(f, to(f, 'skipRecorded').concat('choose')).state;
    // The ball ended by itself and the ghost shot again: another recorded ball is up by the second choose.
    const next = ghostUp("Krobs' recorded ball 3");
    const again = menuPress(asked, menuItems(next), next, 'choose');
    expect(again.effect).toBeNull();
    expect(again.state).toMatchObject({ confirming: 'skipRecorded', confirmSubject: "GHOSTA-1/1/game|Krobs' recorded ball 3" });
    // The question goes when its ball has: the line is gone (this player is up), or it is about another ball.
    expect(menuSettle(asked, menuItems(ghostUp(null)))).toMatchObject({ open: true, confirming: null, note: null });
    expect(menuSettle(asked, menuItems(next))).toMatchObject({ open: true, at: 'skipRecorded', confirming: null });
    expect(menuSettle(asked, menuItems(f))).toBe(asked);
  });
});
