/**
 * D2.8.5 (2026-12-05): the send level that undoes "my table while I play", and the per-turn lines on the main side.
 */
import { describe, expect, it } from 'vitest';
import { createTablePostCounter, createTapMeter, dbfs, dbfsText, pcmSamples, scalePcm, TABLE_LOG_MS, TAP_GAIN_MAX, tapGainFor } from './table-sound-stats.js';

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

describe('tapGainFor (D2.8.5)', () => {
  it('undoes the measured session-volume curve: amplitude v², so the gain is 1 / v²', () => {
    expect(tapGainFor(100)).toBe(1);
    expect(tapGainFor(50)).toBe(4);
    expect(tapGainFor(75)).toBeCloseTo(1 / 0.5625, 10);
    expect(tapGainFor(25)).toBe(16);
    expect(tapGainFor(10)).toBeCloseTo(100, 10);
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
  });

  it('known PCM in, the table at 100 % out: a -20 dBFS sine tapped at 50 % (-12 dB) goes out at -20 dBFS again', () => {
    // What the helper measured on the rig at "my table while I play" 50 %: the tone's amplitude times 0.25.
    const played = sine(0.1);
    const tapped = scalePcm(played, 0.25);
    expect(dbfs(rms(tapped)) - dbfs(rms(played))).toBeCloseTo(-12, 0);
    const sent = scalePcm(tapped, tapGainFor(50));
    expect(rms(sent)).toBeCloseTo(rms(played), 6);
    expect(dbfs(rms(sent))).toBeCloseTo(-23, 0); // a sine at amplitude 0.1: RMS 0.0707, -23.0 dBFS
    // At 10 %, -40 dB tapped, +40 dB sent.
    expect(rms(scalePcm(scalePcm(played, 0.01), tapGainFor(10)))).toBeCloseTo(rms(played), 6);
    // At 0 %, silence.
    expect(rms(scalePcm(tapped, tapGainFor(0)))).toBe(0);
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
