/**
 * Nudge probe (WORK B7, docs/design/fairness-and-table-identity.md §5a): what VPX 10.8.0 does with an accelerometer,
 * as pure functions, and the figures that tell a nudge from a held tilt. No I/O.
 *
 * Follows `player.cpp` (`NudgeUpdate`, `NudgeFilter::sample`), `plumb.cpp` and `pininput.cpp` of the VPX fork. Units
 * are VPX's: 1 length unit = 0.53975 mm, 1 time unit = 10 ms, a physics step is 1 ms.
 */
import { ByteReader } from '../src/ghost/stream-wire.js';
import { JOY_MAX, JOY_RANGE, MPS_PER_VPU, pushPerStep, PushSplitter, type AxisSample, type NudgeSettings, type PushRun } from '../src/witness/nudge.js';

export { detectionSettings, HOLD_SECONDS, pushPerStep, readNudgeSettings, RUN_FLOOR, slopePerStep, stickToAxis, type AxisSample, type NudgeSettings, type PushRun } from '../src/witness/nudge.js';

/** `NudgeFilter`: what `EnableNudgeFilter = 1` leaves of the push. One call per physics step. */
export class NudgeFilter {
  private sum = 0;
  private motion = 0;
  private corrected = 0;

  sample(input: number, nowUs: number): number {
    let a = input;
    if (Math.abs(a) >= 0.02) this.motion = nowUs;
    this.sum += a;
    if (Math.abs(this.sum) < 0.02) {
      a -= this.sum;
      this.sum = 0;
      this.corrected = nowUs;
    } else if (nowUs - this.corrected > 50_000 || nowUs - this.motion > 50_000) {
      const corr = Math.cbrt(Math.abs(this.sum) / 0.02) * 0.02 * Math.sign(this.sum);
      a -= corr;
      this.sum -= corr;
      this.corrected = nowUs - 40_000;
    }
    return a;
  }
}

/** `plumb_update`: the virtual tilt bob. It reads the kept axis value, before the gain. */
export class TiltBob {
  private x = 0;
  private y = 0;
  private vx = 0;
  private vy = 0;

  constructor(private readonly tilt: number) {}

  /** True when this step tilts. */
  step(ax: number, ay: number, dt = 0.001): boolean {
    this.vx += 206.25 * Math.sin((ax * (2 * JOY_MAX / JOY_RANGE) - this.x) * (Math.PI / 5)) * dt;
    this.vy += 206.25 * Math.sin((ay * (2 * JOY_MAX / JOY_RANGE) - this.y) * (Math.PI / 5)) * dt;
    const limit = 1 - this.tilt / 1000;
    const len = Math.hypot(this.x, this.y);
    const hit = len > limit;
    if (hit) {
      this.x *= (limit / len) * 0.9;
      this.y *= (limit / len) * 0.9;
      this.vx *= -0.025;
      this.vy *= -0.025;
    }
    this.vx -= 2.5 * this.vx * dt;
    this.vy -= 2.5 * this.vy * dt;
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    return hit && this.tilt > 0;
  }
}

export interface BallSample {
  id: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  locked: boolean;
}

export interface FrameSample {
  /** Physics clock, microseconds. */
  stampUs: number;
  /** The kept axis values, -1..1. */
  ax: number;
  ay: number;
  balls: BallSample[];
}

const PART_FLOATS = [1, 1, 1, 1, 3, 1, 1, 0];
const PART_FLAG = [false, false, false, false, false, true, false, true];

/** The accelerometer and the balls of an inflated FRAME or KEYFRAME (`CastcadeState.cpp`, wire format version 1), or null. */
export function decodeFrame(payload: Uint8Array): FrameSample | null {
  const outer = new ByteReader(payload);
  const stampUs = Number(outer.u64());
  outer.u32();
  const state = outer.blob();
  if (!state) return null;
  const r = new ByteReader(state);
  if (r.u8() !== 1) return null;
  r.u32();
  const classes = r.u8();
  if (classes !== PART_FLOATS.length) return null;
  const counts = PART_FLOATS.map(() => r.varu());
  counts.forEach((n, c) => r.span(n * PART_FLOATS[c]! * 4));
  counts.forEach((n, c) => PART_FLAG[c] && r.span((n + 7) >> 3));
  const f32 = (): number => r.span(4)?.readFloatLE(0) ?? 0;
  f32();
  f32();
  // The stream carries value * 2 / JOYRANGE, which is the kept value to one part in 131072.
  const ax = f32();
  const ay = f32();
  const balls: BallSample[] = [];
  for (let n = r.varu(); n > 0 && r.ok; n--) {
    const id = r.varu();
    const [x, y, z, vx, vy, vz] = [f32(), f32(), f32(), f32(), f32(), f32()];
    r.span(40);
    balls.push({ id, x, y, z, vx, vy, vz, locked: (r.u8() & 1) !== 0 });
  }
  return r.ok ? { stampUs, ax, ay, balls } : null;
}

/** Splits a whole trace into one-way pushes. A sample stands until the next one. */
export function pushRuns(samples: readonly AxisSample[], s: NudgeSettings, slopeDeg = 6.5): PushRun[] {
  const out: PushRun[] = [];
  const split = new PushSplitter(s, (run) => out.push(run), slopeDeg);
  for (let i = 0; i + 1 < samples.length; i++) split.step(samples[i]!, samples[i + 1]!.t);
  split.close();
  return out;
}

/** What VPX itself makes of a trace, a step at a time: tilts, and how much of the push its nudge filter lets through. */
export function simulateVpx(samples: readonly AxisSample[], s: NudgeSettings): { tilts: number[]; rawSpeed: number; filteredSpeed: number } {
  const bob = new TiltBob(s.tilt);
  const fx = new NudgeFilter();
  const fy = new NudgeFilter();
  const tilts: number[] = [];
  const peak = (v: number): number => Math.abs(v) * MPS_PER_VPU;
  let [rx, ry, qx, qy, raw, filtered] = [0, 0, 0, 0, 0, 0];
  let i = 0;
  const first = samples[0]?.t ?? 0;
  const steps = Math.floor(((samples.at(-1)?.t ?? 0) - first) * 1000);
  for (let n = 0; n < steps; n++) {
    const t = first + n / 1000;
    while (i + 1 < samples.length && samples[i + 1]!.t <= t) i++;
    const a = samples[i]!;
    if (bob.step(a.ax, a.ay) && (tilts.length === 0 || t - tilts.at(-1)! > 1)) tilts.push(t);
    const p = pushPerStep(a.ax, a.ay, s);
    rx += p.x;
    ry += p.y;
    qx += fx.sample(p.x, 1_000_000 + n * 1000);
    qy += fy.sample(p.y, 1_000_000 + n * 1000);
    raw = Math.max(raw, peak(Math.hypot(rx, ry)));
    filtered = Math.max(filtered, peak(Math.hypot(qx, qy)));
  }
  return { tilts, rawSpeed: raw, filteredSpeed: filtered };
}
