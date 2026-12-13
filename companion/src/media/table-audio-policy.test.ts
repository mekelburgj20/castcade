import { describe, expect, it } from 'vitest';
import type { PanelState } from './match-media-types.js';
import { levelFor, NO_TABLE_AUDIO, tableAudioPid, tableAudioPlan, tapWanted, type TableAudioSettings } from './table-audio-policy.js';

const ON: TableAudioSettings = { tableMuteMine: true, tableSendMine: true, tableHearOthers: true };
const p = (phase: PanelState['phase'], myTurn: boolean, playerUp: string | null) => ({ phase, myTurn, playerUp });

describe('tableAudioPlan (D2.8)', () => {
  it('another player up: mute mine, play theirs', () => {
    expect(tableAudioPlan(p('playing', false, 'krobs'), ON)).toEqual({ muteMine: true, tapMine: false, playTableOf: 'krobs', levelMine: null });
  });

  it('my ball: tap mine, mute nothing, play nobody', () => {
    expect(tableAudioPlan(p('playing', true, 'me'), ON)).toEqual({ muteMine: false, tapMine: true, playTableOf: null, levelMine: null });
  });

  it('paused keeps the turn: still muted on their ball, still tapping on mine', () => {
    expect(tableAudioPlan(p('paused', false, 'krobs'), ON)).toEqual({ muteMine: true, tapMine: false, playTableOf: 'krobs', levelMine: null });
    expect(tableAudioPlan(p('paused', true, 'me'), ON)).toMatchObject({ tapMine: true, muteMine: false });
  });

  it('between grants (nobody up) while playing: mine stays muted (my game-end sounds included), nobody plays', () => {
    expect(tableAudioPlan(p('playing', false, null), ON)).toEqual({ muteMine: true, tapMine: false, playTableOf: null, levelMine: null });
  });

  it('D2.10: my table while I play: levelled on my ball only (also with sending off), untouched at 100 or without the setting', () => {
    const quiet = { ...ON, myTableWhileUp: 40 };
    expect(tableAudioPlan(p('playing', true, 'me'), quiet)).toEqual({ muteMine: false, tapMine: true, playTableOf: null, levelMine: 40 });
    expect(tableAudioPlan(p('paused', true, 'me'), quiet).levelMine).toBe(40);
    expect(tableAudioPlan(p('playing', true, 'me'), { ...quiet, tableSendMine: false }).levelMine).toBe(40);
    expect(tableAudioPlan(p('playing', false, 'krobs'), quiet).levelMine).toBeNull();
    expect(tableAudioPlan(p('idle', false, null), quiet)).toEqual(NO_TABLE_AUDIO);
    expect(tableAudioPlan(p('playing', true, 'me'), { ...ON, myTableWhileUp: 100 }).levelMine).toBeNull();
    expect(tableAudioPlan(p('playing', true, 'me'), ON).levelMine).toBeNull();
    expect(levelFor(99.6)).toBeNull();
    expect(levelFor(55.4)).toBe(55);
    expect(levelFor(3)).toBe(10);
    expect(levelFor(Number.NaN)).toBeNull();
    expect(levelFor(undefined)).toBeNull();
  });

  it('the lobby, the result and no match touch nothing', () => {
    expect(tableAudioPlan(p('idle', false, null), ON)).toEqual(NO_TABLE_AUDIO);
    expect(tableAudioPlan(p('over', false, null), ON)).toEqual(NO_TABLE_AUDIO);
    expect(tableAudioPlan(null, ON)).toEqual(NO_TABLE_AUDIO);
  });

  it("A16.2.2: an initials hold keeps my own table audible: not muted, not sent, and the up player's table still plays", () => {
    const hold = { initialsHold: true };
    expect(tableAudioPlan(p('playing', false, 'krobs'), ON, hold)).toEqual({ muteMine: false, tapMine: false, playTableOf: 'krobs', levelMine: null });
    expect(tableAudioPlan(p('paused', false, 'krobs'), ON, hold)).toEqual({ muteMine: false, tapMine: false, playTableOf: 'krobs', levelMine: null });
    // The gap between grants: mine is heard, nobody's is played.
    expect(tableAudioPlan(p('playing', false, null), ON, hold)).toEqual({ muteMine: false, tapMine: false, playTableOf: null, levelMine: null });
    // Never levelled (that is for my own ball), and "Hear the other table" off stays off.
    expect(tableAudioPlan(p('playing', false, 'krobs'), { ...ON, myTableWhileUp: 40, tableHearOthers: false }, hold)).toEqual(NO_TABLE_AUDIO);
    // The hold over: the turn rules again. No hold flag at all reads as no hold.
    expect(tableAudioPlan(p('playing', false, 'krobs'), ON, { initialsHold: false }).muteMine).toBe(true);
    expect(tableAudioPlan(p('playing', false, 'krobs'), ON, {}).muteMine).toBe(true);
    // My own ball and the result are what they were.
    expect(tableAudioPlan(p('playing', true, 'me'), ON, hold)).toEqual({ muteMine: false, tapMine: true, playTableOf: null, levelMine: null });
    expect(tableAudioPlan(p('over', false, null), ON, hold)).toEqual(NO_TABLE_AUDIO);
  });

  it('each setting turns its own part off', () => {
    expect(tableAudioPlan(p('playing', false, 'krobs'), { ...ON, tableMuteMine: false })).toEqual({ muteMine: false, tapMine: false, playTableOf: 'krobs', levelMine: null });
    expect(tableAudioPlan(p('playing', false, 'krobs'), { ...ON, tableHearOthers: false })).toEqual({ muteMine: true, tapMine: false, playTableOf: null, levelMine: null });
    expect(tableAudioPlan(p('playing', true, 'me'), { ...ON, tableSendMine: false })).toEqual(NO_TABLE_AUDIO);
  });
});

describe('tableAudioPlan while a ghost is recorded (WORK A19.5)', () => {
  const rec = { recording: true };

  it('the lobby of one a ghost is recorded in: the tap is on, and nothing else is touched', () => {
    const plan = tableAudioPlan(p('idle', false, null), ON, rec);
    expect(plan).toEqual({ muteMine: false, tapMine: false, playTableOf: null, levelMine: null, recordMine: true });
    expect(tapWanted(plan)).toBe(true);
    // The player hears their own table as before: never muted, never turned down, with any setting.
    const quiet = tableAudioPlan(p('idle', false, null), { tableMuteMine: true, tableSendMine: false, tableHearOthers: false, myTableWhileUp: 40 }, rec);
    expect(quiet).toMatchObject({ muteMine: false, levelMine: null, recordMine: true });
    // No match at all (the panel is not up yet), and the result of one: the same.
    expect(tapWanted(tableAudioPlan(null, ON, rec))).toBe(true);
    expect(tapWanted(tableAudioPlan(p('over', false, null), ON, rec))).toBe(true);
  });

  it('without a recording nothing is tapped in the lobby, and the plan has no word of one', () => {
    expect(tapWanted(tableAudioPlan(p('idle', false, null), ON))).toBe(false);
    expect(tapWanted(tableAudioPlan(p('idle', false, null), ON, { recording: false }))).toBe(false);
    expect(tableAudioPlan(p('idle', false, null), ON, { recording: false })).toEqual(NO_TABLE_AUDIO);
    expect(tapWanted(tableAudioPlan(p('playing', true, 'me'), ON))).toBe(true);
    expect(tapWanted(tableAudioPlan(p('playing', false, 'krobs'), ON))).toBe(false);
  });

  it('in a match (Rally): the tap stays on through every turn; what is sent, muted and played follows the turn as before', () => {
    // My ball with "Send my table's sound" off: tapped for the recording, and still not sent.
    const mine = tableAudioPlan(p('playing', true, 'me'), { ...ON, tableSendMine: false }, rec);
    expect(mine).toEqual({ muteMine: false, tapMine: false, playTableOf: null, levelMine: null, recordMine: true });
    expect(tapWanted(mine)).toBe(true);
    // Their ball: mine is muted and theirs plays, as without a recording; the tap is held on.
    expect(tableAudioPlan(p('playing', false, 'krobs'), ON, rec)).toEqual({ muteMine: true, tapMine: false, playTableOf: 'krobs', levelMine: null, recordMine: true });
    expect(tableAudioPlan(p('playing', true, 'me'), { ...ON, myTableWhileUp: 40 }, rec)).toEqual({ muteMine: false, tapMine: true, playTableOf: null, levelMine: 40, recordMine: true });
  });
});

describe('tableAudioPid (D2.8)', () => {
  it('the capture window pid first, else the witness launch pid, else none', () => {
    expect(tableAudioPid(1200, 900)).toBe(1200);
    expect(tableAudioPid(null, 900)).toBe(900);
    expect(tableAudioPid(undefined, undefined)).toBeNull();
    expect(tableAudioPid(0, -1)).toBeNull();
    expect(tableAudioPid(1.5, 900)).toBe(900);
  });
});
