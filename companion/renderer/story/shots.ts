/**
 * A17 step 9 (2026-11-27): the pictures shoot.mjs takes: every fixture of the Match tab, and the states a click
 * opens (a confirm row, the picker), each with the words that say what it is and from whose PC.
 */
import { FIXTURES } from './fixtures.js';

export interface Shot {
  name: string;
  /** The story page and its query, under /story/. */
  page: string;
  says: string;
  /** Also taken at the app's own window sizes (420 x 640 and 380 x 520). */
  window?: boolean;
  width?: number;
  height?: number;
}

const NAMES: Record<string, string> = { owner: 'Owner', krobs: 'Krobs', chuck: 'Chuck', dana: 'Dana' };
const WINDOW = new Set(['none', 'four-starter', 'game-up', 'between', 'host-away', 'table-changing', 'away-question']);

const tab: Shot[] = Object.entries(FIXTURES).map(([name, f]) => ({
  name: `tab-${name}`,
  page: `match.html?state=${name}`,
  says: `Match tab, ${NAMES[f.me]}'s PC: ${f.says}`,
  window: WINDOW.has(name),
}));

/** A state a press opens: the fixture, the buttons pressed in order, what is seen then. */
const pressed = (name: string, state: string, press: string[], says: string, extra = ''): Shot => ({
  name: `tab-${name}`,
  page: `match.html?state=${state}&press=${encodeURIComponent(press.join('|'))}${extra}`,
  says: `Match tab, ${NAMES[FIXTURES[state]?.me ?? 'owner']}'s PC: ${says}`,
});

/** Several states side by side (sheet.html), three to a picture: to compare the place of a thing between states. */
const sheet = (name: string, states: string[], h = 900): Shot => ({
  name: `sheet-${name}`,
  page: `sheet.html?page=match.html&states=${states.map(encodeURIComponent).join(',')}&h=${h}`,
  says: `Match tab, side by side: ${states.join(', ')}`,
  width: states.length * 426,
  height: h + 24,
});

export const SHEETS: Shot[] = [
  sheet('none', ['none', 'none-link', 'resume-quit']),
  sheet('resume', ['resume-crash-member', 'resume-damaged', 'resume-v1']),
  sheet('refused', ['refused-old-here', 'refused-old-there', 'refused-full']),
  sheet('lobby-1', ['unpaired-closed', 'alone', 'four-starter']),
  sheet('none-2', ['none~Advanced: the TCP port', 'lobby-closed', 'relay-waiting']),
  sheet('lobby-2', ['four-player', 'four-watcher', 'four-owner-watches']),
  sheet('lobby-3', ['full-direct', 'member-away-lobby', 'no-table']),
  sheet('start', ['start-countdown', 'start-waits-table', 'start-waits-3d']),
  sheet('trouble', ['start-held-grace', 'cannot-save', 'relay-waiting'], 1000),
  sheet('game', ['game-up', 'game-waiting', 'game-watcher']),
  sheet('game-2', ['game-owner', 'lobby-closed', 'other-table']),
  sheet('between', ['between', 'between-newmatch', 'match-ended'], 1100),
  sheet('away', ['waited-for', 'away-question', 'host-away'], 1000),
  sheet('away-2', ['host-kept-quit', 'given-up-me', 'given-up-others'], 1100),
  sheet('table', ['table-changing', 'table-close-it', 'table-open-it'], 1000),
  sheet('table-2', ['table-asked-after-away', 'table-one-asked', 'four-player~Change table…~tables=0'], 1000),
  sheet('ask-1', ['game-waiting~Leave lobby', 'four-starter~Close lobby', 'game-waiting~Give up this game']),
  sheet('ask-2', ['game-up~End my ball', 'game-owner~End match for everyone', 'game-owner~Pass the turn']),
  sheet('ask-3', ['waited-for~Play on without Chuck', 'between-newmatch~Start a new match', 'four-player~Change table…'], 1100),
  sheet('long', ['long-four', 'long-game', 'long-away-question'], 1000),
  sheet('long-2', ['long-between', 'alone-start-table', 'long-away-question~Play on without Krobswxyzwxyzwxyzwxyzwx…'], 1100),
  sheet('offer', ['offer-other-table', 'offer-nothing-open', 'no-table-yet'], 1000),
  sheet('pick', ['no-table-yet~Change table…|select:Congo|Change table', 'four-player~Change table…|select:Congo|Change table|Change table~pick=wait', 'four-player~Change table…|select:Congo|Change table|Change table~pick=refused'], 1100),
  sheet('ask-4', ['four-player~Change table…|select:Congo', 'between~Change table…|select:Congo|Change table', 'away-question~End Krobs\' ball'], 1100),
];

const who = (state: string): string => NAMES[FIXTURES[state]?.me ?? 'owner'] ?? 'Owner';
const says = (state: string): string => FIXTURES[state]?.says ?? state;

/** The panel page as the headset draws it (960 x 640), as the desktop panel window (480 x 720), and with the menu open. */
const PANEL_VR = ['alone', 'four-starter', 'four-player', 'four-watcher', 'start-countdown', 'start-waits-table', 'start-held-grace', 'member-away-lobby', 'table-changing', 'table-close-it', 'table-one-asked', 'game-up', 'game-waiting', 'game-watcher', 'waited-for', 'host-away', 'between', 'match-ended', 'given-up-me', 'host-kept-quit', 'lobby-closed', 'long-four', 'long-game', 'long-away-question', 'offer-other-table', 'offer-nothing-open', 'no-table-yet', 'host-kept-quit-my-ball'];
const PANEL_DESKTOP = ['four-starter', 'start-waits-3d', 'table-changing', 'game-watcher', 'host-away', 'between', 'long-game', 'long-away-question'];
const PANEL_MENU = ['four-starter', 'game-up', 'between-newmatch', 'away-question', 'long-away-question'];
const BOARD = ['game-up', 'game-watcher', 'waited-for', 'away-question', 'host-away', 'between', 'long-game', 'long-away-question'];
const panel: Shot[] = [
  ...PANEL_VR.map((s) => ({ name: `panel-headset-${s}`, page: `panel.html?state=${s}&vr=1`, says: `Panel in the headset, ${who(s)}'s PC: ${says(s)}`, width: 960, height: 640 })),
  ...PANEL_DESKTOP.map((s) => ({ name: `panel-desktop-${s}`, page: `panel.html?state=${s}&vr=0`, says: `Panel window on the desktop, ${who(s)}'s PC: ${says(s)}`, width: 480, height: 720 })),
  ...PANEL_MENU.map((s) => ({ name: `panel-menu-${s}`, page: `panel.html?state=${s}&vr=1&menu=1`, says: `Panel in the headset with the in-game menu open, ${who(s)}'s PC: ${says(s)}`, width: 960, height: 640 })),
  { name: 'panel-menu-game-owner-last-line', page: 'panel.html?state=game-owner&vr=1&menu=1&at=closeLobby&asked=1', says: "Panel in the headset with the in-game menu open, Owner's PC: the menu on its last lines, Close lobby chosen and its question asked", width: 960, height: 640 },
  { name: 'panel-menu-tables-page', page: 'panel.html?state=four-player&vr=1&menu=1&page=tables', says: "Panel in the headset with the in-game menu open on its Change table page, Owner's PC: the page names itself in the heading", width: 960, height: 640 },
  { name: 'panel-menu-volume-chosen', page: 'panel.html?state=four-starter&vr=1&menu=1&at=voice', says: "Panel in the headset with the in-game menu open, Owner's PC: Voice volume chosen (its - and + for a pointer)", width: 960, height: 640 },
  { name: 'panel-menu-desktop-long-away-question', page: 'panel.html?state=long-away-question&vr=0&menu=1&at=awayEnd&asked=1', says: "Panel window on the desktop with the in-game menu open, Owner's PC: End Krobs…'s ball chosen and its question asked; the player it is about has a name of 64 characters", width: 480, height: 720 },
  { name: 'panel-menu-desktop-away-question', page: 'panel.html?state=away-question&vr=0&menu=1&at=awayEnd&asked=1', says: "Panel window on the desktop with the in-game menu open, Owner's PC: End Krobs' ball chosen and its question asked", width: 480, height: 720 },
  ...BOARD.map((s) => ({ name: `scoreboard-${s}`, page: `scoreboard.html?state=${s}`, says: `Scoreboard card in the headset (the grey stands for the game behind it), ${who(s)}'s PC: ${says(s)}`, width: 512, height: 384 })),
];

/** The in-game menu as text, three states to a picture: every line, its id, what it asks first, why it is off. */
const MENUS = [
  ['lobby', ['four-starter', 'four-player', 'four-watcher']],
  ['start', ['alone', 'start-countdown', 'start-waits-table']],
  ['game', ['game-up', 'game-waiting', 'game-owner']],
  ['between', ['between', 'between-newmatch', 'game-watcher']],
  ['away', ['waited-for', 'away-question', 'host-away']],
  ['more', ['given-up-me', 'host-kept-quit', 'table-changing']],
  ['long-name', ['long-game', 'long-away-question', 'long-between']],
] as const;
/** "Owner's PC, Krobs's PC and Chuck's PC": the PCs of the states of one picture, each once. */
const pcs = (states: readonly string[]): string => {
  const n = [...new Set(states.map((x) => `${who(x)}'s PC`))];
  return n.length <= 1 ? (n[0] ?? '') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
};
const menus: Shot[] = MENUS.map(([name, states]) => ({ name: `menu-text-${name}`, page: `menu.html?states=${states.join(',')}`, says: `In-game menu as text, ${pcs(states)}: ${states.join(', ')} (each line, its id, what it asks first, why it is off)`, width: 12 + states.length * 412, height: 400 }));

/** The panel pictures, six to a sheet at half size (three across). */
const panelSheet = (name: string, states: string[], vr = true): Shot => ({
  name: `sheet-panel-${name}`,
  page: `sheet.html?page=panel.html&states=${states.map(encodeURIComponent).join(',')}&w=${vr ? 960 : 480}&h=${vr ? 640 : 720}&zoom=${vr ? 0.5 : 0.75}&more=${encodeURIComponent(vr ? 'vr=1' : 'vr=0')}`,
  says: `Panel, side by side: ${states.join(', ')}`,
  width: vr ? 3 * 486 : 4 * 366,
  height: 400,
});
SHEETS.push(
  panelSheet('lobby', PANEL_VR.slice(0, 6)),
  panelSheet('start', PANEL_VR.slice(6, 12)),
  panelSheet('game', PANEL_VR.slice(12, 18)),
  panelSheet('game-2', PANEL_VR.slice(18, 24)),
  panelSheet('offer', PANEL_VR.slice(24)),
  panelSheet('desktop', PANEL_DESKTOP.slice(0, 4), false),
  panelSheet('desktop-2', PANEL_DESKTOP.slice(4), false),
  panelSheet('menu', [...PANEL_MENU.map((x) => `${x}~~menu=1`), 'game-owner~~menu=1&at=closeLobby&asked=1']),
  panelSheet('menu-desktop', ['away-question~~menu=1&at=awayEnd&asked=1', 'long-away-question~~menu=1&at=awayEnd&asked=1'], false),
  { name: 'sheet-scoreboard-1', page: `sheet.html?page=scoreboard.html&states=${BOARD.slice(0, 3).join(',')}&w=512&h=384`, says: 'Scoreboards side by side', width: 3 * 518, height: 420 },
  { name: 'sheet-scoreboard-2', page: `sheet.html?page=scoreboard.html&states=${BOARD.slice(3, 6).join(',')}&w=512&h=384`, says: 'Scoreboards side by side', width: 3 * 518, height: 420 },
  { name: 'sheet-scoreboard-3', page: `sheet.html?page=scoreboard.html&states=${BOARD.slice(6).join(',')}&w=512&h=384`, says: 'Scoreboards side by side', width: 3 * 518, height: 420 },
);



export const SHOTS: Shot[] = [
  ...tab,
  ...panel,
  ...menus,
  // A member who is not in a game leaves with one press; the question is asked of a player during their own game.
  pressed('ask-leave', 'game-waiting', ['Leave lobby'], 'Leave lobby was pressed by a player of the game: the question'),
  pressed('ask-close', 'four-starter', ['Close lobby'], "Close lobby was pressed on the lobby's PC: the question"),
  pressed('ask-give-up', 'game-waiting', ['Give up this game'], 'Give up this game was pressed: the question'),
  pressed('ask-end-ball', 'game-up', ['End my ball'], 'End my ball was pressed: the question'),
  pressed('ask-end-everyone', 'game-owner', ['End match for everyone'], "End match for everyone was pressed on the lobby's PC: the question"),
  pressed('ask-pass', 'game-owner', ['Pass the turn'], "Pass the turn was pressed on the lobby's PC: the question"),
  pressed('ask-play-on', 'waited-for', ['Play on without Chuck'], 'Play on without Chuck was pressed: the question'),
  pressed('ask-new-match', 'between-newmatch', ['Start a new match'], 'Start a new match was pressed: the question'),
  pressed('picker', 'four-player', ['Change table…'], 'Change table was pressed: the picker'),
  pressed('picker-chosen', 'four-player', ['Change table…', 'select:Congo'], 'A table was chosen in the picker: Change table can be pressed'),
  pressed('ask-change-table', 'between', ['Change table…', 'select:Congo', 'Change table'], 'Change table was pressed between games: the question, which says that the open match ends'),
  pressed('ask-first-table', 'no-table-yet', ['Change table…', 'select:Congo', 'Change table'], 'A first table is picked in a lobby that has none yet: the question'),
  pressed('pick-asking', 'four-player', ['Change table…', 'select:Congo', 'Change table', 'Change table'], "A member confirmed a pick: the lobby's PC is asked, and has not answered yet", '&pick=wait'),
  pressed('pick-refused', 'four-player', ['Change table…', 'select:Congo', 'Change table', 'Change table'], "A member's pick was refused by the lobby's PC: its sentence, under the table", '&pick=refused'),
  pressed('picker-empty', 'four-player', ['Change table…'], 'Change table was pressed on a PC that knows no table: the picker says so', '&tables=0'),
];
