import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { indexCastrec } from '../src/ghost/castrec.js';
import { inflatePayload, MSG_FRAME, parseMessage } from '../src/ghost/stream-wire.js';
import { decodeFrame, detectionSettings, HOLD_SECONDS, pushPerStep, pushRuns, readNudgeSettings, simulateVpx, slopePerStep, stickToAxis, type AxisSample } from './nudge-model.js';

/** The nudge keys of the owner's rig on 2026-12-26. */
const RIG = `[Player]\nPBWEnabled = 1\nPBWAccelGainX = 115\nPBWAccelGainY = 115\nPBWNormalMount = 0\nLRAxisFlip = 1\nUDAxisFlip = 1\nDeadZone = 10\nTiltSensitivity = 300\nEnableNudgeFilter = 1\nInputApi = 1\n[Other]\nPBWAccelGainX = 999\n`;
const rig = readNudgeSettings(RIG);

/** A trace at 250 readings a second from a function of time. */
const trace = (seconds: number, ay: (t: number) => number): AxisSample[] =>
  Array.from({ length: Math.round(seconds * 250) + 1 }, (_, i) => ({ t: i / 250, ax: 0, ay: ay(i / 250) }));
/** What the owner's real nudges look like: a push, then its rebound, about 0.13 s each. */
const nudge = (t: number): number => (t < 1 || t > 1.26 ? 0 : 0.5 * Math.sin(((t - 1) / 0.13) * Math.PI));

describe('nudge model', () => {
  it('reads the [Player] keys only, and VPX defaults for absent or empty ones', () => {
    expect(rig).toMatchObject({ gainX: 115, deadZone: 10, tilt: 300, filter: true, normalMount: false, sensitivity: 500 });
    expect(readNudgeSettings('[Player]\nTiltSensitivity =\n')).toMatchObject({ tilt: 400, gainY: 150, enabled: true, normalMount: true });
  });

  it('takes the stick through dead zone, flip and cap as VPX does', () => {
    expect(stickToAxis(3276, 'y', rig)).toBe(0);
    expect(stickToAxis(32767, 'y', rig)).toBeCloseTo(0.9, 3);
    expect(stickToAxis(32767, 'y', { ...rig, udFlip: false })).toBeCloseTo(-0.9, 3);
    expect(stickToAxis(-32768, 'x', { ...rig, deadZone: 0, maxX: 40 })).toBeCloseTo(0.4, 6);
  });

  it('a small held tilt outweighs the slope: 0.1 of the axis pushes a ball up the table', () => {
    const push = pushPerStep(0, 0.1, rig);
    expect(-push.y / slopePerStep()).toBeGreaterThan(1.3);
    expect(-push.y / slopePerStep()).toBeLessThan(1.6);
  });

  it('calls a held tilt one long run and a real nudge short ones', () => {
    const held = pushRuns(trace(5, (t) => (t > 0.5 && t < 4.5 ? 0.1 : 0)), rig);
    expect(held).toHaveLength(1);
    expect(held[0]!.length).toBeCloseTo(4, 1);
    expect(held[0]!.up).toBeGreaterThan(1.3);
    const strokes = pushRuns(trace(3, nudge), rig);
    expect(strokes).toHaveLength(2);
    expect(Math.max(...strokes.map((r) => r.length))).toBeLessThan(HOLD_SECONDS / 2);
  });

  it("a controller's resting offset is no held tilt, at dead zone 0 and VPX's default gain", () => {
    const stock = { ...rig, deadZone: 0, gainX: 150, gainY: 150 };
    // -643 is the owner's controller in a playing grip, 2026-12-26; 1600 is a drift twice that and more.
    for (const raw of [-643, 1600]) {
      const set = detectionSettings(stock);
      expect(pushRuns(trace(5, () => stickToAxis(raw, 'y', set)), set)).toEqual([]);
    }
    expect(pushRuns(trace(5, () => stickToAxis(1600, 'y', stock)), stock)).toHaveLength(1);
    expect(detectionSettings(rig).deadZone).toBe(10);
  });

  it('a flicker does not split a held tilt, a turn round does', () => {
    expect(pushRuns(trace(3, (t) => (t > 1 && t < 1.04 ? 0 : 0.1)), rig)).toHaveLength(1);
    expect(pushRuns(trace(3, (t) => (t < 1.5 ? 0.1 : -0.1)), rig)).toHaveLength(2);
  });

  it("VPX's tilt bob ignores the hold that beats the slope, and trips on a hard one", () => {
    expect(simulateVpx(trace(4, () => 0.1), rig).tilts).toEqual([]);
    expect(simulateVpx(trace(4, () => 0.8), rig).tilts.length).toBeGreaterThan(0);
  });

  it('the nudge filter leaves enough of a held tilt to move a ball', () => {
    const v = simulateVpx(trace(4, () => 0.1), rig);
    expect(v.filteredSpeed).toBeLessThan(v.rawSpeed);
    expect(v.filteredSpeed).toBeGreaterThan(0.5);
  });

  it('decodes the balls and the accelerometer of every frame of a real recording', () => {
    const file = readFileSync(fileURLToPath(new URL('../../fixtures/ghost/nudge-test.castrec', import.meta.url)));
    const frames = indexCastrec(file)
      .chunks.filter((c) => c.type === MSG_FRAME)
      .map((c) => decodeFrame(inflatePayload(parseMessage(file.subarray(c.offset, c.offset + c.length))!)));
    expect(frames).toHaveLength(549);
    for (const f of frames) {
      expect(f).not.toBeNull();
      expect([f!.ax, f!.ay]).toEqual([0, 0]);
      for (const b of f!.balls) expect(Math.abs(b.x) + Math.abs(b.y)).toBeLessThan(10_000);
    }
    expect(frames.some((f) => f!.balls.length > 0)).toBe(true);
    expect(decodeFrame(new Uint8Array(5))).toBeNull();
  });
});
