/**
 * D2.8.5 (2026-12-05): the send level that undoes "my table while I play", and the per-turn lines on the main side.
 */
import { describe, expect, it } from 'vitest';
import {
  createTableLimiter,
  createTablePostCounter,
  createTapMeter,
  dbfsText,
  LIMIT_CEILING,
  pcmSamples,
  scalePcm,
  TABLE_LOG_MS,
  TAP_GAIN_MAX,
  tapGainFor,
} from './table-sound-stats.js';

/** A frame of float32 samples as the helper sends it. */
const frame = (...xs: number[]): Uint8Array => new Uint8Array(new Float32Array(xs).buffer);
/** A 440 Hz sine at amplitude `a`, 10 ms of stereo at 48 kHz. */
const sine = (a: number): Uint8Array => {
  const f = new Float32Array(960);
  for (let i = 0; i < 480; i++) f[2 * i] = f[2 * i + 1] = a * Math.sin((2 * Math.PI * 440 * i) / 48000);
  return new Uint8Array(f.buffer);
};
const rms = (pcm: Uint8Array): number => {
  const s = pcmSamples(pcm);
  return Math.sqrt(s.reduce((a, x) => a + x * x, 0) / s.length);
};

describe('tapGainFor (D2.8.7)', () => {
  it("undoes the session volume as VPX's tap followed it on 2026-12-06: amplitude v, so the gain is 1 / v", () => {
    expect(tapGainFor(100)).toBe(1);
    expect(tapGainFor(50)).toBe(2);
    expect(tapGainFor(25)).toBe(4);
    expect(tapGainFor(10)).toBe(10);
  });

  it('none in force, 100 % or more, or not a number: 1; 0 or less: silence, never infinity; capped below 10 %', () => {
    expect(tapGainFor(null)).toBe(1);
    expect(tapGainFor(undefined)).toBe(1);
    expect(tapGainFor(Number.NaN)).toBe(1);
    expect(tapGainFor(150)).toBe(1);
    expect(tapGainFor(0)).toBe(0);
    expect(tapGainFor(-5)).toBe(0);
    expect(tapGainFor(1)).toBe(TAP_GAIN_MAX);
    expect(tapGainFor(5)).toBe(TAP_GAIN_MAX);
    expect(TAP_GAIN_MAX).toBe(10);
  });
});

describe('the table limiter (D2.8.7)', () => {
  const peak = (pcm: Uint8Array): number => pcmSamples(pcm).reduce((a, x) => Math.max(a, Math.abs(x)), 0);

  it('passes a frame untouched at gain 1, and scales a quiet one exactly', () => {
    const l = createTableLimiter();
    const f = sine(0.5);
    expect(l.process(f, 1)).toEqual({ out: f, lowest: 1 });
    const r = l.process(sine(0.1), 2);
    expect(rms(r.out)).toBeCloseTo(rms(sine(0.2)), 6);
    expect(r.lowest).toBe(2);
  });

  it("Krobs' night: a frame at -15.8 dBFS peak x10 never reaches 0 dBFS; it is held at the ceiling, not clipped", () => {
    const l = createTableLimiter();
    const tapped = sine(0.162);
    const r = l.process(tapped, tapGainFor(10));
    expect(peak(r.out)).toBeLessThanOrEqual(LIMIT_CEILING + 1e-6);
    expect(peak(r.out)).toBeGreaterThan(LIMIT_CEILING - 0.01);
    // A sine stays a sine: its RMS about its peak over √2 (10 ms holds 4.4 cycles); x10 clipped at 1 was RMS ~0.9.
    expect(rms(r.out)).toBeCloseTo(peak(r.out) / Math.SQRT2, 1);
    expect(rms(r.out)).toBeLessThan(0.7);
    expect(r.lowest).toBeCloseTo(LIMIT_CEILING / 0.162, 2);
    // The input is untouched.
    expect(peak(tapped)).toBeCloseTo(0.162, 5);
  });

  it('gives the gain back slowly after a loud frame, and never past the target', () => {
    const l = createTableLimiter();
    l.process(sine(0.8), 4); // held at about 1.11
    const quiet = sine(0.01);
    const after = l.process(quiet, 4);
    // 12 dB a second: one 10 ms frame gives back about 0.12 dB, nowhere near x4.
    expect(peak(after.out) / 0.01).toBeLessThan(1.2);
    let r = after;
    for (let i = 0; i < 400; i++) r = l.process(quiet, 4);
    expect(peak(r.out) / 0.01).toBeCloseTo(4, 2);
    // reset: a new turn starts at its own target.
    l.reset();
    expect(peak(l.process(quiet, 2).out) / 0.01).toBeCloseTo(2, 3);
  });

  it('a gain of 0 sends silence', () => {
    const l = createTableLimiter();
    expect(rms(l.process(sine(0.5), tapGainFor(0)).out)).toBe(0);
  });
});

describe('scalePcm (D2.8.5)', () => {
  it('scales, clamps to ±1, leaves the input alone, returns the frame itself at gain 1', () => {
    const f = frame(0.1, -0.2, 0.5, -0.9);
    const out = scalePcm(f, 4);
    expect([...pcmSamples(out)].map((x) => Math.round(x * 1000) / 1000)).toEqual([0.4, -0.8, 1, -1]);
    expect([...pcmSamples(f)].map((x) => Math.round(x * 1000) / 1000)).toEqual([0.1, -0.2, 0.5, -0.9]);
    expect(scalePcm(f, 1)).toBe(f);
  });

  it('reads a frame that does not sit on a 4-byte boundary', () => {
    const big = new Uint8Array(12);
    big.set(frame(0.25, -0.5), 1);
    expect([...pcmSamples(scalePcm(big.subarray(1, 9), 2))]).toEqual([0.5, -1]);
  });
});

describe('the tap meter (D2.8.5)', () => {
  it('says nothing without frames; a line every 30 s while frames come; the turn line at the end, as tapped and as sent', () => {
    const m = createTapMeter(0);
    expect(m.due(40_000)).toBeNull();
    expect(m.end(40_000)).toBeNull();
    const tapped = frame(0.125, -0.125);
    m.add(tapped, scalePcm(tapped, 4), 50, 4);
    expect(m.due(40_000)).toBeNull(); // the window opens at its first frame, not at the end of the turn before
    expect(m.due(40_000 + TABLE_LOG_MS - 1)).toBeNull();
    expect(m.due(40_000 + TABLE_LOG_MS)).toBe(
      'audio: table sound tapped: 1 frame (0.0 s of sound) in 30 s, peak -18.1 dBFS, RMS -18.1 dBFS; sent at peak -6.0 dBFS, RMS -6.0 dBFS (x4.00, +12.0 dB, undoing my table at 50 %)',
    );
    m.add(tapped, tapped, null, 1);
    expect(m.end(80_000)).toBe('audio: table sound tapped this turn: 1 frame (0.0 s of sound) in 10 s, peak -18.1 dBFS, RMS -18.1 dBFS; sent as tapped');
    m.add(frame(0, 0), frame(0, 0), 0, 0);
    expect(m.end(81_000)).toBe('audio: table sound tapped this turn: 1 frame (0.0 s of sound) in 1 s, peak silence, RMS silence; sent at peak silence, RMS silence (x0, silence, undoing my table at 0 %)');
  });

  it('dbfsText: one decimal, silence below -90 dBFS', () => {
    expect(dbfsText(1)).toBe('0.0 dBFS');
    expect(dbfsText(0.5)).toBe('-6.0 dBFS');
    expect(dbfsText(0)).toBe('silence');
    expect(dbfsText(1e-6)).toBe('silence');
  });
});

describe('the post counter (D2.8.5)', () => {
  it('counts frames posted and dropped by reason; a line every 30 s and one at the end of the turn', () => {
    const c = createTablePostCounter(0);
    expect(c.due(10_000)).toBeNull();
    c.dropped('page not ready');
    expect(c.due(50_000)).toBeNull(); // opens the window
    for (let i = 0; i < 4; i++) c.dropped('page not ready');
    for (let i = 0; i < 95; i++) c.posted();
    c.dropped('not sending');
    expect(c.due(50_000 + TABLE_LOG_MS - 1)).toBeNull();
    expect(c.due(50_000 + TABLE_LOG_MS)).toBe('media: table sound to the panel page: 95 frames posted, 6 dropped (5 page not ready, 1 not sending) in 30 s');
    c.posted();
    expect(c.end(85_000)).toBe('media: table sound to the panel page this turn: 1 frame posted, 0 dropped in 5 s');
    expect(c.end(90_000)).toBeNull();
  });
});
