/**
 * Ghost match (WORK A19.5): the arithmetic and the shapes of a ghost's sound (`ghost-sound.ts`).
 */
import { describe, expect, it } from 'vitest';
import { FORK_WATCH_DELAY_MS } from '../launch/vpx-launch.js';
import { GHOST_SOUND, ghostFilePos, ghostOffsetMs, ghostRecordEventFrom, ghostStartedFrom, ghostStartPlan, ghostSyncStep } from './ghost-sound.js';

describe('a ghost`s sound: the numbers', () => {
  it('the watch delay is the one the Castcade VPX build is started with, and the files are under 1 MB a minute', () => {
    expect(GHOST_SOUND.watchDelayMs).toBe(FORK_WATCH_DELAY_MS);
    expect(GHOST_SOUND.mime).toBe('audio/webm;codecs=opus');
    const mbAMinute = ((GHOST_SOUND.tableBps + GHOST_SOUND.voiceBps) / 8) * 60 / 1e6;
    expect(mbAMinute).toBeCloseTo(0.96, 2);
  });

  it('offsetMs: the recorder`s start minus the turn`s KEYFRAME on the wall clock; negative when the sound began first', () => {
    // The stream began at 1 000 000 on the wall clock; the turn's KEYFRAME is 93.5 s into it.
    expect(ghostOffsetMs(1_093_488, 1_000_000, 93_500_000)).toBe(-12);
    expect(ghostOffsetMs(1_093_520.4, 1_000_000, 93_500_000)).toBe(20);
    expect(ghostOffsetMs(1_000_000, 1_000_000, 0)).toBe(0);
  });
});

describe('a ghost`s sound: where the file is against the turn`s clock', () => {
  const pos = (p: number, offsetMs: number, lagMs = 60): number => ghostFilePos(p, offsetMs, lagMs, 100);

  it('f = P − watch delay − offset + lag', () => {
    // The turn starts; the recorder had started 12 ms before the KEYFRAME: the file begins 28 ms from now.
    expect(pos(0, -12)).toBe(-28);
    // 28 ms later it is at its start.
    expect(pos(28, -12)).toBe(0);
    // A recorder that started 300 ms after the KEYFRAME: the picture runs 340 ms before the file has anything.
    expect(pos(0, 300)).toBe(-340);
    // Ten seconds in, the file is ten seconds in (less the 28).
    expect(pos(10_000, -12)).toBe(9_972);
    // The picture is the recorded moment P − 100, and the file's time f holds the moment offset + f − lag: the same.
    const p = 5_000;
    const f = pos(p, -12);
    expect(-12 + f - 60).toBe(p - 100);
  });

  it('the start: wait for a file that has not begun, start one that is a little late at 0, start inside one that is far in', () => {
    expect(ghostStartPlan(-28, 250)).toEqual({ waitMs: 28, seekMs: 0 });
    expect(ghostStartPlan(0, 250)).toEqual({ waitMs: 0, seekMs: 0 });
    expect(ghostStartPlan(40, 250)).toEqual({ waitMs: 0, seekMs: 0 });
    // A turn that follows on from the one before: its clock starts at the gap, 800 ms.
    expect(ghostStartPlan(pos(800, 5), 250)).toEqual({ waitMs: 0, seekMs: 755 });
    expect(ghostStartPlan(Number.NaN, 250)).toEqual({ waitMs: 0, seekMs: 0 });
  });

  it('the sync step: left alone when close, a little faster or slower when off, put in place when far off', () => {
    const c = GHOST_SOUND;
    expect(ghostSyncStep(0, c)).toEqual({ rate: 1, seek: false });
    expect(ghostSyncStep(30, c)).toEqual({ rate: 1, seek: false });
    expect(ghostSyncStep(-30, c)).toEqual({ rate: 1, seek: false });
    // Behind: faster. Ahead: slower.
    expect(ghostSyncStep(80, c)).toEqual({ rate: 1.05, seek: false });
    expect(ghostSyncStep(-80, c)).toEqual({ rate: 0.95, seek: false });
    expect(ghostSyncStep(751, c)).toEqual({ rate: 1, seek: true });
    expect(ghostSyncStep(-2_000, c)).toEqual({ rate: 1, seek: true });
    expect(ghostSyncStep(Number.NaN, c)).toEqual({ rate: 1, seek: false });
    // One look at 5 % takes out less than the dead band is wide: the step never swings past it.
    expect(c.syncMs * c.syncRate).toBeLessThan(c.syncDeadMs);
  });

  it('the page`s helpers are self-contained: they run from their own source, as the page runs them', () => {
    for (const f of [ghostFilePos, ghostStartPlan, ghostSyncStep]) {
      const again = new Function(`return (${f.toString()});`)() as (...a: unknown[]) => unknown;
      expect(typeof again).toBe('function');
    }
    const filePos = new Function(`return (${ghostFilePos.toString()});`)() as typeof ghostFilePos;
    expect(filePos(1_000, -12, 60, 100)).toBe(972);
  });
});

describe('a ghost`s sound: what the page says is checked for shape', () => {
  it('a take that started', () => {
    expect(ghostStartedFrom({ take: 2, table: 1_700_000_000_123, voice: null, error: null })).toEqual({ take: 2, table: 1_700_000_000_123, voice: null, error: null });
    expect(ghostStartedFrom({ take: 0, table: 'now', voice: -1, error: 'unsupported' })).toEqual({ take: 0, table: null, voice: null, error: 'unsupported' });
    expect(ghostStartedFrom({ take: -1 })).toBeNull();
    expect(ghostStartedFrom(null)).toBeNull();
    expect(ghostStartedFrom('take 1')).toBeNull();
  });

  it('a piece of a file, and a file`s end', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(ghostRecordEventFrom('data', { take: 1, kind: 'table', bytes })).toEqual({ type: 'data', take: 1, kind: 'table', bytes });
    expect(ghostRecordEventFrom('data', { take: 1, kind: 'table', bytes: new Uint8Array(0) })).toBeNull();
    expect(ghostRecordEventFrom('data', { take: 1, kind: 'table', bytes: [1, 2, 3] })).toBeNull();
    expect(ghostRecordEventFrom('data', { take: 1, kind: 'video', bytes })).toBeNull();
    expect(ghostRecordEventFrom('end', { take: 1, kind: 'voice', error: null })).toEqual({ type: 'end', take: 1, kind: 'voice', error: null });
    expect(ghostRecordEventFrom('end', { take: 1, kind: 'voice', error: 'the recorder stopped' })).toEqual({ type: 'end', take: 1, kind: 'voice', error: 'the recorder stopped' });
    expect(ghostRecordEventFrom('end', { take: 1.5, kind: 'voice' })).toBeNull();
  });
});
