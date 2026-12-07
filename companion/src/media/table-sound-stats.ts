/**
 * D2.8.5 (2026-12-05): the table sound's send level and its per-turn log lines on the main side.
 *
 * The level. "My table while I play" (`myTableWhileUp`, D2.10) is the Windows session volume of this rig's VPX, and the
 * session volume sits before the process-loopback tap (D2.8.3), so it lowered what the others heard too. Measured on
 * the owner's rig (2026-12-05, a 440 Hz tone at -20 dBFS in an Electron page, `level <pid> <percent>` from
 * castcade-audio 0.2.0, which calls `ISimpleAudioVolume::SetMasterVolume(percent / 100)`): the tapped amplitude is
 * exactly v² of what was played, v = percent / 100 (90 % → -1.83 dB, 75 % → -5.00, 50 % → -12.04, 25 % → -24.08,
 * 10 % → -40.00). The tapped PCM is scaled by 1 / v² (`tapGainFor`) so what goes out is the table at 100 %, whatever
 * this player chose to hear of it; capped at `TAP_GAIN_MAX` (the setting's floor, 10 %), and a level of 0 sends silence.
 *
 * D2.8.7 (2026-12-07): that curve does not hold for VPX. The three-player night of 2026-12-06 (0.2.59) sent clipped
 * noise: Krobs at 10 % was tapped at peak -12 to -28 dBFS, RMS -27 to -42 dBFS, and went out x100 at RMS -1 to -4
 * dBFS, a square wave; the owner at 50 % was tapped at peak -0.1 dBFS and went out x4, every peak clipped (Krobs at 50 %
 * too). Krobs' turns at 50 % (RMS -15 to -18) and at 10 % (median about -30) differ by about 14 dB, which is 1 / v
 * (20·log10 5), not 1 / v² (28 dB); and a tap at 50 % that already peaks at -0.1 dBFS leaves no room for any boost. So:
 *   - the gain is 1 / v (`tapGainFor`, at most `TAP_GAIN_MAX` = 10, the setting's floor);
 *   - the result goes through a limiter (`createTableLimiter`) in place of the hard clip at ±1: a frame whose peak would
 *     pass `LIMIT_CEILING` (-1 dBFS) gets the gain that puts it there, from its first sample, and the gain comes back
 *     at `LIMIT_RELEASE_DB_PER_S`, ramped within each frame. However wrong the curve is on a PC, the table goes out
 *     quieter than meant or compressed, never clipped. With no level in force (100 %) frames go out untouched.
 *
 * The lines: the helper's frames (how many, peak and RMS as tapped and as sent) and the frames posted to the panel page
 * or dropped (with the reason), each once at the end of a turn and every `TABLE_LOG_MS` while it lasts.
 */

/** Every 30 s while the table sound flows, and once at the end of a turn. */
export const TABLE_LOG_MS = 30_000;
/** 1 / 0.1: the boost that undoes the lowest "my table while I play" (10 %, `VOLUME_RANGE`; D2.8.7: 1 / v). */
export const TAP_GAIN_MAX = 10;
/** D2.8.7: the limiter's ceiling, -1 dBFS. */
export const LIMIT_CEILING = 0.891;
/** D2.8.7: how fast the limiter gives the gain back, in dB a second. */
export const LIMIT_RELEASE_DB_PER_S = 12;
/** Float32 stereo at 48 kHz: the helper's frames. */
const SAMPLE_RATE = 48_000;
const CHANNELS = 2;

/**
 * The gain that undoes the session volume the helper set (`percent` of `level <pid> <percent>`, null = none in force):
 * 1 / v (D2.8.7: the curve VPX's tap followed on 2026-12-06, see the header), at most `TAP_GAIN_MAX`; 0 for a level
 * of 0 or less (silence, never infinity); 1 for none, 100 % or more, or a value that is not a number.
 */
export function tapGainFor(percent: number | null | undefined): number {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent >= 100) return 1;
  if (percent <= 0) return 0;
  return Math.min(TAP_GAIN_MAX, 100 / percent);
}

/** float32 samples of a frame (a copy when the bytes do not sit on a 4-byte boundary). */
export function pcmSamples(pcm: Uint8Array): Float32Array {
  const n = pcm.byteLength >> 2;
  if (pcm.byteOffset % 4 === 0) return new Float32Array(pcm.buffer, pcm.byteOffset, n);
  const copy = new Float32Array(n);
  new Uint8Array(copy.buffer).set(pcm.subarray(0, n * 4));
  return copy;
}

/** A frame scaled by `gain`, clamped to ±1 (a new buffer; the input is untouched). Gain 1 returns the frame itself. */
export function scalePcm(pcm: Uint8Array, gain: number): Uint8Array {
  if (gain === 1) return pcm;
  const src = pcmSamples(pcm);
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const x = src[i]! * gain;
    out[i] = x > 1 ? 1 : x < -1 ? -1 : x;
  }
  return new Uint8Array(out.buffer);
}

export interface TableLimiter {
  /**
   * One frame scaled by `gain` and kept under `LIMIT_CEILING` (a new buffer; the input is untouched). At gain 1 with
   * nothing held back, the frame itself. `lowest`: the smallest gain applied to any sample of it.
   */
  process(pcm: Uint8Array, gain: number): { out: Uint8Array; lowest: number };
  /** Forget the held gain (a new turn). */
  reset(): void;
}

/** D2.8.7: the send side's limiter (see the header). Frames are float32 stereo at 48 kHz. */
export function createTableLimiter(): TableLimiter {
  /** The gain the last frame ended at; null: none yet (the next frame starts at its own target). */
  let held: number | null = null;
  /** The target of the last frame: a new one (a level coming into force or changed) is taken at once when nothing is
   * held back, and only the limiter's own hold is given back slowly. */
  let lastTarget: number | null = null;
  return {
    process(pcm, gain) {
      const target = Number.isFinite(gain) && gain > 0 ? gain : 0;
      const src = pcmSamples(pcm);
      let peak = 0;
      for (let i = 0; i < src.length; i++) {
        const a = Math.abs(src[i]!);
        if (a > peak) peak = a;
      }
      const room = peak * target > LIMIT_CEILING ? LIMIT_CEILING / peak : target;
      if (held !== null && lastTarget !== null && target !== lastTarget && held >= lastTarget - 1e-9) held = target;
      lastTarget = target;
      const from = held ?? target;
      if (target === 1 && room === 1 && from === 1) {
        held = 1;
        return { out: pcm, lowest: 1 };
      }
      const seconds = src.length / CHANNELS / SAMPLE_RATE;
      const back = Math.pow(10, (LIMIT_RELEASE_DB_PER_S * seconds) / 20);
      // Down at once (from the frame's first sample), up no faster than the release, never past the target.
      const start = room < from ? room : from;
      const end = room < from ? room : Math.min(room, target, from * back);
      const out = new Float32Array(src.length);
      const pairs = src.length / CHANNELS;
      for (let i = 0; i < src.length; i++) {
        const g = pairs > 1 ? start + ((end - start) * Math.floor(i / CHANNELS)) / (pairs - 1) : end;
        const x = src[i]! * g;
        out[i] = x > 1 ? 1 : x < -1 ? -1 : x;
      }
      held = end;
      return { out: new Uint8Array(out.buffer), lowest: Math.min(start, end) };
    },
    reset() {
      held = null;
      lastTarget = null;
    },
  };
}

/** Linear amplitude to dBFS, one decimal; -Infinity for silence. */
export const dbfs = (amplitude: number): number => (amplitude > 0 ? Math.round(200 * Math.log10(amplitude)) / 10 : -Infinity);

/** "-21.4 dBFS", or "silence" below -90 dBFS. */
export const dbfsText = (amplitude: number): string => {
  const d = dbfs(amplitude);
  return d < -90 ? 'silence' : `${d.toFixed(1)} dBFS`;
};

/** What the meter has seen since its last line. */
export interface TapWindow {
  frames: number;
  samples: number;
  tappedPeak: number;
  tappedSq: number;
  sentPeak: number;
  sentSq: number;
  /** The level the last frame's gain undid (null: none in force) and that gain. */
  percent: number | null;
  gain: number;
  /** D2.8.7: the most the limiter took off in the window, as a ratio to the gain (1: nothing). */
  limited: number;
}

const emptyWindow = (): TapWindow => ({ frames: 0, samples: 0, tappedPeak: 0, tappedSq: 0, sentPeak: 0, sentSq: 0, percent: null, gain: 1, limited: 1 });

/**
 * `audio: table sound tapped: 3000 frames (30.0 s of sound) in 30 s, peak -3.2 dBFS, RMS -21.4 dBFS; sent at peak
 * -0.0 dBFS, RMS -9.4 dBFS (x4.00, +12.0 dB, undoing my table at 50 %)`; at the end of a turn `... this turn: ...`.
 */
export function tapLine(w: TapWindow, seconds: number, end: boolean): string {
  const rms = (sq: number): number => (w.samples > 0 ? Math.sqrt(sq / w.samples) : 0);
  const heard = (w.samples / CHANNELS / SAMPLE_RATE).toFixed(1);
  const head = `audio: table sound tapped${end ? ' this turn' : ''}: ${w.frames} frame${w.frames === 1 ? '' : 's'} (${heard} s of sound) in ${Math.round(seconds)} s`;
  const tapped = `peak ${dbfsText(w.tappedPeak)}, RMS ${dbfsText(rms(w.tappedSq))}`;
  if (w.gain === 1) return `${head}, ${tapped}; sent as tapped`;
  const why = w.percent !== null ? `undoing my table at ${w.percent} %` : 'a level in force';
  const gainText = w.gain === 0 ? 'x0, silence' : `x${w.gain.toFixed(2)}, +${(20 * Math.log10(w.gain)).toFixed(1)} dB`;
  const limit = w.limited < 0.999 && w.gain > 0 ? `; the limiter took up to ${(-20 * Math.log10(w.limited)).toFixed(1)} dB off` : '';
  return `${head}, ${tapped}; sent at peak ${dbfsText(w.sentPeak)}, RMS ${dbfsText(rms(w.sentSq))} (${gainText}, ${why})${limit}`;
}

export interface TapMeter {
  /**
   * One frame as tapped and as sent, with the level its gain undid; `lowest`: the smallest gain the limiter applied to
   * it (D2.8.7; the gain itself when nothing was held back).
   */
  add(tapped: Uint8Array, sent: Uint8Array, percent: number | null, gain: number, lowest?: number): void;
  /**
   * Called after each frame: the periodic line when `TABLE_LOG_MS` have passed since the window opened (its first
   * frame's call), else null.
   */
  due(now: number): string | null;
  /** The end-of-turn line when frames came since the last line; else null. Starts a new window at `now`. */
  end(now: number): string | null;
}

export function createTapMeter(start: number): TapMeter {
  let since = start;
  /** The window's first frame has been timed (`due`): a turn's first line comes 30 s after its first frame. */
  let open = false;
  let w = emptyWindow();
  const take = (now: number, end: boolean): string | null => {
    const line = w.frames > 0 ? tapLine(w, (now - since) / 1000, end) : null;
    w = emptyWindow();
    since = now;
    open = false;
    return line;
  };
  return {
    add(tapped, sent, percent, gain, lowest = gain) {
      const a = pcmSamples(tapped);
      const b = sent === tapped ? a : pcmSamples(sent);
      w.frames++;
      w.samples += a.length;
      for (let i = 0; i < a.length; i++) {
        const x = a[i]!;
        const y = b[i]!;
        w.tappedSq += x * x;
        w.sentSq += y * y;
        const ax = Math.abs(x);
        const ay = Math.abs(y);
        if (ax > w.tappedPeak) w.tappedPeak = ax;
        if (ay > w.sentPeak) w.sentPeak = ay;
      }
      w.percent = percent;
      w.gain = gain;
      if (gain > 0) w.limited = Math.min(w.limited, lowest / gain);
    },
    due(now) {
      if (w.frames === 0) return null;
      if (!open) {
        open = true;
        since = now;
        return null;
      }
      return now - since >= TABLE_LOG_MS ? take(now, false) : null;
    },
    end: (now) => take(now, true),
  };
}

/** Why a frame from the helper did not go to the panel page (rtc-host `pushTableAudio`). */
export type TablePostDrop = 'not sending' | 'no panel' | 'page not ready';

export interface TablePostCounter {
  posted(): void;
  dropped(why: TablePostDrop): void;
  /** Called after each frame: as `TapMeter.due`. */
  due(now: number): string | null;
  end(now: number): string | null;
}

/** `media: table sound to the panel page: 2990 frames posted, 10 dropped (10 page not ready) in 30 s`. */
export function createTablePostCounter(start: number): TablePostCounter {
  let since = start;
  let open = false;
  let posted = 0;
  let drops = new Map<TablePostDrop, number>();
  const total = (): number => posted + [...drops.values()].reduce((a, b) => a + b, 0);
  const take = (now: number, end: boolean): string | null => {
    let line: string | null = null;
    if (total() > 0) {
      const dropped = [...drops.values()].reduce((a, b) => a + b, 0);
      const why = dropped > 0 ? ` (${[...drops.entries()].map(([k, n]) => `${n} ${k}`).join(', ')})` : '';
      line = `media: table sound to the panel page${end ? ' this turn' : ''}: ${posted} frame${posted === 1 ? '' : 's'} posted, ${dropped} dropped${why} in ${Math.round((now - since) / 1000)} s`;
    }
    posted = 0;
    drops = new Map();
    since = now;
    open = false;
    return line;
  };
  return {
    posted: () => void posted++,
    dropped: (why) => void drops.set(why, (drops.get(why) ?? 0) + 1),
    due(now) {
      if (total() === 0) return null;
      if (!open) {
        open = true;
        since = now;
        return null;
      }
      return now - since >= TABLE_LOG_MS ? take(now, false) : null;
    },
    end: (now) => take(now, true),
  };
}
