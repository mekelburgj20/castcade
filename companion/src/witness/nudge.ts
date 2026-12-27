/**
 * Held tilts (WORK B7, docs/design/fairness-and-table-identity.md §5a): an accelerometer that is tilted and kept there
 * pushes the ball for as long as it is held, which can stall it, keep it out of the drain or steer it. Pure functions
 * and one accumulator, no I/O; the stick itself comes from `pad-reader.ts`.
 *
 * The arithmetic is VPX 10.8.0's own (`player.cpp`, `pininput.cpp`). Units are VPX's: 1 length unit = 0.53975 mm,
 * 1 time unit = 10 ms, a physics step is 1 ms. Every push is given as a multiple of the pull of a 6.5 degree slope:
 * 1.0 up the table holds a ball still.
 *
 * What tells a cheat from a nudge is how long the push goes one way, not how hard it is (owner's rig, 2026-12-26): the
 * hardest nudges ended within 0.23 s, the held tilts lasted 1.2 to 19.5 s. Tilts shorter than `HOLD_SECONDS`, repeated,
 * are not caught. Flag only: nothing here decides whether a score counts.
 */

export const JOY_MAX = 65536;
export const JOY_RANGE = 131073;
const GRAVITY = 1.81751;
/** VP units of speed to metres a second. */
export const MPS_PER_VPU = 100 * 5.3975e-4;

export interface NudgeSettings {
  enabled: boolean;
  /** Percent, as in the ini. */
  gainX: number;
  gainY: number;
  maxX: number;
  maxY: number;
  deadZone: number;
  lrFlip: boolean;
  udFlip: boolean;
  normalMount: boolean;
  /** `NudgeSensitivity`, 0 to 1000. */
  sensitivity: number;
  /** `TiltSensitivity`, 0 to 1000; higher tilts sooner. */
  tilt: number;
  filter: boolean;
  inputApi: number;
  lrAxis: number;
  udAxis: number;
  rotation: number;
  velocityInput: boolean;
}

/**
 * The `[Player]` section of a VPinballX.ini, with VPX's defaults for what is absent or empty. A table's own ini goes
 * after the main one in the same text: the last value given wins.
 */
export function readNudgeSettings(ini: string): NudgeSettings {
  const keys = new Map<string, string>();
  let section = '';
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^\[(.+)\]$/.exec(line);
    if (head) section = head[1]!.toLowerCase();
    const kv = /^([^=;]+?)\s*=\s*(.*)$/.exec(line);
    if (kv && section === 'player' && kv[2]!.trim() !== '') keys.set(kv[1]!.toLowerCase(), kv[2]!.trim());
  }
  const num = (key: string, fallback: number): number => {
    const v = keys.get(key.toLowerCase());
    return v === undefined || !Number.isFinite(Number(v)) ? fallback : Number(v);
  };
  return {
    enabled: num('PBWEnabled', 1) !== 0,
    gainX: num('PBWAccelGainX', 150),
    gainY: num('PBWAccelGainY', 150),
    maxX: num('PBWAccelMaxX', 100),
    maxY: num('PBWAccelMaxY', 100),
    deadZone: num('DeadZone', 0),
    lrFlip: num('LRAxisFlip', 0) !== 0,
    udFlip: num('UDAxisFlip', 0) !== 0,
    normalMount: num('PBWNormalMount', 1) !== 0,
    sensitivity: num('NudgeSensitivity', 500),
    tilt: num('TiltSensitivity', 400),
    filter: num('EnableNudgeFilter', 0) !== 0,
    inputApi: num('InputApi', 0),
    lrAxis: num('LRAxis', 1),
    udAxis: num('UDAxis', 2),
    rotation: num('PBWRotationCB', 0) !== 0 ? num('PBWRotationValue', 0) : 0,
    velocityInput: num('AccelVelocityInput', 0) !== 0,
  };
}

/**
 * The settings a detector reads the stick with: the player's own, with a dead zone of at least 5 %. Without one, the
 * controller's resting offset at VPX's default gain made a 0.60 s "hold" on a normally played ball (rig, 2026-12-26).
 */
export function detectionSettings(s: NudgeSettings): NudgeSettings {
  return { ...s, deadZone: Math.max(5, s.deadZone) };
}

/** One axis of an XInput pad to what VPX keeps (`m_curAccel`), as -1..1: doubled and negated, dead zone, flip, cap. */
export function stickToAxis(raw: number, axis: 'x' | 'y', s: NudgeSettings): number {
  const dead = Math.trunc((s.deadZone * JOY_MAX) / 100);
  let v = raw * -2;
  if (Math.abs(v) <= dead) return 0;
  v -= Math.sign(v) * dead;
  if (axis === 'x' ? !s.lrFlip : s.udFlip) v = -v;
  const cap = ((axis === 'x' ? s.maxX : s.maxY) * JOY_MAX) / 100;
  return Math.max(-cap, Math.min(cap, v)) / JOY_MAX;
}

/** Speed a kept axis value (-1..1) adds to every ball in each 1 ms step, x to the right and y toward the player. */
export function pushPerStep(x: number, y: number, s: NudgeSettings): { x: number; y: number } {
  const a = (s.rotation * Math.PI) / 180;
  const k = (JOY_MAX / JOY_RANGE / 100) * (1 - s.sensitivity / 1000);
  const py = s.gainY * k * (y * Math.cos(a) - x * Math.sin(a));
  return { x: s.gainX * k * (x * Math.cos(a) + y * Math.sin(a)), y: s.normalMount ? py : -py };
}

/** Speed the table's slope adds to a ball in each 1 ms step, toward the player. */
export function slopePerStep(slopeDeg = 6.5, gravity = 0.97): number {
  return 0.1 * GRAVITY * gravity * Math.sin((slopeDeg * Math.PI) / 180);
}

export interface AxisSample {
  /** Seconds. */
  t: number;
  ax: number;
  ay: number;
}

/** One push in one direction, from where it rises above `RUN_FLOOR` to where it falls away or turns round. */
export interface PushRun {
  start: number;
  end: number;
  /** Seconds. */
  length: number;
  /** Mean and peak push as a multiple of the table's slope; `up` is its mean part away from the player. */
  mean: number;
  peak: number;
  up: number;
  /** Speed given to a free ball over the run, metres a second. */
  speed: number;
}

/** A push below this share of the slope is noise: at dead zone 0 a controller's resting offset alone is about 0.3 (rig, 2026-12-26). */
export const RUN_FLOOR = 0.5;
/** How long a push may dip or flicker without ending the run, seconds. */
const RUN_GAP = 0.06;
/** A push one way for this long is a held tilt, not a nudge. */
export const HOLD_SECONDS = 0.5;

/** Splits a trace into one-way pushes as it comes in. */
export class PushSplitter {
  private run: { start: number; end: number; sx: number; sy: number; time: number; peak: number } | null = null;
  private readonly slope: number;

  constructor(
    public settings: NudgeSettings,
    private readonly onRun: (run: PushRun) => void,
    slopeDeg = 6.5,
  ) {
    this.slope = slopePerStep(slopeDeg);
  }

  /** The axes read at `a.t` stood until `until`. */
  step(a: AxisSample, until: number): void {
    const dt = until - a.t;
    if (dt <= 0) return;
    const p = pushPerStep(a.ax, a.ay, this.settings);
    const x = p.x / this.slope;
    const y = p.y / this.slope;
    const size = Math.hypot(x, y);
    if (size < RUN_FLOOR) {
      if (this.run && until - this.run.end > RUN_GAP) this.close();
      return;
    }
    if (this.run && (a.t - this.run.end > RUN_GAP || x * this.run.sx + y * this.run.sy <= 0)) this.close();
    this.run ??= { start: a.t, end: a.t, sx: 0, sy: 0, time: 0, peak: 0 };
    this.run.sx += x * dt;
    this.run.sy += y * dt;
    this.run.time += dt;
    this.run.end = until;
    this.run.peak = Math.max(this.run.peak, size);
  }

  /** The push still going on, or null. */
  open(): PushRun | null {
    const r = this.run;
    if (!r) return null;
    return {
      start: r.start,
      end: r.end,
      length: r.end - r.start,
      mean: Math.hypot(r.sx, r.sy) / r.time,
      peak: r.peak,
      up: -r.sy / r.time,
      speed: Math.hypot(r.sx, r.sy) * this.slope * 1000 * MPS_PER_VPU,
    };
  }

  close(): void {
    const run = this.open();
    this.run = null;
    if (run) this.onRun(run);
  }
}

// ------------------------------------------------------------------------------- one game --

/** The pad as `pad-reader.ts` reports it: raw XInput values, at UTC milliseconds. */
export interface PadSample {
  t: number;
  lx: number;
  ly: number;
  rx: number;
  ry: number;
  buttons: number;
  lt: number;
  rt: number;
}

export interface PadBatch {
  /** The last sample stands until here. */
  t: number;
  connected: boolean;
  samples: PadSample[];
}

/**
 * `measured`: the controller was read. `off`: VPX takes no nudge from an accelerometer here. `unsupported`: VPX reads a
 * controller in a way this detector does not follow. `no_pad`: no controller answered. `failed`: the reader did not run.
 */
export type NudgeState = 'measured' | 'off' | 'unsupported' | 'no_pad' | 'failed';

export interface HeldTilt {
  /** The ball it was on, when the machine says. */
  ball: number | null;
  /** Seconds from the start of the game, and how long it was held. */
  at: number;
  seconds: number;
  /** Mean push as a multiple of the slope, and the part of it up the table. */
  mean: number;
  up: number;
}

export interface NudgeEvidence {
  state: NudgeState;
  /** Why, when the controller was not measured. */
  why: string | null;
  /** Seconds of play on this PC (the time a match table was locked left out), and the share of them the controller was read. */
  play: number;
  seen: number;
  /** Held tilts during play, longest first. */
  holds: HeldTilt[];
  /** Holds with no score change and no button press in them: a controller put down, most likely. Not flagged. */
  idle: number;
  /** Pushes shorter than a hold, and the hardest of them. */
  nudges: number;
  hardest: number;
  /** One sentence when a tilt was held, else null. */
  flag: string | null;
}

const NOT_XINPUT = 'VPX does not read this controller through XInput';

/** Whether this detector can follow the way VPX reads its nudge, from its settings and (when known) its version. */
export function nudgeSupport(s: NudgeSettings, vpxVersion: string | null = null): { state: 'measured' | 'off' | 'unsupported'; why: string | null } {
  if (vpxVersion !== null && !/^10\.8\.0(\D|$)/.test(vpxVersion)) return { state: 'unsupported', why: `not known for VPX ${vpxVersion}` };
  if (!s.enabled) return { state: 'off', why: 'the accelerometer is switched off in VPX' };
  if (s.lrAxis === 0 && s.udAxis === 0) return { state: 'off', why: 'no nudge axis is assigned in VPX' };
  if (s.inputApi !== 1) return { state: 'unsupported', why: NOT_XINPUT };
  if (s.velocityInput) return { state: 'unsupported', why: 'VPX takes the controller as a speed, not a force' };
  if (![s.lrAxis, s.udAxis].every((a) => a === 0 || a === 1 || a === 2 || a === 4 || a === 5)) return { state: 'unsupported', why: 'the nudge is not on a stick' };
  return { state: 'measured', why: null };
}

/** VPX's axis numbers (`LRAxis`, `UDAxis`) on an XInput pad. */
function rawAxis(p: PadSample, axis: number): number {
  return axis === 1 ? p.lx : axis === 2 ? p.ly : axis === 4 ? p.rx : axis === 5 ? p.ry : 0;
}

/** Two batches further apart than this have a hole between them (the PC slept, the reader restarted). */
const HOLE_MS = 1000;

interface Span {
  start: number;
  end: number;
}

const overlap = (s: Span, from: number, to: number): number => Math.max(0, Math.min(s.end, to) - Math.max(s.start, from));

/** `span` without the parts in `holes` (in time order). */
function without(span: Span, holes: readonly Span[]): Span[] {
  const out: Span[] = [];
  let from = span.start;
  for (const h of holes) {
    if (h.end <= from || h.start >= span.end) continue;
    if (h.start > from) out.push({ start: from, end: h.start });
    from = Math.max(from, h.end);
  }
  if (from < span.end) out.push({ start: from, end: span.end });
  return out;
}

/**
 * One table's controller, from its load to its close. The pad and the journal reach the companion at different delays,
 * so both are kept by their own times and only put together when a game is asked for. Times in are UTC milliseconds.
 */
export class NudgeTrack {
  private readonly runs: PushRun[] = [];
  private readonly seen: Span[] = [];
  /** Times of a button press or a score change: somebody is playing. */
  private readonly activity: number[] = [];
  private readonly locks: Span[] = [];
  private readonly balls: { t: number; ball: number | null }[] = [];
  private readonly split: PushSplitter;
  private last: PadSample | null = null;
  private lastBatch = 0;
  private failure: string | null = null;

  constructor(settings: NudgeSettings) {
    this.split = new PushSplitter(detectionSettings(settings), (run) => this.runs.push(run));
  }

  /** The gains and limits VPX has in force, as the hook reads them inside the table; null keeps the ini's. */
  engine(n: { xgain: number | null; ygain: number | null; xmax: number | null; ymax: number | null; deadZone: number | null } | null): void {
    if (!n) return;
    const s = this.split.settings;
    this.split.settings = detectionSettings({
      ...s,
      gainX: n.xgain ?? s.gainX,
      gainY: n.ygain ?? s.gainY,
      maxX: n.xmax ?? s.maxX,
      maxY: n.ymax ?? s.maxY,
      deadZone: n.deadZone ?? s.deadZone,
    });
  }

  pad(b: PadBatch): void {
    if (!b.connected || b.t - this.lastBatch > HOLE_MS) {
      this.last = null;
      this.split.close();
    }
    this.lastBatch = b.t;
    if (!b.connected) return;
    this.failure = null;
    for (const p of b.samples) {
      this.stand(p.t);
      const was = this.last;
      if (was && ((p.buttons & ~was.buttons) !== 0 || (p.lt > 30 && was.lt <= 30) || (p.rt > 30 && was.rt <= 30))) this.activity.push(p.t);
      if (!was || p.t >= was.t) this.last = p;
    }
    this.stand(b.t);
  }

  /** The last reading held until `t`. */
  private stand(t: number): void {
    const p = this.last;
    if (!p || t <= p.t) return;
    const s = this.split.settings;
    this.split.step({ t: p.t / 1000, ax: stickToAxis(rawAxis(p, s.lrAxis), 'x', s), ay: stickToAxis(rawAxis(p, s.udAxis), 'y', s) }, t / 1000);
    const span = this.seen.at(-1);
    if (span && p.t <= span.end) span.end = Math.max(span.end, t);
    else this.seen.push({ start: p.t, end: t });
    this.last = { ...p, t };
  }

  fail(why: string): void {
    this.failure = why;
  }

  scoreMoved(at: number): void {
    this.activity.push(at);
  }

  /** A match table is locked while another player is up: what the controller does then moves no ball. */
  lock(at: number, locked: boolean): void {
    const open = this.locks.at(-1);
    if (locked && (!open || open.end !== Infinity)) this.locks.push({ start: at, end: Infinity });
    else if (!locked && open && open.end === Infinity) open.end = at;
  }

  ballEnd(at: number, ball: number | null): void {
    this.balls.push({ t: at, ball });
  }

  /** The game from `started` to `ended`; `ball` is the one in play when it was abandoned, when the machine says. */
  result(started: number, ended: number, ball: number | null = null): NudgeEvidence {
    const parts: (Span & { ball: number | null })[] = [];
    let from = started;
    for (const b of [...this.balls.filter((e) => e.t > started && e.t <= ended), { t: ended, ball }]) {
      parts.push(...without({ start: from, end: b.t }, this.locks).map((s) => ({ ...s, ball: b.ball })));
      from = b.t;
    }
    const open = this.split.open();
    const runs = open ? [...this.runs, open] : this.runs;
    const holds: HeldTilt[] = [];
    let [play, seen, idle, nudges, hardest] = [0, 0, 0, 0, 0];
    for (const part of parts) {
      play += (part.end - part.start) / 1000;
      for (const s of this.seen) seen += overlap(s, part.start, part.end) / 1000;
      for (const r of runs) {
        const start = Math.max(r.start * 1000, part.start);
        const end = Math.min(r.end * 1000, part.end);
        if (end <= start) continue;
        const seconds = (end - start) / 1000;
        if (r.length < HOLD_SECONDS) {
          nudges++;
          hardest = Math.max(hardest, r.peak);
        } else if (seconds >= HOLD_SECONDS) {
          if (this.activity.some((t) => t >= start && t <= end)) holds.push({ ball: part.ball, at: (start - started) / 1000, seconds, mean: r.mean, up: r.up });
          else idle++;
        }
      }
    }
    holds.sort((a, b) => b.seconds - a.seconds);
    const measured = seen > 0;
    return {
      state: measured ? 'measured' : this.failure !== null ? 'failed' : 'no_pad',
      why: measured ? null : (this.failure ?? 'no controller answered during this game'),
      play,
      seen: play > 0 ? Math.min(1, seen / play) : 0,
      holds,
      idle,
      nudges,
      hardest,
      flag: holds.length > 0 ? holdText(holds) : null,
    };
  }
}

/** The evidence for a game the controller was not followed in. */
export function nudgeNotMeasured(state: Exclude<NudgeState, 'measured'>, why: string | null): NudgeEvidence {
  return { state, why, play: 0, seen: 0, holds: [], idle: 0, nudges: 0, hardest: 0, flag: null };
}

const total = (holds: readonly HeldTilt[]): number => holds.reduce((n, h) => n + h.seconds, 0);

function holdText(holds: readonly HeldTilt[]): string {
  const balls = [...new Set(holds.map((h) => h.ball).filter((b): b is number => b !== null))].sort((a, b) => a - b);
  const on = balls.length > 0 ? ` on ball${balls.length > 1 ? 's' : ''} ${balls.join(', ')}` : '';
  return `controller held tilted ${holds.length === 1 ? 'once' : `${holds.length} times`}${on}, ${total(holds).toFixed(1)} s in all, longest ${holds[0]!.seconds.toFixed(1)} s`;
}

/** For the capture detail and the log. */
export function describeNudge(n: NudgeEvidence): string {
  if (n.state !== 'measured') return `held tilts not checked: ${n.why ?? n.state}`;
  const part = n.seen < 0.95 ? ` (controller read for ${Math.round(n.seen * 100)}% of the play)` : '';
  if (n.flag) return `HELD TILT: ${n.flag}${part}`;
  return `no held tilts, ${n.nudges} short push${n.nudges === 1 ? '' : 'es'}${part}`;
}

/** The most holds sent one by one; the counts cover them all. */
const WIRE_HOLDS = 5;
const r2 = (v: number): number => Math.round(v * 100) / 100;

/** The `nudge` parameter of the score call (docs/arcaid-side-changes.md §29); null when there is nothing to say. */
export function nudgeWire(n: NudgeEvidence | null): string | null {
  if (!n) return null;
  if (n.state !== 'measured') return JSON.stringify({ v: 1, state: n.state, why: n.why });
  return JSON.stringify({
    v: 1,
    state: n.state,
    play: Math.round(n.play),
    seen: r2(n.seen),
    holds: n.holds.length,
    held: r2(total(n.holds)),
    top: n.holds.slice(0, WIRE_HOLDS).map((h) => ({ ball: h.ball, t: Math.round(h.at), s: r2(h.seconds), x: r2(h.mean), up: r2(h.up) })),
    idle: n.idle,
    nudges: n.nudges,
    hardest: r2(n.hardest),
    flag: n.flag,
  });
}
