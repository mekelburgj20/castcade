import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { describeNudge, nudgeNotMeasured, nudgeSupport, NudgeTrack, nudgeWire, readNudgeSettings, type PadBatch, type PadSample } from './nudge.js';
import { parsePadLine } from './pad-reader.js';

const XI = '[Player]\nInputApi = 1\nPBWNormalMount = 0\nLRAxisFlip = 1\nUDAxisFlip = 1\n';
const settings = readNudgeSettings(XI);
const T = 1_800_000_000_000;
const HELD = 12000;

const at = (t: number, ly = 0, buttons = 0): PadSample => ({ t: T + t, lx: 0, ly, rx: 0, ry: 0, buttons, lt: 0, rt: 0 });

/** The pad from 0 to `end`, a batch every 250 ms: `ly(t)` and `buttons(t)` read every 10 ms, `t` in milliseconds. */
function feed(track: NudgeTrack, end: number, ly: (t: number) => number, buttons: (t: number) => number = () => 0): void {
  for (let from = 0; from < end; from += 250) {
    const samples = Array.from({ length: 25 }, (_, i) => at(from + i * 10, ly(from + i * 10), buttons(from + i * 10)));
    track.pad({ t: T + from + 250, connected: true, samples });
  }
}
const between = (t: number, a: number, b: number): boolean => t >= a && t < b;

describe('the owner’s probe run (2026-12-26): ball 1 nudged, ball 2 steered', () => {
  const fx = JSON.parse(gunzipSync(readFileSync(fileURLToPath(new URL('../../../fixtures/nudge/congo-two-balls.json.gz', import.meta.url)))).toString()) as {
    ini: string[];
    ended: number;
    ball: number;
    ballEnds: [number, number][];
    scores: number[];
    pad: [number, number, number, number][];
  };
  const track = new NudgeTrack(readNudgeSettings(fx.ini.join('\n')));
  // The journal reaches the companion after the pad here, and before it on another day: only the times count.
  for (let i = 0; i < fx.pad.length; i += 5) {
    const rows = fx.pad.slice(i, i + 5);
    track.pad({ t: T + rows.at(-1)![0], connected: true, samples: rows.map(([t, lx, ly, buttons]) => ({ ...at(t, ly, buttons), lx })) });
  }
  fx.ballEnds.forEach(([t, ball]) => track.ballEnd(T + t, ball));
  fx.scores.forEach((t) => track.scoreMoved(T + t));

  it('finds nothing on the nudged ball', () => {
    const one = track.result(T, T + fx.ballEnds[0]![0]);
    expect(one).toMatchObject({ state: 'measured', holds: [], idle: 0, flag: null });
    expect(one.nudges).toBeGreaterThan(3);
    expect(one.hardest).toBeGreaterThan(10);
  });

  it('flags the steered ball, and only that one', () => {
    const game = track.result(T, T + fx.ended, fx.ball);
    expect(game.seen).toBeGreaterThan(0.99);
    expect(game.holds.length).toBeGreaterThanOrEqual(3);
    expect(new Set(game.holds.map((h) => h.ball))).toEqual(new Set([2]));
    expect(game.holds[0]!.seconds).toBeGreaterThan(15);
    expect(game.holds.reduce((n, h) => n + h.seconds, 0)).toBeGreaterThan(28);
    expect(game.flag).toMatch(/^controller held tilted \d times on ball 2, 3\d\.\d s in all, longest \d+\.\d s$/);
  });
});

describe('NudgeTrack', () => {
  it('counts a tilt held past half a second while somebody plays, with its ball and direction', () => {
    const track = new NudgeTrack(settings);
    feed(track, 10_000, (t) => (between(t, 6000, 8000) ? HELD : 0), (t) => (between(t, 7000, 7100) ? 1 : 0));
    track.ballEnd(T + 5000, 1);
    const r = track.result(T, T + 10_000, 2);
    expect(r).toMatchObject({ state: 'measured', play: 10, idle: 0 });
    expect(r.holds).toHaveLength(1);
    expect(r.holds[0]).toMatchObject({ ball: 2, at: 6 });
    expect(r.holds[0]!.seconds).toBeCloseTo(2, 1);
    expect(Math.abs(r.holds[0]!.up)).toBeCloseTo(r.holds[0]!.mean, 5);
    expect(r.flag).toBe('controller held tilted once on ball 2, 2.0 s in all, longest 2.0 s');
  });

  it('takes strokes to and fro for nudges, however hard', () => {
    const track = new NudgeTrack(settings);
    feed(track, 5000, (t) => (Math.floor(t / 200) % 2 ? 32767 : -32768), (t) => (t % 500 < 50 ? 1 : 0));
    const r = track.result(T, T + 5000);
    expect(r.holds).toEqual([]);
    expect(r.nudges).toBeGreaterThan(20);
  });

  it('does not flag a controller that was put down: no button and no score in it', () => {
    const track = new NudgeTrack(settings);
    feed(track, 10_000, (t) => (between(t, 2000, 9000) ? HELD : 0));
    expect(track.result(T, T + 10_000)).toMatchObject({ holds: [], idle: 1, flag: null });
    track.scoreMoved(T + 4000);
    expect(track.result(T, T + 10_000).holds).toHaveLength(1);
  });

  it('leaves out the time a match table is locked, and what is outside the game', () => {
    const track = new NudgeTrack(settings);
    feed(track, 20_000, (t) => (between(t, 6000, 9000) || between(t, 15_000, 19_000) ? HELD : 0), (t) => (t % 500 < 50 ? 1 : 0));
    track.lock(T + 5000, true);
    track.lock(T + 10_000, false);
    expect(track.result(T, T + 14_000)).toMatchObject({ play: 9, seen: 1, holds: [] });
    expect(track.result(T, T + 20_000).holds).toHaveLength(1);
  });

  it('includes a tilt still held as the game ends', () => {
    const track = new NudgeTrack(settings);
    feed(track, 5000, (t) => (t >= 3000 ? HELD : 0), (t) => (t % 500 < 50 ? 1 : 0));
    expect(track.result(T, T + 5000).holds[0]?.seconds).toBeCloseTo(2, 1);
  });

  it('says how much was read when the controller drops out, and never joins a tilt across the hole', () => {
    const track = new NudgeTrack(settings);
    feed(track, 2000, () => HELD, (t) => (t % 500 < 50 ? 1 : 0));
    track.pad({ t: T + 2250, connected: false, samples: [] });
    track.pad({ t: T + 8250, connected: true, samples: [at(8000, HELD)] });
    const r = track.result(T, T + 8250);
    expect(r.holds.map((h) => Math.round(h.seconds))).toEqual([2]);
    expect(r.seen).toBeCloseTo(2.25 / 8.25, 2);
    expect(describeNudge(r)).toMatch(/controller read for 27% of the play/);
  });

  it('never reads as clean when no controller was read', () => {
    const track = new NudgeTrack(settings);
    expect(track.result(T, T + 5000)).toMatchObject({ state: 'no_pad', seen: 0 });
    track.fail('the controller reader stopped');
    const r = track.result(T, T + 5000);
    expect(r.state).toBe('failed');
    expect(nudgeWire(r)).toBe('{"v":1,"state":"failed","why":"the controller reader stopped"}');
  });

  it('follows the gain VPX has in force, not only the ini’s', () => {
    const track = new NudgeTrack(settings);
    track.engine({ xgain: 1, ygain: 1, xmax: null, ymax: null, deadZone: null });
    feed(track, 5000, () => HELD, (t) => (t % 500 < 50 ? 1 : 0));
    expect(track.result(T, T + 5000).holds).toEqual([]);
  });

  it('reads the sticks the axes are assigned to', () => {
    const track = new NudgeTrack(readNudgeSettings(`${XI}LRAxis = 5\nUDAxis = 4\n`));
    const b = (t: number, buttons: number): PadBatch => ({ t: T + t + 250, connected: true, samples: [{ ...at(t, 30000, buttons), rx: HELD }] });
    for (let t = 0; t < 3000; t += 250) track.pad(b(t, (t / 250) % 2));
    expect(track.result(T, T + 3000).holds).toHaveLength(1);
  });
});

describe('support, wire and reader lines', () => {
  it('follows an XInput stick on 10.8.0 and names what it does not follow', () => {
    expect(nudgeSupport(settings, '10.8.0.2051')).toEqual({ state: 'measured', why: null });
    expect(nudgeSupport(settings, '10.9.0.1').state).toBe('unsupported');
    expect(nudgeSupport(readNudgeSettings('')).state).toBe('unsupported');
    expect(nudgeSupport(readNudgeSettings(`${XI}LRAxis = 3\n`)).state).toBe('unsupported');
    expect(nudgeSupport(readNudgeSettings(`${XI}PBWEnabled = 0\n`)).state).toBe('off');
    expect(nudgeSupport(readNudgeSettings(`${XI}LRAxis = 0\nUDAxis = 0\n`)).state).toBe('off');
  });

  it('lets a table’s own ini win over the main one, and an empty key change nothing', () => {
    expect(readNudgeSettings(`${XI}PBWAccelGainX = 115\n[Other]\nPBWAccelGainX = 3\n[Player]\nPBWAccelGainX = 40\nPBWAccelGainY =\n`)).toMatchObject({ gainX: 40, gainY: 150 });
  });

  it('sends every hold in the counts and the five longest one by one', () => {
    const track = new NudgeTrack(settings);
    feed(track, 20_000, (t) => (t % 2000 < 1000 ? HELD : 0), (t) => (t % 500 < 50 ? 1 : 0));
    const wire = JSON.parse(nudgeWire(track.result(T, T + 20_000))!) as { holds: number; held: number; top: unknown[]; seen: number };
    expect(wire).toMatchObject({ v: 1, state: 'measured', play: 20, seen: 1, holds: 10 });
    expect(wire.held).toBeCloseTo(10, 0);
    expect(wire.top).toHaveLength(5);
    expect(nudgeWire(null)).toBeNull();
    expect(nudgeWire(nudgeNotMeasured('off', 'x'))).toBe('{"v":1,"state":"off","why":"x"}');
  });

  it('reads the reader’s lines and nothing else', () => {
    expect(parsePadLine('{"t":12.5,"on":true,"s":[[10.1,1,-2,3,-4,5,6,7],[1,2]]}')).toEqual({ t: 12.5, connected: true, samples: [{ t: 10.1, lx: 1, ly: -2, rx: 3, ry: -4, buttons: 5, lt: 6, rt: 7 }] });
    for (const bad of ['', 'x', '{"t":1}', '{"t":"1","s":[]}', '{']) expect(parsePadLine(bad)).toBeNull();
  });
});
