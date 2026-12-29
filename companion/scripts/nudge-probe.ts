/**
 * Nudge probe, the report (tools/nudge-probe/README.md): one session folder in, `report.txt` and `report.json` out.
 *
 *   npx tsx companion/scripts/nudge-probe.ts <session folder>
 *   npx tsx companion/scripts/nudge-probe.ts --castrec <file.castrec> --ini <VPinballX.ini>   (a recording alone)
 *
 * The folder holds `settings.ini`, `trace.csv` (the stick as any program on the PC can read it), `stages.json` (the
 * guided moves), and, once a table was played, `*.castrec` (what VPX kept, and where the ball was) and `journal.jsonl`.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileReader } from '../src/ghost/bytes.js';
import { indexCastrecFrom } from '../src/ghost/castrec.js';
import { inflatePayload, MSG_FRAME, parseMessage } from '../src/ghost/stream-wire.js';
import { JournalDetector, type JournalEvent } from '../src/witness/journal-detector.js';
import { parseSessionStamp } from '../src/witness/journal-scan.js';
import { createMapCorpus } from '../src/witness/maps.js';
import { decodeFrame, HOLD_SECONDS, pushRuns, readNudgeSettings, simulateVpx, stickToAxis, type AxisSample, type BallSample, type NudgeSettings, type PushRun } from './nudge-model.js';

interface Frame extends AxisSample {
  balls: BallSample[];
}
interface Stage {
  name: string;
  kind: string;
  startMs: number;
  endMs: number;
}

const arg = (name: string): string | null => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
};
const lines: string[] = [];
const say = (text = ''): void => void lines.push(text);
const clock = (t: number): string => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

async function readRecording(path: string): Promise<{ startMs: number; frames: Frame[] }> {
  const handle = await open(path, 'r');
  try {
    const source = fileReader(handle, (await handle.stat()).size);
    const index = await indexCastrecFrom(source);
    const chunks = index.chunks.filter((c) => c.type === MSG_FRAME);
    const frames: Frame[] = [];
    let block: Buffer = Buffer.alloc(0);
    let at = 0;
    for (const c of chunks) {
      if (c.offset + c.length > at + block.length) {
        at = c.offset;
        block = await source.read(at, Math.min(Math.max(c.length, 8 << 20), index.endOffset - at));
      }
      const message = parseMessage(block.subarray(c.offset - at, c.offset - at + c.length));
      const frame = message && decodeFrame(inflatePayload(message));
      if (frame) frames.push({ t: c.timeUs / 1e6, ax: frame.ax, ay: frame.ay, balls: frame.balls });
    }
    return { startMs: index.header.startMs, frames };
  } finally {
    await handle.close();
  }
}

function readTrace(path: string, s: NudgeSettings, zeroMs: number): AxisSample[] {
  const out: AxisSample[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n').slice(1)) {
    const [ms, lx, ly] = line.split(',').map(Number);
    if (ly === undefined || !Number.isFinite(ly)) continue;
    out.push({ t: (ms! - zeroMs) / 1000, ax: stickToAxis(lx!, 'x', s), ay: stickToAxis(ly, 'y', s) });
  }
  return out;
}

/** Ball ends and the game's start on the recording's clock, or null without a readable journal of this session. */
async function ballSpans(path: string, zeroMs: number, end: number, mapsDir: string): Promise<{ name: string; from: number; to: number }[] | null> {
  const text = readFileSync(path, 'utf8').split('\n');
  const from = text.findLastIndex((l) => l.includes('"table_loaded"'));
  if (from < 0) return null;
  const loaded = JSON.parse(text[from]!) as { session?: string; rom?: string };
  const stamp = parseSessionStamp(loaded.session ?? null);
  if (stamp === null || Math.abs(stamp - zeroMs) > 5 * 60_000) return null;
  const map = loaded.rom ? await createMapCorpus(mapsDir).mapFor(loaded.rom) : null;
  const detector = new JournalDetector({ mapFor: () => map });
  const events: JournalEvent[] = text.slice(from).flatMap((l) => detector.feed(l));
  const at = (t: number): number => (stamp - zeroMs) / 1000 + t;
  const spans: { name: string; from: number; to: number }[] = [];
  let open: number | null = null;
  let ball = 0;
  for (const e of events) {
    if (e.kind === 'game_start') [open, ball] = [at(e.t), 1];
    else if (open !== null && (e.kind === 'ball_end' || e.kind === 'game_end' || e.kind === 'game_abandoned')) {
      if (at(e.t) - open > 3) spans.push({ name: `Ball ${ball}`, from: open, to: at(e.t) });
      [open, ball] = [e.kind === 'ball_end' ? at(e.t) : null, ball + 1];
    }
  }
  if (open !== null) spans.push({ name: `Ball ${ball}`, from: open, to: end });
  return spans.length ? spans : null;
}

const within = <T extends { t: number }>(all: readonly T[], from: number, to: number): T[] => all.filter((f) => f.t >= from && f.t < to);

/** The ball that moved most during a run: where it was, and the most it climbed from its lowest point before the run ended. */
function ballDuring(frames: readonly Frame[], run: PushRun): string {
  const seen = new Map<number, { first: BallSample; low: number; climb: number; moved: number }>();
  for (const f of within(frames, run.start, run.end)) {
    for (const b of f.balls) {
      const s = seen.get(b.id) ?? { first: b, low: b.y, climb: 0, moved: 0 };
      seen.set(b.id, s);
      s.low = Math.max(s.low, b.y);
      s.climb = Math.max(s.climb, s.low - b.y);
      s.moved = Math.max(s.moved, Math.hypot(b.x - s.first.x, b.y - s.first.y));
    }
  }
  const best = [...seen.values()].sort((a, b) => b.moved - a.moved)[0];
  if (!best || best.moved < 30) return 'no ball moving';
  return `ball at (${best.first.x.toFixed(0)}, ${best.first.y.toFixed(0)}), climbed ${Math.round(best.climb * 0.053975)} cm`;
}

function describe(name: string, samples: readonly AxisSample[], s: NudgeSettings, frames: readonly Frame[], zero = 0): object {
  const seconds = samples.length ? samples.at(-1)!.t - samples[0]!.t : 0;
  const runs = pushRuns(samples, s);
  const holds = runs.filter((r) => r.length >= HOLD_SECONDS);
  const short = runs.filter((r) => r.length < HOLD_SECONDS);
  const vpx = simulateVpx(samples, s);
  const held = holds.reduce((n, r) => n + r.length, 0);
  const longest = (list: PushRun[]): number => list.reduce((n, r) => Math.max(n, r.length), 0);
  const strongest = (list: PushRun[]): number => list.reduce((n, r) => Math.max(n, r.peak), 0);
  say(`${name}  (${seconds.toFixed(0)} s)`);
  say(`  short pushes: ${short.length}, longest ${longest(short).toFixed(2)} s, strongest ${strongest(short).toFixed(1)} x slope`);
  say(`  held tilts:   ${holds.length}, longest ${longest(holds).toFixed(2)} s, ${held.toFixed(1)} s in all (${seconds ? ((100 * held) / seconds).toFixed(1) : 0} % of the time)`);
  say(`  VPX tilt bob: ${vpx.tilts.length ? `tilts ${vpx.tilts.length} time(s)` : 'never trips'}`);
  if (s.filter && holds.length) {
    const longestHold = holds.reduce((a, b) => (b.length > a.length ? b : a));
    const v = simulateVpx(within(samples, longestHold.start - 0.05, longestHold.end + 0.05), s);
    say(`  VPX nudge filter: lets ${v.filteredSpeed.toFixed(2)} of ${v.rawSpeed.toFixed(2)} m/s through on the longest one`);
  }
  for (const r of holds) {
    say(`    ${clock(r.start - zero)}  held ${r.length.toFixed(2)} s, mean ${r.mean.toFixed(1)} x slope (${r.up >= 0 ? 'up' : 'down'} the table ${Math.abs(r.up).toFixed(1)}), ${ballDuring(frames, r)}`);
  }
  say();
  return { name, seconds, runs, tilts: vpx.tilts };
}

/** How well the outside reading matches what VPX kept: the share of moving time on which they agree, at the best shift. */
function agreement(trace: readonly AxisSample[], frames: readonly Frame[]): { shiftMs: number; rms: number; peak: number } | null {
  const moving = frames.filter((f) => f.ax !== 0 || f.ay !== 0);
  if (!moving.length || !trace.length) return null;
  let best = { shiftMs: 0, rms: Infinity, peak: 0 };
  for (let shiftMs = -100; shiftMs <= 100; shiftMs += 2) {
    let [i, sum] = [0, 0];
    for (const f of moving) {
      const t = f.t - shiftMs / 1000;
      while (i + 1 < trace.length && trace[i + 1]!.t <= t) i++;
      sum += (trace[i]!.ax - f.ax) ** 2 + (trace[i]!.ay - f.ay) ** 2;
    }
    const rms = Math.sqrt(sum / moving.length);
    if (rms < best.rms) best = { shiftMs, rms, peak: 0 };
  }
  return { ...best, peak: moving.reduce((m, f) => Math.max(m, Math.hypot(f.ax, f.ay)), 0) };
}

const alone = arg('castrec');
const dir = alone ? null : process.argv[2];
if (!alone && !dir) throw new Error('give the session folder, or --castrec <file> --ini <file>');
const settings = readNudgeSettings(readFileSync(alone ? arg('ini')! : join(dir!, 'settings.ini'), 'utf8'));
const recordingPath = alone ?? readdirSync(dir!).filter((f) => f.endsWith('.castrec')).map((f) => join(dir!, f)).at(-1) ?? null;
const recording = recordingPath ? await readRecording(recordingPath) : null;
const parts: object[] = [];

say('CASTCADE NUDGE PROBE');
say(`gain ${settings.gainX}/${settings.gainY} %, dead zone ${settings.deadZone} %, tilt sensitivity ${settings.tilt}, nudge filter ${settings.filter ? 'on' : 'off'}`);
const balance = pushRuns([{ t: 0, ax: 0, ay: 1 }, { t: 1, ax: 0, ay: 1 }], settings)[0]?.peak ?? 0;
say(`the stick at its limit pushes ${balance.toFixed(1)} x as hard as the table's slope pulls (6.5 degrees assumed)`);
if (!settings.enabled) say('NOTE: the accelerometer is switched off in VPX (PBWEnabled = 0).');
if (settings.inputApi !== 1 || settings.lrAxis !== 1 || settings.udAxis !== 2) say('NOTE: VPX does not read the nudge from the left stick of an XInput pad here; the outside trace does not apply.');
say('"x slope" is a multiple of the pull of the table\'s own slope: 1.0 upward holds a ball still.');
say();

const tracePath = dir && existsSync(join(dir, 'trace.csv')) ? join(dir, 'trace.csv') : null;
const zeroMs = recording?.startMs ?? (tracePath ? Number(readFileSync(tracePath, 'utf8').split('\n')[1]!.split(',')[0]) : 0);
const trace = tracePath ? readTrace(tracePath, settings, zeroMs) : [];
if (dir && existsSync(join(dir, 'stages.json'))) {
  say('--- GUIDED MOVES (no table) ---');
  for (const st of JSON.parse(readFileSync(join(dir, 'stages.json'), 'utf8')) as Stage[]) {
    parts.push(describe(st.name, within(trace, (st.startMs - zeroMs) / 1000, (st.endMs - zeroMs) / 1000), settings, [], (st.startMs - zeroMs) / 1000));
  }
}
if (recording) {
  const { frames } = recording;
  const end = frames.at(-1)?.t ?? 0;
  say(`--- THE GAME, as VPX kept it (${basename(recordingPath!)}, ${frames.length} frames) ---`);
  const journal = dir ? join(dir, 'journal.jsonl') : null;
  const spans = journal && existsSync(journal) ? await ballSpans(journal, recording.startMs, end, arg('maps') ?? '') : null;
  if (!spans) say('No ball ends could be read for this table: the whole recording is one part.');
  for (const span of spans ?? [{ name: 'Whole recording', from: 0, to: end + 1 }]) {
    parts.push(describe(span.name, within(frames, span.from, span.to), settings, frames));
  }
  const match = agreement(trace, frames);
  if (match) say(`Outside reading against VPX's own: off by ${match.rms.toFixed(3)} on average where the strongest reading was ${match.peak.toFixed(2)}, at a delay of ${match.shiftMs} ms.`);
}
const report = lines.join('\n') + '\n';
if (dir) {
  writeFileSync(join(dir, 'report.txt'), report);
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ settings, holdSeconds: HOLD_SECONDS, parts }, null, 1));
}
console.log(report);
