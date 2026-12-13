/**
 * D2.8 (2026-11-01): when this rig's table is muted, tapped and when the others' tables are played. Architecture B
 * runs one VPX per player, so each rig hears its own table unless told otherwise (the owner's first run on 0.2.28: his
 * own table, and his own game-end sounds, all through Krobs' turn). Pure: the match host feeds it the panel state and
 * the Match tab's three settings, and drives the helper (`audio-helper.ts`) and the panel page from the answer.
 *
 *   - mute mine: the match is playing or paused and it is not my ball (another player is up, or the gap between grants);
 *   - tap mine: it is my ball (this rig sends video then, and now its table's sound with it);
 *   - play the table of: the player up, when that is not me;
 *   - level mine (D2.10, 2026-11-05): while it is my ball, my own VPX's session volume is set to `myTableWhileUp`
 *     percent when that is under 100 (the helper's `level`), so my voice chat sits over my table; 100 leaves it alone,
 *     and leaving the up state restores it (`unlevel`).
 *
 * The lobby (`idle`), the result (`over`) and no match at all mute nothing, tap nothing and level nothing.
 *
 * A16.2.2 (2026-11-16): during an initials hold (`now.initialsHold`: this player's finished game made the machine's
 * high-score list and their table is held for the initials, controller.ts) my own table is never muted, whoever is up:
 * the initials entry is heard as well as seen. It is not tapped (the others hear the player up, not my initials), and
 * the up player's table goes on playing beside mine: the two do not exclude each other (mine is VPX's own output, the
 * other's is the panel page's), so nothing has to give way. My table is left at its own volume (no `levelMine`).
 *
 * A17 step 7 (2026-11-25, alpha-match.md section 11.3): `now.ownGame`: this player is in a game of their own while a
 * game of the match is played (a watcher who was playing alone when it started). They keep their own table's sound
 * until that game ends (the caller sets `initialsHold` for it too, which keeps the table unmuted), and here the
 * table of the player who is up is not played over it.
 *
 * Ghost match (WORK A19.5, docs/design/ghost-match.md §3.4): `now.recording`: a game on this PC is being recorded as
 * a ghost. The tap is then on for the whole recording, in every phase and whoever is up (the lobby of one a ghost is
 * recorded in is `idle`, where nothing else taps), and the page records what it brings (`recordMine`). Nothing else
 * changes: the tap only listens (a process loopback beside VPX's own output), so the player hears their table as
 * before, at its own volume; what is sent to other players still follows `tapMine` alone; and the helper's state
 * file, which is about what it muted, has nothing to remember of a tap.
 */
import type { MatchPlayerId, PanelState } from './match-media-types.js';

/** The Match tab's table-sound settings (match settings, `<userData>/match.json`); all default on. */
export interface TableAudioSettings {
  /** "Table sound: mute mine while others play". */
  tableMuteMine: boolean;
  /** "Send my table's sound". */
  tableSendMine: boolean;
  /** "Hear the other table". */
  tableHearOthers: boolean;
  /** D2.10: "My table while I play", 10–100 percent; 100 (or absent, in callers from before D2.10) levels nothing. */
  myTableWhileUp?: number;
}

export interface TableAudioPlan {
  muteMine: boolean;
  tapMine: boolean;
  playTableOf: MatchPlayerId | null;
  /** D2.10: the percent to set my VPX's sessions to while I am up, or null for untouched. */
  levelMine: number | null;
  /**
   * Ghost match: this rig's table is tapped for a ghost's recording, whatever the turn: the helper taps and the page
   * records, and nothing more is sent to anybody than `tapMine` says. Absent unless a recording runs.
   */
  recordMine?: true;
}

export const NO_TABLE_AUDIO: TableAudioPlan = { muteMine: false, tapMine: false, playTableOf: null, levelMine: null };

export function tableAudioPlan(
  panel: Pick<PanelState, 'phase' | 'myTurn' | 'playerUp'> | null,
  s: TableAudioSettings,
  now: { initialsHold?: boolean; ownGame?: boolean; recording?: boolean } = {},
): TableAudioPlan {
  const plan = turnPlan(panel, s, now);
  // Ghost match: the recording holds the tap on over whatever the turn says.
  return now.recording ? { ...plan, recordMine: true } : plan;
}

function turnPlan(panel: Pick<PanelState, 'phase' | 'myTurn' | 'playerUp'> | null, s: TableAudioSettings, now: { initialsHold?: boolean; ownGame?: boolean }): TableAudioPlan {
  if (!panel || (panel.phase !== 'playing' && panel.phase !== 'paused')) return NO_TABLE_AUDIO;
  if (panel.myTurn) return { muteMine: false, tapMine: s.tableSendMine, playTableOf: null, levelMine: levelFor(s.myTableWhileUp) };
  // A16.2.2: an initials hold keeps my own table audible to me; everything else follows the turn.
  return { muteMine: s.tableMuteMine && !now.initialsHold, tapMine: false, playTableOf: s.tableHearOthers && !now.ownGame ? panel.playerUp : null, levelMine: null };
}

/** Whether the helper taps this rig's VPX: to send its sound to the others, or to record it for a ghost. */
export function tapWanted(plan: TableAudioPlan): boolean {
  return plan.tapMine || plan.recordMine === true;
}

/** D2.10: the level to ask for from the setting: a whole percent in 10–99, else null (100 and above, or no setting, is untouched). */
export function levelFor(myTableWhileUp: number | undefined): number | null {
  if (typeof myTableWhileUp !== 'number' || !Number.isFinite(myTableWhileUp)) return null;
  const pct = Math.round(myTableWhileUp);
  return pct >= 100 ? null : Math.max(10, pct);
}

/**
 * The VPX process the match uses: the capture's window pid (the "Visual Pinball Player" window being sent) when there
 * is one, else the pid the witness saw launch. Null when neither knows one (nothing is muted or tapped then).
 */
export function tableAudioPid(capturePid: number | null | undefined, launchPid: number | null | undefined): number | null {
  const ok = (p: number | null | undefined): p is number => typeof p === 'number' && Number.isInteger(p) && p > 0;
  if (ok(capturePid)) return capturePid;
  return ok(launchPid) ? launchPid : null;
}
