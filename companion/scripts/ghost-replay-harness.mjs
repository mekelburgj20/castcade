// A19.2 (2026-12-12): the ghost replay, end to end on one PC, against the REAL VPX fork (docs/design/ghost-match.md §5.4, §9).
//
// One fork instance in role `match`, started the way the app starts a match table (the real `createStream3dHost` from
// `dist/`: its control server, its machine, its `launch`), on the Nudge Test table. The recorded player is what the app
// makes of a ghost: `setLocalPeer('ghost', { port, caps })`, so the machine sends this PC's VPX to the replay server's
// loopback port (`watch 127.0.0.1:<port>`) and never to a tunnel. The replay server is the real one too
// (`startGhostReplay`: its worker thread, a recording the fork itself made). What is not real: the match. The harness
// plays its part: the ghost's TURN_GRANT (`replay.begin(i)`), the host's (`setTarget('ghost', grant)`), and the grant
// moving back when the replay says the turn ended (`setTarget(null)`: the machine says `play`).
//
//   node companion/scripts/ghost-replay-harness.mjs --out <dir> --exe <cchand_GL64.exe> --template <ini> --table <vpx>
//       --recording <file.castrec> --fixture <file.castrec> --closer <ghost-replay-harness.ps1>
//       [--only turns,again,late,reaim,skip,stall,long,fixture] [--turns 20] [--turn-ms 6000]
//
// Run it through `ghost-replay-harness.ps1` (beside this file): that script saves and puts back what a VPX start changes
// on this PC (the type-library registration, BAMViewSettings.xml) and closes whatever this harness left running. Plain
// Node: nothing here needs Electron (no tunnel page: the one peer lives in this process), so no electron.exe is started.
//
// Rules this file keeps (those of match-stream-harness.mjs, whose ports are 48200-48299): every TCP port is in
// 48300-48399 on 127.0.0.1 (control 48301, the fork's stream 48310.., the replay servers 48350..); the fork runs from a
// copy whose name does not start with VPinballX (the installed Castcade takes any `VPinballX*.exe` for a game), always
// with `-Ini` (a generated one: windowed, VR off, sound off) and `CASTCADE_TEST_NOPAUSE=1`; no keyboard or mouse input
// is sent to any window (the fork's own game gets its keys inside VPX, `CASTCADE_TEST_INPUT`); the window is closed with
// WM_CLOSE by PID (through the .ps1), and only the process this harness started is ever killed, as a last resort. The
// player's plain VPX is never started. No table and no recording is written to: the two-turn recording of the `again`
// group is a new file in the run folder.
//
// Groups (--only):
//   turns    N turns of `--turn-ms` from the fork's own recording, each: grant, `watch`, `state watching`, the turn at
//            its pace, its end, `play`, `state playing`. The gate.
//   again    a second KEYFRAME on the open connection (shoot-again): the same turn played again (its stamps run back),
//            and a recording of two turns that follow each other (the second turn's stamps moved on, so the watcher
//            sees one clock: the replay's clock follows on).
//   late     the turn's clock runs 2 s (and 10 s) before the `watch`: what a late watcher gets.
//   reaim    a second `watch` mid-turn: the fork connects again and is brought up to date.
//   skip     the turn is skipped mid-way, then `play`.
//   stall    the turn ends and no `play` follows: the fork leaves by itself (`state failed stalled`). Never do this.
//   long     the whole recording as one turn: the fork's own watch statistics every 5 s.
//   fixture  N turns of the repo's fixture (fixtures/ghost/nudge-test.castrec).
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { fileReader } from '../dist/ghost/bytes.js';
import { CastrecTurnReader, CastrecWriter, FdCastrecSink, indexCastrecFrom } from '../dist/ghost/castrec.js';
import { startGhostReplay } from '../dist/ghost/replay.js';
import { frameMessage, inflatePayload, MSG_FRAME, MSG_KEYFRAME, parseMessage } from '../dist/ghost/stream-wire.js';
import { forkExeFor } from '../dist/launch/vpx-launch.js';
import { createStream3dHost, listenControl } from '../dist/main/stream3d-host.js';

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(opt('out', 'tmp/ghost-replay-harness'));
const EXE = resolve(opt('exe', String.raw`C:\code\repos\castcade-vpx-wt-handoff\build\Release\cchand_GL64.exe`));
const TEMPLATE = resolve(opt('template', String.raw`C:\code\repos\castcade-vpx-deps\run\smoke.template.ini`));
const TABLE = resolve(opt('table', String.raw`C:\code\repos\castcade-vpx-deps\run\tables\Nudge Test and Calibration.vpx`));
const RECORDING = resolve(opt('recording', String.raw`C:\code\repos\castcade-vpx-deps\run\recordings\Nudge Test and Calibration.20261116-101234.castrec`));
const FIXTURE = resolve(opt('fixture', join(here, '..', '..', 'fixtures', 'ghost', 'nudge-test.castrec')));
const CLOSER = resolve(opt('closer', join(here, 'ghost-replay-harness.ps1')));
const TURNS = Number(opt('turns', '20'));
const TURN_MS = Number(opt('turn-ms', '6000'));
const ONLY = opt('only', 'turns,again,late,reaim,skip,stall,long,fixture')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
/** How long this PC's own game runs between two recorded turns. */
const OWN_MS = 1500;
/** The exe the companion "knows" on this PC: never started; the fork is looked for beside it. */
const PLAIN_EXE = join(dirname(EXE), 'VPinballX_GL64.exe');
/** What the app would run for a match table beside that exe: the harness runs the same build from its test name. */
const FORK_AS_APP_NAMES_IT = forkExeFor(PLAIN_EXE);
const W = 640;
const H = 360;
const GHOST = 'ghost';

mkdirSync(out, { recursive: true });
const logFile = join(out, 'harness.log');
const stamp = () => {
  const d = new Date();
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};
const log = (line) => {
  const l = `[${stamp()}] ${line}`;
  console.log(l);
  appendFileSync(logFile, `${l}\n`);
};
process.on('uncaughtException', (e) => log(`UNCAUGHT ${e?.stack ?? e}`));
process.on('unhandledRejection', (e) => log(`UNHANDLED ${e?.stack ?? e}`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const until = async (cond, ms, step = 10) => {
  const end = now() + ms;
  for (;;) {
    if (cond()) return true;
    if (now() > end) return false;
    await sleep(step);
  }
};
const round = (v, digits = 0) => (v === null || v === undefined ? null : Math.round(v * 10 ** digits) / 10 ** digits);
const stats = (arr) => {
  const s = arr.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (s.length === 0) return null;
  return { n: s.length, min: round(s[0], 1), median: round(s[Math.floor(s.length / 2)], 1), p90: round(s[Math.min(s.length - 1, Math.floor(s.length * 0.9))], 1), max: round(s[s.length - 1], 1) };
};
const statsWords = (arr) => {
  const s = stats(arr);
  return s ? `min ${s.min} / median ${s.median} / p90 ${s.p90} / max ${s.max} ms (n ${s.n})` : 'none';
};

// ------------------------------------------------------------------------------------ results --
const results = [];
function check(group, name, ok, detail = '', gate = true) {
  results.push({ group, name, ok: !!ok, detail, gate });
  log(`${ok ? 'PASS' : gate ? 'FAIL' : 'NOTE'} [${group}] ${name}${detail ? `: ${detail}` : ''}`);
  return !!ok;
}
/** Something measured that is no gate: reported as it is. */
function finding(group, name, detail) {
  results.push({ group, name, ok: true, detail, gate: false, finding: true });
  log(`FOUND [${group}] ${name}: ${detail}`);
}
const summary = { groups: {} };
/** What ran when, on the wall clock: the fork's log is read by these. */
const phases = [];
const phase = (group, name) => {
  const p = { group, name, t0: Date.now(), t1: null };
  phases.push(p);
  return () => (p.t1 = Date.now());
};

// -------------------------------------------------------------------------------------- ports --
// All TCP, all 127.0.0.1, all inside 48300-48399.
const CONTROL_PORT = 48301;
let streamNext = 48310; // one per fork start, up to 48329
let replayNext = 48350; // one per replay server, up to 48389
const nextStreamPort = () => {
  if (streamNext > 48329) throw new Error('out of stream ports (48310-48329)');
  return streamNext++;
};
const nextReplayPort = () => {
  if (replayNext > 48389) throw new Error('out of replay ports (48350-48389)');
  return replayNext++;
};

// --------------------------------------------------------------------------- the fork instance --
const pidsFile = join(out, 'pids.json');
const pids = [];
const KEYS = { StartGameKey: 2, AddCreditKey: 6, PlungerKey: 28, LFlipKey: 42, RFlipKey: 54, ExitGameKey: 16 };

/** The ini of the instance: the template with a desktop window, VR off, sound off (as match-stream-harness.mjs writes it). */
function writeIni(dest) {
  const set = {
    Player: { FullScreen: '0', Width: String(W), Height: String(H), Display: '-1', WindowPosX: '20', WindowPosY: '60', PlaySound: '0', PlayMusic: '0', CacheMode: '0' },
    PlayerVR: { AskToTurnOn: '2' },
    Editor: { EnableLog: '1' },
  };
  for (const [k, v] of Object.entries(KEYS)) set.Player[k] = String(v);
  const outLines = [];
  const done = new Set();
  let sec = '';
  const flush = (s) => {
    for (const [k, v] of Object.entries(set[s] ?? {})) {
      if (done.has(`${s}/${k}`)) continue;
      outLines.push(`${k} = ${v}`);
      done.add(`${s}/${k}`);
    }
  };
  for (const l of readFileSync(TEMPLATE, 'utf8').split(/\r?\n/)) {
    const m = /^\s*\[(.+?)\]\s*$/.exec(l);
    if (m) {
      flush(sec);
      sec = m[1];
      outLines.push(l);
      continue;
    }
    const kv = /^\s*([^=;#]+?)\s*=/.exec(l);
    if (set[sec] && kv) {
      const hit = Object.keys(set[sec]).find((k) => k.toLowerCase() === kv[1].toLowerCase());
      if (hit) {
        if (!done.has(`${sec}/${hit}`)) {
          outLines.push(`${kv[1]} = ${set[sec][hit]}`);
          done.add(`${sec}/${hit}`);
        }
        continue;
      }
    }
    outLines.push(l);
  }
  flush(sec);
  writeFileSync(dest, outLines.join('\r\n'));
}

/** Keys fired inside VPX (CASTCADE_TEST_INPUT): this PC's own game is started and played, so there is a game to put back. */
function writeInput(dest, seed) {
  const ev = [];
  const tap = (t, key, hold) => ev.push([t, 1, `${t} down ${key}`], [t + hold, 0, `${t + hold} up ${key}`]);
  tap(8000, 'credit', 150);
  tap(8600, 'credit', 150);
  tap(9200, 'start', 150);
  tap(12350, 'plunger', 1200);
  tap(15200, 'start', 150);
  tap(18350, 'plunger', 1200);
  let s = seed >>> 0;
  const rnd = (n) => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) % n);
  let alt = 0;
  for (let t = 14000; t < 1_800_000; t += 700 + rnd(900)) {
    tap(t, alt++ % 2 ? 'rflip' : 'lflip', 120 + rnd(180));
    if (t % 12000 < 1600) tap(t + 300, 'plunger', 1200);
  }
  ev.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  writeFileSync(dest, ['# ghost-replay-harness.mjs: <ms from first rendered frame> <down|up> <key>', ...ev.map((e) => e[2])].join('\r\n'));
}

/** WM_CLOSE to a process's player window, by PID, through the .ps1 (no input is sent, no focus is taken). */
function wmClose(pid) {
  return new Promise((done) => {
    const p = spawn('pwsh', ['-NoProfile', '-File', CLOSER, '-ClosePid', String(pid)], { stdio: 'ignore', windowsHide: true });
    p.on('error', () => done(false));
    p.on('exit', (code) => done(code === 0));
  });
}

// ---------------------------------------------------------------------------------- this PC --
const pc = { dir: out, rec: [], lines: [], fork: null, stream: null, hello: null, lastRaw: null };
const t0 = now();
const companionLog = join(out, 'companion.log');
const controlLog = join(out, 'control.log');
const pcLog = (l) => {
  pc.lines.push(l);
  appendFileSync(companionLog, `[${stamp()}] ${l}\n`);
};
const note = (d, line) => {
  const e = { t: now(), wall: Date.now(), d, line };
  pc.rec.push(e);
  appendFileSync(controlLog, `${((e.t - t0) / 1000).toFixed(3)} ${d} ${line}\n`);
  return e;
};
pc.mark = () => pc.rec.length;
pc.waitRec = async (from, pred, ms) => {
  let hit = null;
  await until(() => (hit = pc.rec.slice(from).find(pred) ?? null) !== null, ms, 2);
  return hit;
};
pc.since = (from) => pc.rec.slice(from).map((e) => `${e.d} ${e.line}`);

/** No other PC is in this lobby, so no data connection is ever made: the tunnel end the host asks for does nothing. */
const noTunnel = () => ({
  setPeers: () => undefined,
  signal: () => undefined,
  setPlayerPort: () => undefined,
  watch: () => Promise.reject(new Error('the harness has no tunnel: the one peer lives in this process')),
  stopWatching: () => undefined,
  status: () => ({ pageError: null, peers: {}, playerPort: null, stats: { bytesIn: 0, bytesOut: 0 } }),
  setInfo: () => undefined,
  dropPeer: () => undefined,
  close: async () => undefined,
});

function makeHost() {
  // The real control listener, on this PC's port; every line in and out is kept with its time.
  const wrap = new Map();
  const listen = async (h) => {
    const l = await listenControl(
      {
        open(c) {
          const w = {
            send: (line) => {
              const ok = c.send(line);
              note('>', ok ? line : `${line}   (NOT SENT: the connection is gone)`);
              return ok;
            },
            close: () => c.close(),
          };
          wrap.set(c, w);
          pc.lastRaw = c;
          note('+', 'connection');
          h.open(w);
        },
        line(c, text) {
          note('<', text);
          if (text.startsWith('hello ')) pc.hello = text;
          h.line(wrap.get(c), text);
        },
        close(c, why) {
          note('x', why);
          h.close(wrap.get(c), why);
          wrap.delete(c);
        },
      },
      CONTROL_PORT,
    );
    if (l.port !== CONTROL_PORT) throw new Error(`control port ${CONTROL_PORT} is not free on 127.0.0.1 (got ${l.port})`);
    return l;
  };
  return createStream3dHost({
    log: { info: pcLog, warn: (l) => pcLog(`WARN ${l}`) },
    logsDir: out,
    pageDir: out,
    vpxExe: () => PLAIN_EXE,
    // The fork "is beside the VPX exe"; the harness starts it from its test name.
    exists: async (path) => path === FORK_AS_APP_NAMES_IT,
    iceServers: () => [],
    tunnel: noTunnel,
    freePort: async () => nextStreamPort(),
    ports: { read: () => JSON.stringify({ controlPort: CONTROL_PORT }), write: () => undefined },
    listen,
  });
}

/** Start this PC's match table as the app does: `Stream3dHost.launch`, then the process with what it returned. */
async function startFork(host) {
  const launch = await host.launch('auto');
  if (!launch) throw new Error('launch(auto) returned null: the app would start the plain VPX here');
  const instDir = join(out, 'vpx-1');
  mkdirSync(instDir, { recursive: true });
  const ini = join(instDir, 'vpx.ini');
  writeIni(ini);
  const input = join(instDir, 'input.txt');
  writeInput(input, 4711);
  const streamLog = launch.options.env.CASTCADE_STREAM_LOG;
  if (existsSync(streamLog)) renameSync(streamLog, streamLog.replace(/\.log$/, `.before-${Date.now()}.log`));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CASTCADE_|ELECTRON_)/i.test(k)) env[k] = v;
  Object.assign(env, launch.options.env, { CASTCADE_TEST_NOPAUSE: '1', CASTCADE_TEST_INPUT: input });
  const mark = pc.mark();
  const child = spawn(EXE, ['-Ini', ini, '/ExtMinimized', '-Play', TABLE], { cwd: instDir, env, stdio: 'ignore', windowsHide: false });
  const f = { child, pid: child.pid ?? null, exited: false, code: null, streamLog, startedAt: now(), killedByHarness: false, readyMs: null };
  child.on('error', (e) => log(`the fork did not start: ${e.message}`));
  child.on('exit', (code) => {
    f.exited = true;
    f.code = code;
    launch.options.onExit?.(code);
    log(`fork PID ${f.pid} exited, code ${code}${f.killedByHarness ? ' (killed by the harness: its own process)' : ''}`);
  });
  pc.fork = f;
  if (f.pid) {
    pids.push({ name: 'ghost-replay', pid: f.pid, exe: EXE, startedAt: Date.now() });
    writeFileSync(pidsFile, JSON.stringify(pids, null, 2));
    launch.spawned?.(f.pid);
  }
  log(`fork PID ${f.pid} started as the app would (${launch.options.exe} is run from ${EXE}); ${launch.options.env.CASTCADE_STREAM_ADDR}, control ${launch.options.env.CASTCADE_STREAM_CONTROL}, watch delay ${launch.options.env.CASTCADE_STREAM_DELAY_MS} ms`);
  const ready = await until(() => f.exited || pc.rec.slice(mark).some((e) => e.d === '<' && e.line === 'state playing'), 150_000, 20);
  f.readyMs = ready && !f.exited ? now() - f.startedAt : null;
  return f;
}

async function closeFork() {
  const f = pc.fork;
  if (!f || f.exited) return true;
  await wmClose(f.pid);
  if (await until(() => f.exited, 25_000, 50)) return true;
  log(`fork PID ${f.pid} did not close on WM_CLOSE; last resort: killing the harness's own process`);
  f.killedByHarness = true;
  f.child.kill();
  await until(() => f.exited, 10_000, 50);
  return false;
}

// ------------------------------------------------------------------------------- recordings --
async function readRecording(path) {
  const handle = await open(path, 'r');
  try {
    const size = (await handle.stat()).size;
    const index = await indexCastrecFrom(fileReader(handle, size));
    const key = index.chunks.find((c) => c.type === MSG_KEYFRAME);
    const frames = index.chunks.filter((c) => c.type === MSG_FRAME);
    return { path, size, index, header: index.header, keyUs: key ? key.timeUs : null, frames: frames.length, lastFrameUs: frames.length ? frames[frames.length - 1].timeUs : 0 };
  } finally {
    await handle.close();
  }
}

/** A turn of the recording: from its KEYFRAME, `ms` long (or to its last FRAME). A turn may end anywhere; it starts at a KEYFRAME. */
const turnOf = (rec, ms) => ({ startUs: rec.keyUs, endUs: Math.min(rec.lastFrameUs, rec.keyUs + Math.round(ms * 1000)) });
const framesIn = (rec, t) => rec.index.chunks.filter((c) => (c.type === MSG_FRAME || c.type === MSG_KEYFRAME) && c.timeUs >= t.startUs && c.timeUs <= t.endUs).length;

/**
 * A recording of two turns that follow each other, made of the first `ms` of `rec` twice. The second copy's KEYFRAME
 * and FRAMEs carry stamps and chunk times moved on by the first copy's length, so to a watcher the second turn's clock
 * is the first one's, running on: what a shoot-again turn is in a real recording. (A KEYFRAME is a whole table state:
 * the table jumps back to the turn's first moment, which is what a keyframe may do.) The moved messages are framed
 * again undeflated; nothing else in them is touched.
 */
async function writeTwoTurns(rec, ms, dest) {
  const handle = await open(rec.path, 'r');
  const fd = openSync(dest, 'w');
  try {
    const reader = new CastrecTurnReader(rec.index, fileReader(handle, rec.size));
    const first = turnOf(rec, ms);
    const loaded = await reader.load(first);
    const w = new CastrecWriter(new FdCastrecSink(fd), rec.header, { startFileTime: rec.header.startFileTime });
    w.write(0, loaded.hello.bytes);
    for (const c of loaded.chunks) w.write(c.timeUs, c.bytes);
    const last = loaded.chunks[loaded.chunks.length - 1];
    // One frame interval after the last frame: where the next frame would have been.
    const shiftUs = last.timeUs - first.startUs + Math.round((last.timeUs - first.startUs) / Math.max(1, loaded.chunks.length - 1));
    // The frame counter runs on too: a KEYFRAME carries the count of the last FRAME before it (stream-wire.ts `peekStampSeq`).
    const seqShift = loaded.chunks.length - 1;
    for (const c of loaded.chunks) {
      const m = parseMessage(c.bytes);
      const payload = Buffer.from(inflatePayload(m));
      payload.writeBigUInt64LE(payload.readBigUInt64LE(0) + BigInt(shiftUs), 0);
      payload.writeUInt32LE((payload.readUInt32LE(8) + seqShift) >>> 0, 8);
      w.write(c.timeUs + shiftUs, frameMessage(m.type, payload));
    }
    w.close();
    return { turns: [{ startUs: first.startUs, endUs: first.startUs + shiftUs }, { startUs: first.startUs + shiftUs, endUs: last.timeUs + shiftUs }], chunksPerTurn: loaded.chunks.length, shiftUs };
  } finally {
    closeSync(fd);
    await handle.close();
  }
}

// ----------------------------------------------------------------------------- the ghost's side --
let host = null;
let turnNo = 0;

/** A replay server for `source` and `turns`, and this PC's VPX told where the ghost is watched. */
async function openReplay(group, source, turns, extra = {}) {
  const events = [];
  const evLog = join(out, `replay-${group}.log`);
  const replay = startGhostReplay({
    source,
    turns,
    port: nextReplayPort(),
    log: { info: (l) => appendFileSync(evLog, `[${stamp()}] ${l}\n`), warn: (l) => appendFileSync(evLog, `[${stamp()}] WARN ${l}\n`) },
    onEvent: (e) => events.push({ ...e, t: now(), wall: Date.now() }),
    ...extra,
  });
  const t = now();
  const ready = await replay.prepare();
  const r = { group, replay, events, ready, prepareMs: now() - t, ended: [] };
  replay.onTurnEnded((index) => r.ended.push({ index, t: now() }));
  host.setLocalPeer(GHOST, { port: ready.port, caps: { build: ready.info.build, partCount: ready.info.partCount, hash: ready.info.hash }, name: 'Ghost' });
  await until(() => pc.stream.status().players.find((p) => p.id === GHOST)?.mode === '3d', 3000);
  log(`[${group}] replay server on 127.0.0.1:${ready.port}: ${ready.turns.length} turn(s), prepared in ${round(r.prepareMs, 1)} ms; this PC shows the ghost as: ${pc.stream.status().players.find((p) => p.id === GHOST)?.line}`);
  return r;
}

const eventsSince = (r, from, type) => r.events.slice(from).filter((e) => e.type === type);

/**
 * One recorded turn, as a match runs it. `lateMs`: the `watch` goes out that long after the turn's clock started.
 * `again`: the fork is still watching (a shoot-again turn): no `watch` is expected, the KEYFRAME comes on the open
 * connection. `hold`: how the turn is left: 'play' (the grant moves on), 'stay' (the caller goes on with the next turn).
 */
async function ghostTurn(r, index, o = {}) {
  const { lateMs = 0, again = false, hold = 'play', midway = null } = o;
  turnNo += 1;
  const key = String(turnNo);
  const row = { turn: turnNo, index, again, lateMs, ok: true, why: [], watchingMs: null, playingMs: null, answer: null, failed: [], stats: null, lengthMs: null, followsOn: null, connections: 0, startToWatchMs: null };
  const mark = pc.mark();
  const ev0 = r.events.length;
  const ended0 = r.ended.length;
  const done = phase(r.group, `turn ${turnNo}`);
  // The ghost's TURN_GRANT and the host's are the same moment in a match.
  const tStart = now();
  const start = await r.replay.begin(index);
  if (!start) {
    row.ok = false;
    row.why.push('the turn did not start on the worker');
  } else {
    row.lengthMs = start.lengthMs;
    row.followsOn = start.followsOn;
  }
  if (lateMs > 0) await sleep(lateMs);
  pc.stream.setTarget(GHOST, key);
  if (!again) {
    const sent = await pc.waitRec(mark, (e) => e.d === '>' && e.line.startsWith('watch '), 3000);
    if (!sent) {
      row.ok = false;
      row.why.push('no watch was sent');
    } else {
      row.startToWatchMs = sent.t - tStart;
      if (sent.line !== `watch 127.0.0.1:${r.ready.port}`) {
        row.ok = false;
        row.why.push(`the watch names another address: "${sent.line}"`);
      }
      const ans = await pc.waitRec(pc.rec.indexOf(sent) + 1, (e) => e.d === '<' && /^state (watching|failed)/.test(e.line), 8000);
      row.answer = ans?.line ?? null;
      if (ans?.line === 'state watching') row.watchingMs = ans.t - sent.t;
      else {
        row.ok = false;
        row.why.push(`watch answered by ${ans ? `"${ans.line}"` : 'nothing in 8 s'}`);
      }
    }
  }
  if (midway) await midway(row);
  // The replay says when the turn is over (its recorded length, or a skip): the ghost's BALL_END.
  const over = await until(() => r.ended.length > ended0, (start?.lengthMs ?? 0) + 5000, 2);
  if (!over) {
    row.ok = false;
    row.why.push('the replay never said the turn ended');
  }
  // The worker's own account of the turn comes a moment after a skip (the listeners were told inside `skip()`).
  await until(() => eventsSince(r, ev0, 'turnEnded').length > 0, 2000, 2);
  const endEv = eventsSince(r, ev0, 'turnEnded')[0] ?? null;
  row.stats = endEv?.stats ?? null;
  row.how = endEv?.how ?? null;
  row.connections = eventsSince(r, ev0, 'watcher').filter((e) => e.state === 'connected').length;
  if (hold === 'play') {
    const m2 = pc.mark();
    pc.stream.setTarget(null);
    const play = await pc.waitRec(m2, (e) => e.d === '>' && e.line === 'play', 3000);
    const ans = play ? await pc.waitRec(pc.rec.indexOf(play) + 1, (e) => e.d === '<' && /^state /.test(e.line), 4000) : null;
    if (!play) {
      row.ok = false;
      row.why.push('no play was sent');
    } else if (!ans || ans.line !== 'state playing') {
      row.ok = false;
      row.why.push(`play answered by ${ans ? `"${ans.line}"` : 'nothing in 4 s'}`);
    } else row.playingMs = ans.t - play.t;
  }
  row.failed = pc.rec.slice(mark).filter((e) => e.d === '<' && e.line.startsWith('state failed')).map((e) => e.line);
  if (row.failed.length > 0) {
    row.ok = false;
    row.why.push(`the fork said ${row.failed.join(', ')}`);
  }
  done();
  return row;
}

const rowWords = (r) =>
  `turn ${r.turn}${r.again ? ' (on the open connection)' : ''}: ${r.again ? '' : `state watching after ${round(r.watchingMs) ?? '?'} ms${r.lateMs ? ` (watch ${r.lateMs} ms after the turn began)` : ''}, `}${r.stats ? `${r.stats.chunks} frames sent (${r.stats.catchUpChunks} to catch up), worst ${round(r.stats.worstLateMs, 1)} ms late, mean ${round(r.stats.meanLateMs, 1)} ms, ${r.stats.lateSends} sent 20 ms late or more` : 'no stats'}${r.followsOn ? ', its clock following on' : ''}${r.playingMs !== null ? `, state playing after ${round(r.playingMs)} ms` : ''}${r.ok ? '' : `   PROBLEM: ${r.why.join('; ')}`}`;

// ------------------------------------------------------------------------ what the fork logged --
const lineTime = (line) => {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3}) /.exec(line);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])).getTime() : null;
};
function readForkLog(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/\] balls t=/.test(line)) continue;
    const t = lineTime(line);
    if (t !== null) rows.push({ t, line });
  }
  return rows;
}
/** The fork's own account of what it did between two wall-clock times (a group's phases). */
function forkAccount(rows, from, to) {
  const a = { keyframes: 0, keyframeFailed: 0, statsLines: 0, received: 0, starved: 0, buffering: 0, jumps: 0, gaps: 0, replayFailed: 0, unresolved: 0, sessions: 0, sessionGaps: 0, gapLines: [], timelineLines: [], back: {}, physicsDifferent: 0, lost: 0, malformed: 0, warnings: [], errors: [], restamped: null, offsetsUs: [] };
  for (const { t, line } of rows) {
    if (t < from || t > to) continue;
    let m;
    if ((m = /keyframe applied: .*\((\d+) replayed, (\d+) failed or unresolved\)/.exec(line))) {
      a.keyframes += 1;
      a.keyframeFailed += Number(m[2]);
    } else if ((m = /\[watch pid \d+\] stats .*received (\d+) .*starved (\d+), buffering (\d+), jumps (\d+);.*failed (\d+), unresolved (\d+).*clock offset (-?\d+) us.*gaps (\d+)/.exec(line))) {
      a.statsLines += 1;
      a.received += Number(m[1]);
      a.starved += Number(m[2]);
      a.buffering += Number(m[3]);
      a.jumps += Number(m[4]);
      a.replayFailed += Number(m[5]);
      a.unresolved += Number(m[6]);
      a.offsetsUs.push(Number(m[7]));
      a.gaps += Number(m[8]);
      const rs = /frames restamped so far (\d+), re-based (\d+)/.exec(line);
      if (rs) a.restamped = `${rs[1]} restamped, ${rs[2]} re-based`;
    } else if ((m = /\[watch pid \d+\] whole session: (\d+) gaps/.exec(line))) {
      a.sessions += 1;
      a.sessionGaps += Number(m[1]);
    } else if (/\] stream gap: /.test(line)) a.gapLines.push(line.slice(24, 330));
    else if (/\] timeline /.test(line) || /player's clock/.test(line)) a.timelineLines.push(line.slice(24, 330));
    else if ((m = /back to playing \((.*?)\) after .*own physics state (identical|DIFFERENT)/.exec(line))) {
      a.back[m[1]] = (a.back[m[1]] ?? 0) + 1;
      if (m[2] === 'DIFFERENT') a.physicsDifferent += 1;
    } else if (/connection lost/.test(line)) a.lost += 1;
    else if (/malformed|unexpected message type/.test(line)) a.malformed += 1;
    if (/\] WARNING /.test(line) && !/names that do not resolve with GetIDsOfNames|has NO Table1_Paused handler|the player runs build/.test(line)) a.warnings.push(line.slice(0, 300));
    if (/\] ERROR /.test(line)) a.errors.push(line.slice(0, 300));
  }
  return a;
}
const accountWords = (a) =>
  `${a.keyframes} keyframes applied (${a.keyframeFailed} calls failed), ${a.statsLines} stats lines: received ${a.received}, starved ${a.starved}, buffering ${a.buffering}, jumps ${a.jumps}, gaps ${a.gaps}, replayed calls failed ${a.replayFailed}, unresolved ${a.unresolved}${a.offsetsUs.length ? `, clock offset ${Math.min(...a.offsetsUs)}..${Math.max(...a.offsetsUs)} us` : ''}${a.restamped ? `, ${a.restamped}` : ''}; ${a.sessions} watch sessions ended with ${a.sessionGaps} gaps; back to playing ${JSON.stringify(a.back)}, own physics different ${a.physicsDifferent}; connection lost ${a.lost}, malformed ${a.malformed}, warnings ${a.warnings.length}, errors ${a.errors.length}`;
const groupSpan = (group) => {
  const ps = phases.filter((p) => p.group === group);
  return ps.length ? { from: Math.min(...ps.map((p) => p.t0)) - 50, to: Math.max(...ps.map((p) => p.t1 ?? Date.now())) + 400 } : null;
};

// -------------------------------------------------------------------------------- the groups --
/** N turns, each a whole hand-over: the gate. */
async function turnsGroup(G, rec, n, turnMs) {
  const turn = turnOf(rec, turnMs);
  const r = await openReplay(G, { path: rec.path }, [turn]);
  const want = framesIn(rec, turn);
  const rows = [];
  try {
    for (let i = 0; i < n; i++) {
      const row = await ghostTurn(r, 0);
      if (row.stats && row.stats.chunks !== want) {
        row.ok = false;
        row.why.push(`${row.stats.chunks} frames sent, the turn has ${want}`);
      }
      if (row.connections !== 1) {
        row.ok = false;
        row.why.push(`${row.connections} watcher connections in the turn, not 1`);
      }
      if (row.how !== 'end') {
        row.ok = false;
        row.why.push(`the turn ended by ${row.how}`);
      }
      rows.push(row);
      log(`[${G}] ${rowWords(row)}`);
      await sleep(OWN_MS); // this PC's own ball
    }
  } finally {
    await r.replay.closed();
  }
  const clean = rows.filter((x) => x.ok).length;
  const watching = rows.map((x) => x.watchingMs);
  const playing = rows.map((x) => x.playingMs);
  const worst = Math.max(0, ...rows.map((x) => x.stats?.worstLateMs ?? 0));
  const lateSends = rows.reduce((s, x) => s + (x.stats?.lateSends ?? 0), 0);
  const sent = rows.reduce((s, x) => s + (x.stats?.chunks ?? 0), 0);
  check(G, `${n} turns of ${round((turn.endUs - turn.startUs) / 1e6, 2)} s (${want} frames each), each clean: watch, state watching, the turn at its pace, play, state playing, no state failed`, clean === n, `${clean} of ${n} clean${clean === n ? '' : `: ${rows.filter((x) => !x.ok).map(rowWords).join(' | ')}`}`);
  check(G, 'state watching within 4 s of every watch', watching.every((v) => typeof v === 'number' && v < 4000), `watch -> state watching ${statsWords(watching)}`);
  check(G, 'state playing after every play, no state failed in between', rows.every((x) => typeof x.playingMs === 'number' && x.failed.length === 0), `play -> state playing ${statsWords(playing)}`);
  check(G, 'the worst send against its due time is under 20 ms', worst < 20, `worst ${round(worst, 2)} ms over ${sent} frames; ${lateSends} sent 20 ms late or more; per-turn worst ${statsWords(rows.map((x) => x.stats?.worstLateMs))}; per-turn mean ${statsWords(rows.map((x) => x.stats?.meanLateMs))}`);
  finding(G, 'the watch goes out after the turn began (the catch-up every turn has)', `turn start -> watch sent ${statsWords(rows.map((x) => x.startToWatchMs))}; frames sent at once to catch up, per turn ${JSON.stringify(stats(rows.map((x) => x.stats?.catchUpChunks)))}`);
  summary.groups[G] = { turnMs: (turn.endUs - turn.startUs) / 1000, frames: want, clean, n, watchingMs: stats(watching), playingMs: stats(playing), worstLateMs: round(worst, 2), lateSends, sent, rows: rows.map((x) => ({ ...x, watchingMs: round(x.watchingMs, 1), playingMs: round(x.playingMs, 1) })) };
  return rows;
}

/** A second KEYFRAME on the open connection. */
async function againGroup(rec) {
  const G = 'again';
  // (a) the same turn again: its stamps run back by the turn's length.
  {
    const turn = turnOf(rec, TURN_MS);
    const r = await openReplay(`${G}-same`, { path: rec.path }, [turn]);
    try {
      const m = pc.mark();
      const a = await ghostTurn(r, 0, { hold: 'stay' });
      const b = await ghostTurn(r, 0, { again: true });
      log(`[${G}] same turn: ${rowWords(a)}`);
      log(`[${G}] same turn: ${rowWords(b)}`);
      const watches = pc.rec.slice(m).filter((e) => e.d === '>' && e.line.startsWith('watch ')).length;
      const conns = r.events.filter((e) => e.type === 'watcher' && e.state === 'connected').length;
      check(G, 'the same turn played again on the open connection: its KEYFRAME is taken (no state failed), one watch, one connection, then play', a.ok && b.ok && watches === 1 && conns === 1 && b.followsOn === false, `${watches} watch line(s), ${conns} connection(s); second pass ${b.stats?.chunks} frames, worst ${round(b.stats?.worstLateMs, 1)} ms late; state playing after ${round(b.playingMs)} ms${a.ok && b.ok ? '' : `; ${[...a.why, ...b.why].join('; ')}`}`);
      summary.groups[`${G}-same`] = { a, b, watches, conns };
    } finally {
      await r.replay.closed();
    }
    await sleep(OWN_MS);
  }
  // (b) two turns that follow each other in the recording: the replay's clock follows on.
  {
    const file = join(out, 'two-turns.castrec');
    const two = await writeTwoTurns(rec, TURN_MS, file);
    const r = await openReplay(`${G}-follow`, { path: file }, two.turns);
    try {
      const m = pc.mark();
      const a = await ghostTurn(r, 0, { hold: 'stay' });
      const b = await ghostTurn(r, 1, { again: true });
      log(`[${G}] two turns: ${rowWords(a)}`);
      log(`[${G}] two turns: ${rowWords(b)}`);
      const watches = pc.rec.slice(m).filter((e) => e.d === '>' && e.line.startsWith('watch ')).length;
      const conns = r.events.filter((e) => e.type === 'watcher' && e.state === 'connected').length;
      check(G, 'a second turn that follows in the recording (shoot-again): its KEYFRAME is taken on the open connection, the clock follows on', a.ok && b.ok && watches === 1 && conns === 1 && b.followsOn === true && b.stats?.chunks === two.chunksPerTurn, `${watches} watch line(s), ${conns} connection(s); second turn ${b.stats?.chunks} of ${two.chunksPerTurn} frames, ${b.stats?.catchUpChunks} sent at once for the gap, worst ${round(b.stats?.worstLateMs, 1)} ms late${a.ok && b.ok ? '' : `; ${[...a.why, ...b.why].join('; ')}`}`);
      summary.groups[`${G}-follow`] = { a, b, watches, conns, shiftUs: two.shiftUs };
    } finally {
      await r.replay.closed();
    }
    await sleep(OWN_MS);
  }
}

/** A watcher that is told to watch well after the turn began. */
async function lateGroup(rec) {
  const G = 'late';
  const out2 = {};
  for (const [lateMs, turnMs] of [
    [2000, 8000],
    [10000, 16000],
  ]) {
    const turn = turnOf(rec, turnMs);
    const r = await openReplay(`${G}-${lateMs}`, { path: rec.path }, [turn]);
    try {
      const row = await ghostTurn(r, 0, { lateMs });
      log(`[${G}] ${rowWords(row)}`);
      const want = framesIn(rec, turn);
      check(G, `the watch ${lateMs / 1000} s after the turn began: state watching, every frame of the turn sent, play, state playing`, row.ok && row.stats?.chunks === want, `state watching ${round(row.watchingMs)} ms after the watch; ${row.stats?.chunks} of ${want} frames, ${row.stats?.catchUpChunks} of them at once; worst paced send ${round(row.stats?.worstLateMs, 1)} ms late${row.ok ? '' : `; ${row.why.join('; ')}`}`, false);
      out2[lateMs] = row;
    } finally {
      await r.replay.closed();
    }
    await sleep(OWN_MS);
  }
  summary.groups[G] = out2;
}

/** A second `watch` for the same address mid-turn (rule 11): the fork drops its connection and connects again. */
async function reaimGroup(rec) {
  const G = 'reaim';
  const turn = turnOf(rec, 9000);
  const r = await openReplay(G, { path: rec.path }, [turn]);
  try {
    let again = null;
    const row = await ghostTurn(r, 0, {
      midway: async () => {
        await sleep(4000);
        const m = pc.mark();
        // By hand, as the machine words it: the machine itself re-aims only when the player up changes.
        const ok = pc.lastRaw?.send(`watch 127.0.0.1:${r.ready.port}`);
        const sent = note('>', `watch 127.0.0.1:${r.ready.port}   (by the harness: a re-aim mid-turn${ok ? '' : ', NOT SENT'})`);
        const ans = await pc.waitRec(m, (e) => e.d === '<' && /^state /.test(e.line), 6000);
        again = { answer: ans?.line ?? null, ms: ans ? ans.t - sent.t : null };
      },
    });
    log(`[${G}] ${rowWords(row)}; the second watch was answered by ${again?.answer ?? 'nothing'}${again?.ms != null ? ` after ${round(again.ms)} ms` : ''}`);
    const want = framesIn(rec, turn);
    const first = r.events.find((e) => e.type === 'watcher' && e.state === 'disconnected');
    check(G, 'a second watch mid-turn: the fork connects again, is brought up to date (state watching again, no state failed), and the turn ends in play', row.ok && row.connections === 2 && again?.answer === 'state watching', `${row.connections} connections; the second watch answered by "${again?.answer}" after ${round(again?.ms)} ms; ${row.stats?.chunks} frames sent in all for a turn of ${want}: ${first?.chunks ?? '?'} to the first connection (it ended: ${first?.why ?? '?'}), then ${row.stats?.catchUpChunks} at once to the new one and the rest at their pace${row.ok ? '' : `; ${row.why.join('; ')}`}`, false);
    summary.groups[G] = { row, again };
  } finally {
    await r.replay.closed();
  }
  await sleep(OWN_MS);
}

/** Skip mid-turn, then the grant moves on. */
async function skipGroup(rec) {
  const G = 'skip';
  const turn = turnOf(rec, 9000);
  const r = await openReplay(G, { path: rec.path }, [turn]);
  try {
    const row = await ghostTurn(r, 0, {
      midway: async () => {
        await sleep(3000);
        r.replay.skip();
      },
    });
    log(`[${G}] ${rowWords(row)}`);
    check(G, 'a skip mid-turn: the turn ends at once, play, state playing, no state failed', row.ok && row.how === 'skip' && (row.stats?.chunks ?? 0) < framesIn(rec, turn), `${row.stats?.chunks} of ${framesIn(rec, turn)} frames were sent; state playing ${round(row.playingMs)} ms after play${row.ok ? '' : `; ${row.why.join('; ')}`}`, false);
    summary.groups[G] = { row };
  } finally {
    await r.replay.closed();
  }
  await sleep(OWN_MS);
}

/** The turn ends and nobody says `play`: what the fork does, and after how long. */
async function stallGroup(rec) {
  const G = 'stall';
  const turn = turnOf(rec, 3000);
  const r = await openReplay(G, { path: rec.path }, [turn]);
  try {
    const m = pc.mark();
    const row = await ghostTurn(r, 0, { hold: 'stay' });
    const endedAt = r.ended.at(-1)?.t ?? now();
    const lastFrameAt = endedAt - 100; // the turn is held 100 ms after its last frame
    const done = phase(G, 'no play');
    const failed = await pc.waitRec(m, (e) => e.d === '<' && e.line.startsWith('state failed'), 8000);
    const playing = failed ? await pc.waitRec(pc.rec.indexOf(failed) + 1, (e) => e.d === '<' && e.line === 'state playing', 4000) : null;
    await sleep(300);
    done();
    // The machine heard `state failed`: it calls nobody back (rule 3). The grant moves on all the same.
    pc.stream.setTarget(null);
    log(`[${G}] ${rowWords(row)}; then no play: ${failed ? `"${failed.line}" ${round(failed.t - lastFrameAt)} ms after the last frame, ` : 'no state failed within 8 s, '}${playing ? `state playing ${round(playing.t - failed.t)} ms later` : 'no state playing'}; lines since: ${pc.since(m).join(' | ')}`);
    check(G, 'a turn that ended with no play: the fork leaves by itself with "state failed stalled" about 3 s after the last frame, then "state playing" (never do this)', failed?.line === 'state failed stalled' && !!playing, `${failed ? `"${failed.line}" ${round(failed.t - lastFrameAt)} ms after the last frame was sent (${round(failed.t - endedAt)} ms after the replay said the turn ended)` : 'no state failed'}; ${playing ? `state playing ${round(playing.t - failed.t)} ms after it` : 'no state playing'}`, false);
    summary.groups[G] = { row, failed: failed?.line ?? null, afterLastFrameMs: failed ? round(failed.t - lastFrameAt) : null };
  } finally {
    await r.replay.closed();
  }
  await sleep(OWN_MS + 1000);
}

/** The whole recording as one turn: the fork's own statistics, a line every 5 s. */
async function longGroup(rec) {
  const G = 'long';
  const turn = turnOf(rec, 3_600_000);
  const r = await openReplay(G, { path: rec.path }, [turn]);
  try {
    const row = await ghostTurn(r, 0);
    log(`[${G}] ${rowWords(row)}`);
    check(G, `the whole recording as one turn (${round((turn.endUs - turn.startUs) / 1e6, 1)} s): clean, every frame sent`, row.ok && row.stats?.chunks === framesIn(rec, turn), `${row.stats?.chunks} of ${framesIn(rec, turn)} frames, worst ${round(row.stats?.worstLateMs, 2)} ms late, mean ${round(row.stats?.meanLateMs, 2)} ms, ${row.stats?.lateSends} sent 20 ms late or more${row.ok ? '' : `; ${row.why.join('; ')}`}`);
    summary.groups[G] = { row };
  } finally {
    await r.replay.closed();
  }
  await sleep(OWN_MS);
}

// --------------------------------------------------------------------------------------- main --
async function main() {
  log(`ghost-replay-harness: out ${out}; fork ${EXE}; node ${process.version} (${process.execPath}), no Electron; groups ${ONLY.join(', ')}; ${TURNS} turns of ${TURN_MS} ms`);
  for (const f of [EXE, TEMPLATE, TABLE, RECORDING, FIXTURE, CLOSER]) if (!existsSync(f)) throw new Error(`missing: ${f}`);
  if (/^vpinballx/i.test(EXE.split(/[\\/]/).pop())) throw new Error('the fork must run under a name that does not start with VPinballX (the installed Castcade would take it for a game)');
  const started = now();
  const rec = await readRecording(RECORDING);
  const fix = await readRecording(FIXTURE);
  for (const x of [rec, fix]) log(`recording ${x.path}: ${x.size} bytes, ${round(x.index.durationUs / 1e6, 2)} s, ${x.frames} frames, keyframe at ${x.keyUs} us; table '${x.header.tableFile}', ${x.header.partCount} parts, hash ${x.header.hash}, build ${x.header.build}${x.index.problem ? `; ${x.index.problem}` : ''}`);

  host = makeHost();
  let rows = [];
  try {
    // The lobby of one person and its recorded player, as the app opens it.
    pc.stream = host.open({ localId: 'me', setting: 'auto', sendSignal: () => undefined });
    pc.stream.setPeers([{ id: GHOST, name: 'Ghost' }]);
    const f = await startFork(host);
    const helloRe = /^hello 1 (\S+) (\d+) ([0-9a-f]{16}) (\d+)$/;
    const hm = helloRe.exec(pc.hello ?? '');
    const facts = host.forkFacts();
    check('fork', 'the fork says hello and state playing on the control connection (role match)', f.readyMs !== null && !!hm && !!facts, `"${pc.hello}" after ${round(f.readyMs)} ms; build ${facts?.build}, ${facts?.partCount} parts, hash ${facts?.hash}, stream port ${facts?.streamPort}`);
    summary.fork = { exe: EXE, hello: pc.hello, facts, readyMs: round(f.readyMs) };
    if (f.readyMs === null || !facts) throw new Error('the fork did not come up: nothing else can run');
    const same = (x) => x.header.partCount === facts.partCount && x.header.hash === facts.hash;
    for (const [name, x] of [
      ['the fork\'s own recording', rec],
      ['the repo fixture', fix],
    ]) {
      check('fork', `${name} is of the table the fork has open (part count and hash of its header against the control hello)`, same(x), `recording ${x.header.partCount} parts, hash ${x.header.hash}; fork ${facts.partCount} parts, hash ${facts.hash}${same(x) ? '' : ': THE GROUPS ON THIS RECORDING DO NOT RUN'}`);
    }
    finding('fork', 'builds', `the recording was made by build "${rec.header.build}", the fork that plays it says "${facts.build}" (the preflight of a ghost match wants them equal; here they are ${rec.header.build === facts.build ? 'equal' : 'not, and the run says whether these two builds agree on the state bytes'})`);
    await sleep(13_000); // this PC's own game starts (credit, start, plunger) before the first turn
    if (same(rec)) {
      if (ONLY.includes('turns')) rows = await turnsGroup('turns', rec, TURNS, TURN_MS);
      if (ONLY.includes('again')) await againGroup(rec);
      if (ONLY.includes('late')) await lateGroup(rec);
      if (ONLY.includes('reaim')) await reaimGroup(rec);
      if (ONLY.includes('skip')) await skipGroup(rec);
      if (ONLY.includes('stall')) await stallGroup(rec);
      if (ONLY.includes('long')) await longGroup(rec);
    }
    if (same(fix) && ONLY.includes('fixture')) await turnsGroup('fixture', fix, TURNS, 3_600_000);
  } finally {
    pc.stream?.setTarget(null);
    await sleep(500);
    const closedClean = await closeFork();
    await pc.stream?.close().catch(() => undefined);
    await host.stop().catch(() => undefined);
    check('fork', 'the fork closed on WM_CLOSE and exited with code 0', closedClean && pc.fork?.code === 0, `exit ${pc.fork?.code}${pc.fork?.killedByHarness ? ' (killed)' : ''}`);
  }

  // ---- the fork's own log, by group ----
  const forkRows = readForkLog(pc.fork.streamLog);
  const accounts = {};
  for (const g of [...new Set(phases.map((p) => p.group))]) {
    const span = groupSpan(g);
    if (!span) continue;
    const a = forkAccount(forkRows, span.from, span.to);
    accounts[g] = a;
    log(`fork log [${g}]: ${accountWords(a)}`);
    for (const l of [...a.gapLines.slice(0, 6), ...a.timelineLines.slice(0, 6), ...a.warnings.slice(0, 4), ...a.errors.slice(0, 4)]) log(`    ${l}`);
  }
  summary.forkLog = accounts;
  for (const g of ['turns', 'fixture']) {
    const a = accounts[g];
    if (!a) continue;
    const n = summary.groups[g]?.n ?? 0;
    check(g, "the fork's own log: no starved or stalled watch, no gap, no failed call, the own game identical after every watch, no ERROR", a.starved === 0 && a.gaps === 0 && a.sessionGaps === 0 && a.replayFailed === 0 && a.unresolved === 0 && a.keyframeFailed === 0 && a.physicsDifferent === 0 && a.lost === 0 && a.malformed === 0 && a.errors.length === 0 && (a.back.play ?? 0) === n && Object.keys(a.back).every((k) => k === 'play'), accountWords(a));
  }
  for (const g of Object.keys(accounts).filter((x) => !['turns', 'fixture'].includes(x))) {
    const a = accounts[g];
    finding(g, "the fork's own log", accountWords(a));
  }
  const all = forkAccount(forkRows, 0, Number.MAX_SAFE_INTEGER);
  check('fork', "the fork's whole log: no ERROR, no malformed message, own physics state identical after every watch", all.errors.length === 0 && all.malformed === 0 && all.physicsDifferent === 0, accountWords(all));

  const gates = results.filter((r) => r.gate);
  const failed = gates.filter((r) => !r.ok);
  log('');
  log('================ SUMMARY ================');
  for (const r of results) log(`${r.finding ? 'FOUND' : r.ok ? 'PASS' : r.gate ? 'FAIL' : 'NOTE'} [${r.group}] ${r.name}${r.finding || !r.ok || !r.gate ? `: ${r.detail}` : ''}`);
  log('');
  log(`${gates.length - failed.length} of ${gates.length} gate checks passed in ${Math.round((now() - started) / 1000)} s (${rows.length} gate turns); ${failed.length ? 'HARNESS FAILED' : 'HARNESS OK'}`);
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ ok: failed.length === 0, results, groups: summary.groups, fork: summary.fork, forkLog: summary.forkLog, phases, pids }, (k, v) => (typeof v === 'bigint' ? String(v) : v), 2));
  return failed.length === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    log(`harness failed: ${e?.stack ?? e}`);
    process.exit(3);
  },
);
