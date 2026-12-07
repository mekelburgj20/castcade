/**
 * D8.12 (2026-11-15): the corner scoreboard. The owner: "a permanent scoreboard panel showing in the top right of the
 * VR pov display - not in the way of the table feed - but that shows the current scores. I'd also like to see a tally
 * of total games played during the match session and how many wins each player has."
 *
 * A second, small offscreen page beside the match panel (`panel-page.ts`): no media, no controls, only the panel state
 * the match panel gets, drawn as a card: the game and the ball, each player's name and score in turn order with the
 * player who is up marked, and the session tally. `rtc-host.ts` opens it with the headset panel and hands its paint to
 * the OpenXR layer as `CVB1` frames (`vr-layer.ts`, pipe protocol 4), which draws it as a small quad while the mode on
 * screen is hidden (this player's own ball) or theater (vr-layer/README.md "The scoreboard"): since D8.12.3
 * (2026-11-21, layer 0.8.0) at a fixed place in the room, up and to the side of where the head faced when the table
 * opened, or, by the Match tab's setting and with an older layer, head-locked in a top corner of the view as D8.12
 * drew it. The page's background is transparent: the card hugs its rows at the bottom of the frame, so two players
 * make a short card and four a taller one on the same quad.
 *
 * The helpers are embedded in the page as their source text (`toString`), like the match panel's: keep them
 * self-contained (no imports, no closures over this module).
 */
import type { PanelState, ScoreboardCorner } from './match-media-types.js';
import { kitCss } from './aw-kit.js';

export type { ScoreboardCorner };

/** main -> page: the `PanelState` (the same object the match panel gets). */
export const SCOREBOARD_CHANNEL = 'castcade-scoreboard:state';
/** page -> main: the page's script ran and listens. */
export const SCOREBOARD_READY_CHANNEL = 'castcade-scoreboard:ready';

/**
 * The page's size in pixels: 4:3, the tallest frame the layer's placement allows for (vr-layer/src/layer.cpp
 * kScoreboardWidthM: 0.32 m wide at 1 m, about 28 pixels a degree, close to a Quest 3's own).
 */
export const SCOREBOARD_SIZE = { width: 512, height: 384 } as const;

export interface ScoreboardRow {
  name: string;
  score: string;
  /** This player's ball now. */
  up: boolean;
  /**
   * A18 (2026-11-24): this player is not on the match's control link right now (the panel's `disconnected` flag). The
   * match goes on without a pause while it is somebody else's ball, so this card, which is all the player who is up
   * sees of the match, is where it shows: the row is dimmed and says AWAY.
   */
  away: boolean;
  /** A18.2 (2026-12-07): this player is out of the game being played (the panel's `out` flag): dimmed as AWAY is, and says OUT. */
  out?: boolean;
}

export interface ScoreboardView {
  /** `GAME 3 · BALL 2 OF 3`, `PAUSED · GAME 3 · BALL 2 OF 3`, `KROBS AWAY · GAME 3 · BALL 2 OF 3` (A17 step 4), `LOBBY PC AWAY · GAME 3 · BALL 2 OF 3` (step 9), `GAME 3 OVER`. */
  title: string;
  /** The players in turn order (the controller's), never re-sorted: a row does not jump while a score climbs. */
  rows: ScoreboardRow[];
  /** `18 GAMES PLAYED · MekelburgJ 10 · Krobs 8`. */
  tally: string;
}

/**
 * The final review (finding 10): a name as it is shown in a header or a sentence: cut to `max` characters, the last an
 * ellipsis. The page embeds its helpers by their source text, and a helper can only call what is defined in its own
 * file: this is `match/short-name.ts`, word for word (held equal by panel-page.test.ts).
 */
export function shortName(name: string, max = 24): string {
  const chars = Array.from(String(name));
  return chars.length <= max ? String(name) : chars.slice(0, Math.max(1, max - 1)).join('') + '…';
}

/**
 * The session tally: games finished in this match and each player's wins, in turn order: `18 GAMES PLAYED ·
 * MekelburgJ 10 · Krobs 8`. Before the first result every count is 0. A player the series does not list yet (joined
 * since the last result) has 0 wins.
 */
export function tallyText(s: Pick<PanelState, 'players' | 'series'>): string {
  const series = s.series || [];
  let games = 0;
  for (const x of series) if (x.games > games) games = x.games;
  const wins = s.players.map((p) => {
    const sr = series.find((x) => x.id === p.id);
    return shortName(p.name, 14) + ' ' + (sr ? sr.wins : 0);
  });
  return [games + (games === 1 ? ' GAME PLAYED' : ' GAMES PLAYED'), ...wins].join(' · ');
}

/**
 * What the scoreboard shows for a panel state, or null for nothing (no match yet: the lobby has no scores). The
 * match host asks the layer for the scoreboard on the same rule (`scoreboardWanted`), so a null here is never drawn.
 */
export function scoreboardView(s: PanelState | null): ScoreboardView | null {
  if (!s || s.phase === 'idle' || s.players.length === 0) return null;
  const game = typeof s.game === 'number' && s.game > 0 ? s.game : 1;
  let title = 'GAME ' + game;
  if (s.phase === 'over') title += ' OVER';
  else if (s.ball !== null) title += ' · BALL ' + s.ball + ' OF ' + s.ballsPerGame;
  if (s.phase === 'paused') {
    // A17 step 4 (2026-11-24): a pause for the player who is up, read by somebody who watches them: that player is
    // away from the host and may well be playing on, and the watcher keeps the picture while it arrives. The card is
    // then all that says so: `KROBS AWAY · GAME 2 · BALL 1 OF 3`. Any other pause, and the player's own card: PAUSED.
    const up = s.pausedFor && s.pausedFor === s.playerUp && !s.myTurn ? s.players.find((p) => p.id === s.pausedFor) : null;
    // The final review (finding 4): the game waits for a player who does not hold the turn: said by name.
    const waited = !up && s.pausedFor ? s.players.find((p) => p.id === s.pausedFor) : null;
    title = (up ? shortName(up.name, 10).toUpperCase() + ' AWAY' : waited && !s.myTurn ? 'WAITING FOR ' + shortName(waited.name, 10).toUpperCase() : 'PAUSED') + ' · ' + title;
  }
  // A17 step 9 (2026-11-27, design 11.9): the lobby's PC is away (the first of the lobby's rows is its own): the
  // game goes on under the player who is up, and this card is all that player sees of it.
  const lobbyPc = s.members && s.members.length > 0 ? s.members[0] : null;
  if (lobbyPc && lobbyPc.flags.indexOf('away') >= 0 && title.indexOf(' AWAY · ') < 0) title = 'LOBBY PC AWAY · ' + title.replace(/^PAUSED · /, '');
  const rows = s.players.map((p) => {
    const out = s.phase !== 'over' && (p.flags || []).indexOf('out') >= 0;
    const row: ScoreboardRow = {
      // The final review (finding 10): cut so that AWAY beside it and the score keep their room.
      name: shortName(p.name, 11),
      score: p.score === null ? '–' : p.score.toLocaleString('en-US'),
      up: s.phase !== 'over' && p.isUp,
      away: out || (s.phase !== 'over' && (p.flags || []).indexOf('disconnected') >= 0),
    };
    // A18.2: out of the game: dimmed as AWAY is, and says OUT (the key only then).
    if (out) row.out = true;
    return row;
  });
  return { title, rows, tally: tallyText(s) };
}

/**
 * D8.12: whether the headset should carry the scoreboard for this panel state: a match is on (not the lobby) and the
 * Match tab's setting is on. The layer itself leaves it out while the full panel is up (the panel shows the scores).
 */
export function scoreboardWanted(s: Pick<PanelState, 'phase'> | null, enabled: boolean): boolean {
  return enabled && s !== null && s.phase !== 'idle';
}

const HELPERS = [shortName, tallyText, scoreboardView];

/** The page: a transparent 512x384 frame with the card at its bottom edge. */
export function scoreboardPageHtml(): string {
  const helpers = HELPERS.map((f) => f.toString()).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Castcade scoreboard</title>
<style>${kitCss()}</style>
<style>
  /* The Arcaid look (2026-11-25): the kit's panel (its edge and top light bar) over the game; the kit's board (the
     name in the UI face at 700, as before, the score in Orbitron; the player who is up in cyan). Every size is what it was before. The
     card is a little darker than before (the kit's panel, 0.86 of the canvas) so its text keeps 4.5:1 over a bright table. */
  /* 2026-12-07 (the owner: "Push the Arcaid theme further"), as the match panel around it: the kit's slab with its
     double neon edge and the pink-to-cyan light bar lit, the logo's pink triangle beside the game line in tracked caps
     (the kit's label), and the player who is up as the panel's lit lane: the chrome pinball beside the name, the score
     glowing. Glowing words keep a keyline of the canvas round the letters (the first text-shadow). Nothing moves. */
  :root { --card: color-mix(in srgb, var(--aw-canvas) 86%, transparent); --text: var(--aw-ice); --dim: var(--aw-chrome); --up: var(--aw-cyan);
    --keyline: 0 0 1.5px var(--aw-canvas), 0 0 1.5px var(--aw-canvas);
    --ball: radial-gradient(circle at 34% 30%, var(--aw-ice), var(--aw-ice) 10%, var(--aw-chrome) 32%, var(--aw-gunmetal) 66%, var(--aw-canvas)); }
  * { box-sizing: border-box; margin: 0; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; color: var(--text);
    font-family: var(--aw-font-ui); font-weight: 700; -webkit-font-smoothing: antialiased; }
  body { display: flex; flex-direction: column; justify-content: flex-end; padding: 8px 6px 4px; }
  #card { position: relative; background: linear-gradient(180deg, color-mix(in srgb, var(--aw-cyan) 9%, var(--card)), var(--card) 60%); border-radius: 14px; padding: 14px 16px 12px; display: grid; gap: 6px;
    box-shadow: 0 0 18px -4px color-mix(in srgb, var(--aw-cyan) 60%, transparent); }
  /* The neon edge: an outer line and a thinner inner line, as in the logo. */
  #card::after { content: ""; position: absolute; inset: 0; border-radius: inherit; pointer-events: none;
    border: 2px solid color-mix(in srgb, var(--aw-cyan) 85%, transparent);
    box-shadow: inset 0 0 0 4px color-mix(in srgb, var(--aw-canvas) 88%, transparent), inset 0 0 0 5.5px color-mix(in srgb, var(--aw-cyan) 38%, transparent); }
  #card::before { content: ""; position: absolute; left: 24px; right: 24px; top: -1px; height: 4px; border-radius: 4px; z-index: 1;
    background: linear-gradient(90deg, var(--aw-pink), var(--aw-cyan)); box-shadow: 0 0 14px color-mix(in srgb, var(--aw-cyan) 75%, transparent), 0 0 6px color-mix(in srgb, var(--aw-pink) 70%, transparent); }
  #card.off { display: none; }
  #top { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
  #mark { flex: none; width: 26px; height: 26px; overflow: visible; filter: drop-shadow(0 0 5px var(--aw-pink)); }
  #mark polygon { fill: none; stroke: var(--aw-pink); stroke-linejoin: round; }
  #mark .outer { stroke-width: 2; } #mark .inner { stroke-width: 1.1; opacity: 0.7; }
  #title { min-width: 0; overflow-wrap: anywhere; font-size: 21px; line-height: 1.25; letter-spacing: 0.14em; color: var(--up);
    text-shadow: var(--keyline), 0 0 8px color-mix(in srgb, var(--aw-cyan) 55%, transparent); }
  #rows { display: grid; gap: 4px; }
  .row { position: relative; display: grid; grid-template-columns: 24px minmax(0, 1fr) auto; gap: 6px; align-items: baseline; font-size: 30px; line-height: 1.25;
    margin: 0 -8px; padding: 1px 8px; border-radius: 8px; }
  .row .mark { position: relative; align-self: center; height: 20px; }
  .row .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row .score { font-family: var(--aw-font-display); font-weight: 700; font-variant-numeric: tabular-nums; }
  /* The player who is up: the lit lane, its neon line, the chrome pinball in the mark's place, the score glowing. */
  .row.up { text-shadow: var(--keyline);
    background: linear-gradient(90deg, color-mix(in srgb, var(--aw-cyan) 38%, transparent), color-mix(in srgb, var(--aw-cyan) 12%, transparent) 60%, color-mix(in srgb, var(--aw-cyan) 5%, transparent));
    box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--aw-cyan) 90%, transparent), 0 0 12px color-mix(in srgb, var(--aw-cyan) 45%, transparent); }
  .row.up .mark::before { content: ""; position: absolute; left: 0; top: 0; width: 20px; height: 20px; border-radius: 50%; background: var(--ball);
    box-shadow: 0 2px 4px color-mix(in srgb, var(--aw-canvas) 85%, transparent), 0 0 9px color-mix(in srgb, var(--aw-cyan) 85%, transparent); }
  .row.up .score { font-weight: 900; text-shadow: var(--keyline), 0 0 9px color-mix(in srgb, var(--aw-cyan) 90%, transparent), 0 0 20px color-mix(in srgb, var(--aw-cyan) 45%, transparent); }
  .row.away .name, .row.away .score { color: var(--dim); }
  .row.away .score { text-shadow: var(--keyline); }
  .row .name small { font-size: 16px; letter-spacing: 0.14em; margin-left: 8px; color: var(--dim); }
  #tally { font-size: 20px; line-height: 1.3; color: var(--dim); border-top: 2px solid var(--aw-divider); padding-top: 6px; }
</style></head>
<body>
<div id="card" class="off"><div id="top"><svg id="mark" viewBox="0 0 32 32" aria-hidden="true"><polygon class="outer" points="13.1,3.3 29.3,21.3 5.6,26.4"/><polygon class="inner" points="14.1,8 24.8,19.9 9.1,23.2"/></svg><div id="title"></div></div><div id="rows"></div><div id="tally"></div></div>
<script>
'use strict';
const { ipcRenderer } = require('electron');
const STATE = ${JSON.stringify(SCOREBOARD_CHANNEL)};
const READY = ${JSON.stringify(SCOREBOARD_READY_CHANNEL)};
${helpers}
${PAGE_SCRIPT}
</script>
</body></html>
`;
}

/** The page's own logic (plain JS; no template literals, so nothing here is interpolated by the TS template above). */
const PAGE_SCRIPT = String.raw`
const $ = (id) => document.getElementById(id);
function render(state) {
  const view = scoreboardView(state);
  $('card').className = view ? '' : 'off';
  $('title').textContent = view ? view.title : '';
  $('tally').textContent = view ? view.tally : '';
  const rows = $('rows');
  rows.replaceChildren();
  for (const r of view ? view.rows : []) {
    const el = document.createElement('div');
    el.className = 'row' + (r.up ? ' up' : '') + (r.away ? ' away' : '');
    const mark = document.createElement('span');
    // The player who is up: the chrome pinball is drawn in this place (the style's .row.up .mark).
    mark.className = 'mark';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = r.name;
    if (r.away) {
      const tag = document.createElement('small');
      tag.textContent = r.out ? 'OUT' : 'AWAY';
      name.appendChild(tag);
    }
    const score = document.createElement('span');
    score.className = 'score';
    score.textContent = r.score;
    el.append(mark, name, score);
    rows.appendChild(el);
  }
}
ipcRenderer.on(STATE, (_e, state) => render(state));
render(null);
ipcRenderer.send(READY);
`;
