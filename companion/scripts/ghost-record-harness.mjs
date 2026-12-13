// A19.3 (2026-12-12): the ghost RECORDER, end to end on one PC, against the REAL VPX fork (docs/design/ghost-match.md
// §3.2, §9, §10).
//
// A fork instance P (the player) in role `match`, started the way the app starts a match table (the real
// `createStream3dHost` from `dist/`: its control server, its `launch`), on the Nudge Test table, playing a game of its
// own with keys fired inside VPX. The recorder is the real one (`startGhostRecorder`: its worker thread, a watcher
// connection to the port P's control `hello` names). The harness plays the turn tracker's part: it asks for a turn
// boundary every few seconds, twice 200 ms apart and twice at once. The file is then read back chunk by chunk, replayed
// turn by turn into a second fork instance W by the real replay server (`startGhostReplay`), and listed by the fork's
// own `castcade-replay.ps1`.
//
//   node companion/scripts/ghost-record-harness.mjs --out <dir> --exe <cchand_GL64.exe> [--watch-exe <other build>]
//       --template <ini> --table <vpx> --closer <ghost-replay-harness.ps1>
//       [--only record,bye,kill,baseline,replay,list | features] [--turns 8] [--turn-ms 6000] [--framelog-ms 5]
//
// Run it through `ghost-replay-harness.ps1` (beside this file) with `-Harness ghost-record-harness.mjs -Ports
// 48400-48499 -Root C:\code\repos\castcade-vpx-deps\run\ghost-record`: that script saves and puts back what a VPX start
// changes on this PC (the type-library registration, BAMViewSettings.xml) and closes whatever this harness left
// running. Plain Node: nothing here needs Electron.
//
// Rules this file keeps (those of ghost-replay-harness.mjs, whose ports are 48300-48399, and of
// match-stream-harness.mjs, 48200-48299): every TCP port is in 48400-48499 on 127.0.0.1 (control 48401 and 48402, a
// fork's stream 48410.., the replay servers 48450..); a fork runs from a copy whose name does not start with VPinballX
// (the installed Castcade takes any `VPinballX*.exe` for a game), always with `-Ini` (a generated one: windowed, VR off,
// sound off) and `CASTCADE_TEST_NOPAUSE=1`, and is told `CASTCADE_STREAM_ADDR=listen:127.0.0.1:<port>` as the app tells
// it (a listener on every interface raises a Windows Firewall prompt); no keyboard or mouse input is sent to any
// window (a fork's own game gets its keys inside VPX, `CASTCADE_TEST_INPUT`); a window is closed with WM_CLOSE by PID
// (through the .ps1), and only a process this harness started is ever killed (the `kill` group's own, or as a last
// resort). The player's plain VPX is never started. Nothing is written beside a fork's exe and no table is written to.
//
// Groups (--only):
//   record    P plays; the recorder is attached about where the game starts; N boundaries `--turn-ms` apart, two
//             200 ms apart, two at once; stop. The file is validated offline (one HELLO, a KEYFRAME at every turn's
//             start, frame numbers with no hole across every join, chunk times against the stamps). P runs with the
//             fork's frame probe (`CASTCADE_FRAMELOG`): what a rotation costs its render thread.
//   bye       the table is closed while a recording runs (WM_CLOSE): the recording ends as `bye`.
//   kill      P is killed while a recording runs (the harness's own process): the recording ends as `failed`.
//   baseline  P plays the same game with no recorder at all: its frame times against the recorded run's.
//   replay    the stitched file through the real replay server into W, turn by turn; the last five turns on one open
//             connection (shoot-again), the short ones among them.
//   list      the fork's own `castcade-replay.ps1 -List` on the folder of the stitched file (Windows PowerShell 5.1).
//   features  P's HELLO only: does it promise physics-clock stamps (a short recording, no boundary).
//
// What the real fork showed that the gates are written around (2026-12-12; builds castcade-df9d3bd, 9e78aef and the
// handoff build):
//   - A KEYFRAME and the FRAME after it are made in one tick; that FRAME's stamp is the KEYFRAME's or a microsecond
//     either side of it. Where it is the microsecond before, the recorder writes the FRAME at the KEYFRAME's time and
//     counts it (`timesHeld`); the time gate allows exactly those chunks, and a NOTE names them.
//   - Turns replayed on one open connection (shoot-again) starve the watching table by about two frames at each join
//     (the replay holds a turn 100 ms past its last frame). `starved 0` is therefore gated over the whole hand-overs
//     and reported for the chain.
//   - The Nudge Test table's KEYFRAME is about 1.2 kB: what a rotation costs the render thread of a table with a large
//     state is not measured here.
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { indexCastrec, turnChunks } from '../dist/ghost/castrec.js';
import { startGhostRecorder } from '../dist/ghost/recorder-host.js';
import { startGhostReplay } from '../dist/ghost/replay.js';
import { HELLO_PHYSICS_STAMPS, inflatePayload, MSG_BYE, MSG_FRAME, MSG_HELLO, MSG_KEYFRAME, parseHello, parseMessage, peekStampSeq } from '../dist/ghost/stream-wire.js';
import { forkExeFor } from '../dist/launch/vpx-launch.js';
import { createStream3dHost, listenControl } from '../dist/main/stream3d-host.js';

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(opt('out', 'tmp/ghost-record-harness'));
const EXE = resolve(opt('exe', String.raw`C:\code\repos\castcade-vpx-wt-handoff\build\Release\cchand_GL64.exe`));
const WATCH_EXE = resolve(opt('watch-exe', EXE));
const TEMPLATE = resolve(opt('template', String.raw`C:\code\repos\castcade-vpx-deps\run\smoke.template.ini`));
const TABLE = resolve(opt('table', String.raw`C:\code\repos\castcade-vpx-deps\run\tables\Nudge Test and Calibration.vpx`));
const CLOSER = resolve(opt('closer', join(here, 'ghost-replay-harness.ps1')));
const LISTER = resolve(opt('lister', String.raw`C:\code\repos\castcade-vpx\tools\castcade\launchers\castcade-replay.ps1`));
const TURNS = Number(opt('turns', '8'));
const TURN_MS = Number(opt('turn-ms', '6000'));
const FRAMELOG_MS = Number(opt('framelog-ms', '5'));
const ONLY = opt('only', 'record,bye,kill,baseline,replay,list')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
/** P's game clock (ms since its first frame) at which the recorder is attached: after the start key, before the plunger. */
const RECORD_AT_MS = 10_500;
/** How long W's own game runs between two recorded turns. */
const OWN_MS = 1500;
const COMPANION_BUILD = 'castcade-companion ghost-record-harness';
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
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const stats = (arr, digits = 1) => {
  const s = arr.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (s.length === 0) return null;
  return { n: s.length, min: round(s[0], digits), median: round(pct(s, 0.5), digits), p90: round(pct(s, 0.9), digits), p99: round(pct(s, 0.99), digits), max: round(s[s.length - 1], digits) };
};
const statsWords = (arr, unit = 'ms', digits = 1) => {
  const s = stats(arr, digits);
  return s ? `min ${s.min} / median ${s.median} / p90 ${s.p90} / p99 ${s.p99} / max ${s.max} ${unit} (n ${s.n})` : 'none';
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

// -------------------------------------------------------------------------------------- ports --
// All TCP, all 127.0.0.1, all inside 48400-48499.
const CONTROL_P = 48401;
const CONTROL_W = 48402;
let streamNext = 48410; // one per fork start, up to 48439
let replayNext = 48450; // one per replay server, up to 48489
const nextStreamPort = () => {
  if (streamNext > 48439) throw new Error('out of stream ports (48410-48439)');
  return streamNext++;
};
const nextReplayPort = () => {
  if (replayNext > 48489) throw new Error('out of replay ports (48450-48489)');
  return replayNext++;
};

// --------------------------------------------------------------------------- the fork instances --
const pidsFile = join(out, 'pids.json');
const pids = [];
const KEYS = { StartGameKey: 2, AddCreditKey: 6, PlungerKey: 28, LFlipKey: 42, RFlipKey: 54, ExitGameKey: 16 };

/** The ini of an instance: the template with a desktop window, VR off, sound off (as ghost-replay-harness.mjs writes it). */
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

/** Keys fired inside VPX (CASTCADE_TEST_INPUT): credits, start, the plunger, then the flippers (the schedule of ghost-replay-harness.mjs). */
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
  writeFileSync(dest, ['# ghost-record-harness.mjs: <ms from first rendered frame> <down|up> <key>', ...ev.map((e) => e[2])].join('\r\n'));
}

/** WM_CLOSE to a process's player window, by PID, through the .ps1 (no input is sent, no focus is taken). */
function wmClose(pid) {
  return new Promise((done) => {
    const p = spawn('pwsh', ['-NoProfile', '-File', CLOSER, '-ClosePid', String(pid)], { stdio: 'ignore', windowsHide: true });
    p.on('error', () => done(false));
    p.on('exit', (code) => done(code === 0));
  });
}

/** No other PC is in this lobby, so no data connection is ever made: the tunnel end the host asks for does nothing. */
const noTunnel = () => ({
  setPeers: () => undefined,
  signal: () => undefined,
  setPlayerPort: () => undefined,
  watch: () => Promise.reject(new Error('the harness has no tunnel: every player lives in this process')),
  stopWatching: () => undefined,
  status: () => ({ pageError: null, peers: {}, playerPort: null, stats: { bytesIn: 0, bytesOut: 0 } }),
  setInfo: () => undefined,
  dropPeer: () => undefined,
  close: async () => undefined,
});

const allPcs = [];

/** One "PC": a Stream3dHost with its control port, as the app has one, and (after `startFork`) one fork instance. */
function makePc(name, exe, controlPort, peers = []) {
  const dir = join(out, name);
  mkdirSync(dir, { recursive: true });
  const plainExe = join(dirname(exe), 'VPinballX_GL64.exe'); // what the companion "knows": never started
  const asAppNamesIt = forkExeFor(plainExe);
  const pc = { name, exe, dir, controlPort, rec: [], fork: null, stream: null, hello: null, lastRaw: null, host: null, t0: now(), closed: false };
  const companionLog = join(dir, 'companion.log');
  const controlLog = join(dir, 'control.log');
  const pcLog = (l) => appendFileSync(companionLog, `[${stamp()}] ${l}\n`);
  const note = (d, line) => {
    const e = { t: now(), wall: Date.now(), d, line };
    pc.rec.push(e);
    appendFileSync(controlLog, `${((e.t - pc.t0) / 1000).toFixed(3)} ${d} ${line}\n`);
    return e;
  };
  pc.note = note;
  pc.mark = () => pc.rec.length;
  pc.waitRec = async (from, pred, ms) => {
    let hit = null;
    await until(() => (hit = pc.rec.slice(from).find(pred) ?? null) !== null, ms, 2);
    return hit;
  };
  pc.since = (from) => pc.rec.slice(from).map((e) => `${e.d} ${e.line}`);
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
      controlPort,
    );
    if (l.port !== controlPort) throw new Error(`control port ${controlPort} is not free on 127.0.0.1 (got ${l.port})`);
    return l;
  };
  pc.host = createStream3dHost({
    log: { info: pcLog, warn: (l) => pcLog(`WARN ${l}`) },
    logsDir: dir,
    pageDir: dir,
    vpxExe: () => plainExe,
    // The fork "is beside the VPX exe"; the harness starts it from its test name.
    exists: async (path) => path === asAppNamesIt,
    iceServers: () => [],
    tunnel: noTunnel,
    freePort: async () => nextStreamPort(),
    ports: { read: () => JSON.stringify({ controlPort }), write: () => undefined },
    listen,
  });
  // The lobby as the app opens it: of one person (a recording session), or of one person and a recorded player.
  pc.stream = pc.host.open({ localId: 'me', setting: 'auto', sendSignal: () => undefined });
  pc.stream.setPeers(peers);
  allPcs.push(pc);
  return pc;
}

/** Start a PC's match table as the app does: `Stream3dHost.launch`, then the process with what it returned. */
async function startFork(pc, { seed, frameLog = false, ballLog = false }) {
  const launch = await pc.host.launch('auto');
  if (!launch) throw new Error('launch(auto) returned null: the app would start the plain VPX here');
  const instDir = join(pc.dir, 'vpx');
  mkdirSync(instDir, { recursive: true });
  const ini = join(instDir, 'vpx.ini');
  writeIni(ini);
  const input = join(instDir, 'input.txt');
  writeInput(input, seed);
  const streamLog = launch.options.env.CASTCADE_STREAM_LOG;
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CASTCADE_|ELECTRON_)/i.test(k)) env[k] = v;
  Object.assign(env, launch.options.env, { CASTCADE_TEST_NOPAUSE: '1', CASTCADE_TEST_INPUT: input });
  const framesLog = frameLog ? join(pc.dir, 'frames.log') : null;
  if (framesLog) Object.assign(env, { CASTCADE_FRAMELOG: framesLog, CASTCADE_FRAMELOG_MS: String(FRAMELOG_MS) });
  // The fork's own note of where its balls are, twice a second: whether the recorded frames carry a game in motion.
  if (ballLog) env.CASTCADE_TEST_BALLLOG = '500';
  if (!/^listen:127\.0\.0\.1:\d+$/.test(env.CASTCADE_STREAM_ADDR ?? '')) throw new Error(`the fork would not be told to listen on loopback only (${env.CASTCADE_STREAM_ADDR})`);
  const mark = pc.mark();
  const child = spawn(pc.exe, ['-Ini', ini, '/ExtMinimized', '-Play', TABLE], { cwd: instDir, env, stdio: 'ignore', windowsHide: false });
  const f = { child, pid: child.pid ?? null, exited: false, code: null, streamLog, framesLog, startedAt: now(), killedByHarness: false, readyMs: null, helloWall: null };
  child.on('error', (e) => log(`${pc.name}: the fork did not start: ${e.message}`));
  child.on('exit', (code) => {
    f.exited = true;
    f.code = code;
    launch.options.onExit?.(code);
    log(`${pc.name}: fork PID ${f.pid} exited, code ${code}${f.killedByHarness ? ' (killed by the harness: its own process)' : ''}`);
  });
  pc.fork = f;
  if (f.pid) {
    pids.push({ name: pc.name, pid: f.pid, exe: pc.exe, startedAt: Date.now() });
    writeFileSync(pidsFile, JSON.stringify(pids, null, 2));
    launch.spawned?.(f.pid);
  }
  log(`${pc.name}: fork PID ${f.pid} started as the app would (${launch.options.exe} is run from ${pc.exe}); ${env.CASTCADE_STREAM_ADDR}, control ${env.CASTCADE_STREAM_CONTROL}, watch delay ${env.CASTCADE_STREAM_DELAY_MS} ms${framesLog ? `, frame probe at ${FRAMELOG_MS} ms` : ''}`);
  const ready = await until(() => f.exited || pc.rec.slice(mark).some((e) => e.d === '<' && e.line === 'state playing'), 150_000, 20);
  f.readyMs = ready && !f.exited ? now() - f.startedAt : null;
  f.helloWall = pc.rec.slice(mark).find((e) => e.d === '<' && e.line.startsWith('hello '))?.wall ?? null;
  return f;
}

/** The fork said hello and state playing: what its hello carried. */
function checkHello(G, pc) {
  const f = pc.fork;
  const hm = /^hello 1 (\S+) (\d+) ([0-9a-f]{16}) (\d+)$/.exec(pc.hello ?? '');
  const facts = pc.host.forkFacts();
  check(G, `${pc.name}: the fork says hello and state playing on the control connection (role match)`, f.readyMs !== null && !!hm && !!facts, `"${pc.hello}" after ${round(f.readyMs)} ms; build ${facts?.build}, ${facts?.partCount} parts, hash ${facts?.hash}, stream port ${facts?.streamPort}; exe ${pc.exe}`);
  if (f.readyMs === null || !facts) throw new Error(`${pc.name}: the fork did not come up`);
  return facts;
}

async function closePc(pc, G) {
  if (pc.closed) return;
  pc.closed = true;
  const f = pc.fork;
  let clean = true;
  if (f && !f.exited) {
    pc.stream?.setTarget(null);
    await sleep(300);
    await wmClose(f.pid);
    if (!(await until(() => f.exited, 25_000, 50))) {
      clean = false;
      log(`${pc.name}: fork PID ${f.pid} did not close on WM_CLOSE; last resort: killing the harness's own process`);
      f.killedByHarness = true;
      f.child.kill();
      await until(() => f.exited, 10_000, 50);
    }
  }
  await pc.stream?.close().catch(() => undefined);
  await pc.host.stop().catch(() => undefined);
  if (f && G) check(G, `${pc.name}: the fork closed on WM_CLOSE and exited with code 0`, clean && f.code === 0, `exit ${f.code}${f.killedByHarness ? ' (killed)' : ''}`);
}

// ------------------------------------------------------------------------------- the recorder --
/** The real recorder on a PC's fork, as the app would start it: everything from the control `hello`. */
function startRecorder(pc, file, extra = {}) {
  const facts = pc.host.forkFacts();
  const R = { pc, file, facts, problems: [], boundaries: [], ended: null, started: null, startedWall: null, askedWall: Date.now(), askedT: now(), lastStats: null, recorder: null };
  R.recorder = startGhostRecorder({ port: facts.streamPort, partCount: facts.partCount, hash: facts.hash, tableFile: basename(TABLE), companionBuild: COMPANION_BUILD, file, ...extra });
  R.recorder.onProblem((text) => {
    R.problems.push({ wall: Date.now(), text });
    log(`${pc.name}: the recorder says: ${text}`);
  });
  R.recorder.onStats((s) => (R.lastStats = s));
  R.recorder.onEnded((r) => {
    R.ended = { result: r, wall: Date.now(), t: now() };
    log(`${pc.name}: the recording ended: ${r.how}${r.reason ? ` (${r.reason})` : ''}; ${r.chunks} chunks, ${r.frames} frames, ${r.bytes} bytes, ${round(r.durationUs / 1e6, 2)} s, ${r.turns.length} turns`);
  });
  return R;
}

async function waitStarted(R, ms = 20_000) {
  let err = null;
  const s = await Promise.race([R.recorder.started.catch((e) => ((err = e), null)), sleep(ms).then(() => null)]);
  if (s) {
    R.started = s;
    R.startedWall = Date.now();
    R.startedMs = now() - R.askedT;
  } else R.startError = err ? err.message : `not started within ${ms} ms`;
  return s;
}

/** One turn boundary: when it was asked for (the rotation), how long its KEYFRAME took, where the turn starts. */
function boundary(R, label) {
  const b = { label, askedWall: Date.now(), askedT: now(), ms: null, startUs: null, error: null, cancelled: null };
  R.boundaries.push(b);
  b.done = R.recorder.turnBoundary().then(
    ({ startUs }) => {
      b.startUs = startUs;
      b.ms = now() - b.askedT;
    },
    (e) => {
      b.error = e?.message ?? String(e);
      b.cancelled = e?.cancelled ?? null;
      b.ms = now() - b.askedT;
    },
  );
  return b;
}

// --------------------------------------------------------------------- the file, read offline --
/**
 * A recording read back chunk by chunk: what the stitch promised, counted. `turnsUs`: each turn's start as the recorder
 * reported it. Every FRAME and KEYFRAME is inflated whole.
 */
function validateFile(file, turnsUs, usedArrivalTime) {
  const v = { file, exists: existsSync(file), problems: [] };
  if (!v.exists) return v;
  const bytes = readFileSync(file);
  v.fileBytes = bytes.length;
  let index;
  try {
    index = indexCastrec(bytes);
  } catch (e) {
    v.indexError = e?.message ?? String(e);
    return v;
  }
  v.index = index;
  v.problem = index.problem;
  v.closed = index.header.closed;
  v.header = { ...index.header, startFileTime: String(index.header.startFileTime) };
  v.headerAgrees = index.header.closed ? index.header.chunkCount === index.chunks.length && index.header.durationUs === index.durationUs : null;
  v.chunks = index.chunks.length;
  v.durationUs = index.durationUs;
  v.endOffset = index.endOffset;
  v.hellos = index.chunks.filter((c) => c.type === MSG_HELLO).length;
  v.helloFirst = index.chunks[0]?.type === MSG_HELLO;
  v.byes = index.chunks.filter((c) => c.type === MSG_BYE).length;
  const helloMsg = index.chunks[0] ? parseMessage(bytes.subarray(index.chunks[0].offset, index.chunks[0].offset + index.chunks[0].length)) : null;
  const hello = helloMsg ? parseHello(inflatePayload(helloMsg)) : null;
  v.hello = hello ? { version: hello.version, role: hello.role, partCount: hello.partCount, hash: hello.hash, tableFile: hello.tableFile, build: hello.build, features: hello.features } : null;
  v.physicsStamps = hello ? ((hello.features ?? 0) & HELLO_PHYSICS_STAMPS) !== 0 : null;

  let prevFrameSeq = null;
  let prevTime = 0;
  let prevStamp = null;
  let firstKeyStamp = null;
  v.frames = 0;
  v.keyframes = [];
  v.seqBreaks = 0; // a FRAME whose number is not the FRAME before it plus 1
  v.keySeqWrong = 0; // a KEYFRAME whose number is not the FRAME before it
  v.firstAfterKeyWrong = 0; // the FRAME after a KEYFRAME is not its number plus 1
  v.timesBack = 0;
  v.stampsBack = 0;
  v.timeNotStamp = 0; // chunk time differs from stamp − the first KEYFRAME's stamp
  v.timeHeld = 0; // of those: the stamp was before the chunk ahead of it, and the chunk has that chunk's time (the recorder's rule)
  v.maxHeldUs = 0;
  v.peekDiffers = 0; // peekStampSeq against the whole inflated payload
  v.unreadable = 0;
  v.maxGapUs = 0;
  v.frameBytes = [];
  v.frameRawBytes = [];
  v.examples = [];
  const say = (text) => {
    if (v.examples.length < 12) v.examples.push(text);
  };
  let afterKey = null;
  const gapsAtKey = [];
  for (const c of index.chunks) {
    if (c.timeUs < prevTime) {
      v.timesBack++;
      say(`chunk ${c.index}: time ${c.timeUs} before ${prevTime}`);
    }
    if (c.type !== MSG_FRAME && c.type !== MSG_KEYFRAME) {
      prevTime = c.timeUs;
      continue;
    }
    const m = parseMessage(bytes.subarray(c.offset, c.offset + c.length));
    let payload;
    try {
      payload = m ? inflatePayload(m) : null;
    } catch {
      payload = null;
    }
    if (!m || !payload || payload.length < 12) {
      v.unreadable++;
      say(`chunk ${c.index}: its message cannot be read`);
      prevTime = c.timeUs;
      continue;
    }
    const stampBig = payload.readBigUInt64LE(0);
    const stampUs = Number(stampBig);
    const seq = payload.readUInt32LE(8);
    const peek = peekStampSeq(m);
    if (!peek || peek.stamp !== stampUs || peek.seq !== seq) {
      v.peekDiffers++;
      say(`chunk ${c.index}: peekStampSeq says ${JSON.stringify(peek)}, the payload stamp ${stampUs} seq ${seq}`);
    }
    if (v.frames + v.keyframes.length > 0) v.maxGapUs = Math.max(v.maxGapUs, c.timeUs - prevTime);
    if (prevStamp !== null && stampUs < prevStamp) {
      v.stampsBack++;
      say(`chunk ${c.index} (${c.type === MSG_KEYFRAME ? 'KEYFRAME' : 'FRAME'} ${seq}): stamp ${stampUs} is ${prevStamp - stampUs} us before the chunk ahead of it`);
    }
    if (c.type === MSG_KEYFRAME) {
      if (firstKeyStamp === null) firstKeyStamp = stampUs;
      if (prevFrameSeq !== null && seq !== prevFrameSeq) {
        v.keySeqWrong++;
        say(`chunk ${c.index}: KEYFRAME ${seq} after FRAME ${prevFrameSeq}`);
      }
      const k = { chunk: c.index, timeUs: c.timeUs, seq, stampUs, framedBytes: c.length, deflated: (c.flags & 1) !== 0, inflatedBytes: payload.length, sincePrevUs: prevStamp === null ? null : stampUs - prevStamp, toNextUs: null };
      v.keyframes.push(k);
      afterKey = k;
      if (prevFrameSeq === null) prevFrameSeq = seq; // the first KEYFRAME: the FRAME after it is its number plus 1
    } else {
      v.frames++;
      v.frameBytes.push(c.length);
      v.frameRawBytes.push(payload.length);
      if (prevFrameSeq !== null && seq !== prevFrameSeq + 1) {
        if (afterKey) v.firstAfterKeyWrong++;
        v.seqBreaks++;
        say(`chunk ${c.index}: FRAME ${seq} after ${afterKey ? 'KEYFRAME' : 'FRAME'} ${prevFrameSeq}`);
      }
      prevFrameSeq = seq;
      if (afterKey) {
        afterKey.toNextUs = stampUs - afterKey.stampUs;
        gapsAtKey.push(afterKey);
        afterKey = null;
      }
    }
    if (!usedArrivalTime && firstKeyStamp !== null && c.timeUs !== stampUs - firstKeyStamp) {
      v.timeNotStamp++;
      if (stampUs - firstKeyStamp < prevTime && c.timeUs === prevTime) {
        v.timeHeld++;
        v.maxHeldUs = Math.max(v.maxHeldUs, prevTime - (stampUs - firstKeyStamp));
      }
      say(`chunk ${c.index}: time ${c.timeUs}, stamp − first KEYFRAME stamp ${stampUs - firstKeyStamp}`);
    }
    prevStamp = stampUs;
    prevTime = c.timeUs;
  }
  // The turns: a KEYFRAME at every reported start, and `turnChunks` for each.
  v.turns = [];
  v.turnsMissingKey = 0;
  v.turnChunksFailed = 0;
  let inTurns = 0;
  for (let i = 0; i < turnsUs.length; i++) {
    const startUs = turnsUs[i];
    const endUs = turnsUs[i + 1] ?? index.durationUs;
    const hasKey = index.chunks.some((c) => c.type === MSG_KEYFRAME && c.timeUs === startUs);
    if (!hasKey) v.turnsMissingKey++;
    const t = { index: i, startUs, endUs, lengthMs: round((endUs - startUs) / 1000, 1), keyframe: hasKey, chunks: null, error: null };
    try {
      const tc = turnChunks(index, { startUs, endUs });
      t.chunks = tc.chunks.length;
      t.firstIsKey = tc.chunks[0]?.type === MSG_KEYFRAME;
      t.keysInside = tc.chunks.filter((c) => c.type === MSG_KEYFRAME).length;
      inTurns += tc.chunks.length;
    } catch (e) {
      v.turnChunksFailed++;
      t.error = e?.message ?? String(e);
    }
    v.turns.push(t);
  }
  v.chunksInTurns = inTurns;
  v.bytesPerMinute = index.durationUs > 0 ? Math.round(bytes.length / (index.durationUs / 60e6)) : null;
  v.framesPerSecond = index.durationUs > 0 ? round(v.frames / (index.durationUs / 1e6), 1) : null;
  delete v.index;
  v.indexObj = index;
  return v;
}

const keyWords = (k) => `${k.framedBytes} B framed${k.deflated ? ' (deflated)' : ''} / ${k.inflatedBytes} B inflated`;

// ------------------------------------------------------------------------ what the fork logged --
const lineTime = (line) => {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3}) /.exec(line);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])).getTime() : null;
};
function readForkLog(file) {
  if (!file || !existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/\] balls t=/.test(line)) continue;
    const t = lineTime(line);
    if (t !== null) rows.push({ t, line });
  }
  return rows;
}

/** CASTCADE_TEST_BALLLOG between two wall-clock times: how far each ball of the table travelled (VP units, along the table). */
function ballTravel(file, from, to) {
  const balls = new Map();
  let lines = 0;
  if (!file || !existsSync(file)) return null;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /\] balls t=(\d+) n=(\d+)(.*)$/.exec(line);
    if (!m) continue;
    const t = lineTime(line);
    if (t === null || t < from || t > to) continue;
    lines++;
    for (const b of m[3].matchAll(/#(\d+) (-?[\d.]+) (-?[\d.]+)/g)) {
      const y = Number(b[3]);
      const e = balls.get(b[1]) ?? { min: y, max: y, path: 0, last: y };
      e.min = Math.min(e.min, y);
      e.max = Math.max(e.max, y);
      e.path += Math.abs(y - e.last);
      e.last = y;
      balls.set(b[1], e);
    }
  }
  const ranges = [...balls.values()].map((e) => e.max - e.min);
  return { lines, balls: balls.size, moved: ranges.filter((r) => r > 100).length, widest: ranges.length ? round(Math.max(...ranges)) : 0, path: round([...balls.values()].reduce((s, e) => s + e.path, 0)) };
}

/** The player side of a fork's log: every watcher it accepted (a recorder connection), its KEYFRAME, and the game clock. */
function playerAccount(rows) {
  const a = { watchers: [], t0Wall: null, statLines: [], warnings: [], errors: [], dropped: 0, refused: 0 };
  const t0s = [];
  let open = null;
  for (const { t, line } of rows) {
    let m;
    if ((m = /\[play pid \d+\] watcher connected \((.*?)\)/.exec(line))) {
      open = { wall: t, addr: m[1], keyWall: null, keyBytes: null, stateBytes: null, calls: null };
      a.watchers.push(open);
    } else if ((m = /\[play pid \d+\] keyframe to (\S+): (\d+) bytes, state (\d+) bytes, (\d+) calls/.exec(line))) {
      const w = [...a.watchers].reverse().find((x) => x.addr === m[1]) ?? open;
      if (w) Object.assign(w, { keyWall: t, keyBytes: Number(m[2]), stateBytes: Number(m[3]), calls: Number(m[4]) });
    } else if ((m = /\[test pid \d+\] test input at (\d+) ms/.exec(line))) t0s.push(t - Number(m[1]));
    else if ((m = /\[play pid \d+\] stats ([\d.]+)s: watchers (\d+), frames (\d+), sent (\d+) .*?out (\d+) B\/s.*?sent calls\/frame avg ([\d.]+).*?OnScriptCall us\/frame avg ([\d.]+) max ([\d.]+)/.exec(line))) {
      a.statLines.push({ wall: t, secs: Number(m[1]), watchers: Number(m[2]), frames: Number(m[3]), sent: Number(m[4]), outBps: Number(m[5]), sentCalls: Number(m[6]), scriptUsAvg: Number(m[7]), scriptUsMax: Number(m[8]) });
    } else if (/watcher \S+ dropped/.test(line)) a.dropped++;
    else if (/\] WARNING refusing /.test(line) || /\] refusing /.test(line)) a.refused++;
    if (/\] WARNING /.test(line) && !/names that do not resolve with GetIDsOfNames|has NO Table1_Paused handler|runs build/.test(line)) a.warnings.push(line.slice(0, 300));
    if (/\] ERROR /.test(line)) a.errors.push(line.slice(0, 300));
  }
  t0s.sort((x, y) => x - y);
  a.t0Wall = t0s.length ? t0s[Math.floor(t0s.length / 2)] : null;
  return a;
}

/** The frame probe's log (CASTCADE_FRAMELOG): every frame of `--framelog-ms` or more, with where VPX's profiler put the time. */
function readFrames(file) {
  const r = { file, frames: [], probeStart: null, lastSummary: null, end: null };
  if (!file || !existsSync(file)) return r;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^(\S+ \S+) frame (\d+): ([\d.]+) ms, at ([\d.]+)-([\d.]+) s; physics clock \+(\d+) ms \((\d+) steps\) \|(.*?) other (-?[\d.]+)/.exec(line);
    if (m) {
      const endWall = lineTime(`${m[1]} `);
      const ms = Number(m[3]);
      const sections = {};
      for (const s of m[8].matchAll(/(\w+) (-?[\d.]+)/g)) sections[s[1]] = Number(s[2]);
      r.frames.push({ n: Number(m[2]), ms, endWall, startWall: endWall - ms, physMs: Number(m[6]), sections, castcade: sections.castcade ?? 0, line: line.slice(24, 400) });
    } else if (/ probe start: /.test(line)) r.probeStart = line.slice(0, 300);
    else if (/ summary: /.test(line)) r.lastSummary = line.slice(24, 300);
    else if (/ probe end: /.test(line)) r.end = line.slice(24, 300);
  }
  return r;
}

const frameStats = (frames) => ({
  n: frames.length,
  ms: stats(frames.map((f) => f.ms), 1),
  castcade: stats(frames.map((f) => f.castcade), 2),
  castcadeShown: frames.filter((f) => f.castcade > 0).length,
  over25: frames.filter((f) => f.ms >= 25).length,
  over50: frames.filter((f) => f.ms >= 50).length,
  over100: frames.filter((f) => f.ms >= 100).length,
});
const frameWords = (s) =>
  s.n === 0
    ? 'no frames'
    : `${s.n} frames: length median ${s.ms.median} / p90 ${s.ms.p90} / p99 ${s.ms.p99} / max ${s.ms.max} ms; 25 ms or more ${s.over25}, 50 ms or more ${s.over50}, 100 ms or more ${s.over100}; the session's own part of a frame ("castcade") median ${s.castcade.median} / p99 ${s.castcade.p99} / max ${s.castcade.max} ms (0.1 ms or more in ${s.castcadeShown})`;

/** The watch side of a fork's log between two wall-clock times (as ghost-replay-harness.mjs reads it). */
function watchAccount(rows, from, to) {
  const a = { keyframes: 0, keyframeFailed: 0, statsLines: 0, received: 0, starved: 0, buffering: 0, jumps: 0, gaps: 0, replayFailed: 0, unresolved: 0, sessions: 0, sessionGaps: 0, gapLines: [], back: {}, physicsDifferent: 0, lost: 0, malformed: 0, warnings: [], errors: [], stampNote: null, offsetsUs: [] };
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
    } else if ((m = /\[watch pid \d+\] whole session: (\d+) gaps/.exec(line))) {
      a.sessions += 1;
      a.sessionGaps += Number(m[1]);
    } else if (/\] stream gap: /.test(line)) a.gapLines.push(line.slice(24, 330));
    else if ((m = /back to playing \((.*?)\) after .*own physics state (identical|DIFFERENT)/.exec(line))) {
      a.back[m[1]] = (a.back[m[1]] ?? 0) + 1;
      if (m[2] === 'DIFFERENT') a.physicsDifferent += 1;
    } else if ((m = /\[watch pid \d+\] watching '.*?' from \S+; (.*)$/.exec(line))) a.stampNote = m[1].slice(0, 160);
    else if (/connection lost/.test(line)) a.lost += 1;
    else if (/malformed|unexpected message type/.test(line)) a.malformed += 1;
    if (/\] WARNING /.test(line) && !/names that do not resolve with GetIDsOfNames|has NO Table1_Paused handler|the player runs build/.test(line)) a.warnings.push(line.slice(0, 300));
    if (/\] ERROR /.test(line)) a.errors.push(line.slice(0, 300));
  }
  return a;
}
const watchWords = (a) =>
  `${a.keyframes} keyframes applied (${a.keyframeFailed} calls failed), ${a.statsLines} stats lines: received ${a.received}, starved ${a.starved}, buffering ${a.buffering}, jumps ${a.jumps}, gaps ${a.gaps}, replayed calls failed ${a.replayFailed}, unresolved ${a.unresolved}${a.offsetsUs.length ? `, clock offset ${Math.min(...a.offsetsUs)}..${Math.max(...a.offsetsUs)} us` : ''}; ${a.sessions} watch sessions ended with ${a.sessionGaps} gaps; back to playing ${JSON.stringify(a.back)}, own physics different ${a.physicsDifferent}; connection lost ${a.lost}, malformed ${a.malformed}, warnings ${a.warnings.length}, errors ${a.errors.length}${a.stampNote ? `; the watcher on the stamps: "${a.stampNote}"` : ''}`;

// ------------------------------------------------------------------------------ group: record --
/** What the recorder's result and the file say, as checks. Returns the validation. */
function checkRecording(G, R, { expectClosed = true, expectHow, turnsWanted = null }) {
  const res = R.ended?.result ?? null;
  const turnsUs = res ? res.turns.map((t) => t.startUs) : [0];
  const v = validateFile(R.file, turnsUs, res?.usedArrivalTime ?? false);
  check(G, `the recording ended as "${expectHow}"`, res?.how === expectHow, res ? `how ${res.how}${res.reason ? `, reason: ${res.reason}` : ''}` : 'the recorder never said it ended');
  if (!v.exists || v.indexError) {
    check(G, 'the file is there and is a recording', false, v.indexError ?? 'no file');
    return v;
  }
  check(G, `the file reads to its end${expectClosed ? ' and its header is closed' : ''}`, v.problem === null && (!expectClosed || (v.closed && v.headerAgrees)), `${v.fileBytes} bytes, ${v.chunks} chunks, ${round(v.durationUs / 1e6, 2)} s; problem: ${v.problem ?? 'none'}; header closed ${v.closed}${v.closed ? `, its chunk count and length ${v.headerAgrees ? 'agree' : 'DO NOT agree'} with the chunks` : ''}; table '${v.header.tableFile}', ${v.header.partCount} parts, hash ${v.header.hash}, build ${v.header.build}`);
  check(G, 'exactly one HELLO, the first chunk; no BYE in the file', v.hellos === 1 && v.helloFirst && v.byes === 0, `${v.hellos} HELLO, ${v.byes} BYE; the HELLO: role ${v.hello?.role}, build "${v.hello?.build}", features ${v.hello?.features}`);
  check(G, 'every message inflates, and peekStampSeq agrees with the whole payload', v.unreadable === 0 && v.peekDiffers === 0, `${v.frames} FRAMEs and ${v.keyframes.length} KEYFRAMEs inflated; unreadable ${v.unreadable}, peek differs ${v.peekDiffers}`);
  check(G, 'frame numbers: every FRAME is the one before plus 1 across the whole file, every KEYFRAME carries the number of the FRAME before it', v.seqBreaks === 0 && v.keySeqWrong === 0, `FRAME breaks ${v.seqBreaks} (of them right after a KEYFRAME: ${v.firstAfterKeyWrong}), KEYFRAMEs with another number than the FRAME before ${v.keySeqWrong}; frames ${v.keyframes[0]?.seq + 1}..${v.keyframes[0]?.seq + v.frames}${v.examples.length ? `; ${v.examples.slice(0, 4).join(' | ')}` : ''}`);
  // The recorder's rule (recorder.ts): a chunk's time is its stamp minus the first KEYFRAME's, and where that would go
  // back it is the time of the chunk before it, counted in `timesHeld`.
  check(G, `chunk times never go back${res?.usedArrivalTime ? '' : ', and each is its stamp minus the first KEYFRAME stamp, or (a stamp that went back) the time before it, as often as the recorder counted'}`, v.timesBack === 0 && (res?.usedArrivalTime || (v.timeNotStamp === v.timeHeld && v.timeHeld === (res?.timesHeld ?? 0))), `times going back ${v.timesBack}; chunks whose time is not stamp − first stamp ${v.timeNotStamp}, of them held at the time before ${v.timeHeld} (by at most ${v.maxHeldUs} us); the recorder's timesHeld ${res?.timesHeld}; stamps going back ${v.stampsBack}; usedArrivalTime ${res?.usedArrivalTime}`);
  if (!res?.usedArrivalTime) check(G, 'every chunk time is exactly its stamp minus the first KEYFRAME stamp (the stamps of this build never go back)', v.timeNotStamp === 0 && v.stampsBack === 0, `${v.timeNotStamp} are not, ${v.stampsBack} stamps go back${v.examples.length ? `: ${v.examples.slice(0, 4).join(' | ')}` : ''}`, false);
  check(G, 'a KEYFRAME at every turn start the recorder reported, and turnChunks works for every turn', v.turnsMissingKey === 0 && v.turnChunksFailed === 0 && v.turns.every((t) => t.firstIsKey) && v.chunksInTurns === v.chunks - 1, `${v.turns.length} turns, ${v.keyframes.length} KEYFRAMEs in the file; turns with no KEYFRAME at their start ${v.turnsMissingKey}, turnChunks failed ${v.turnChunksFailed}; chunks in turns ${v.chunksInTurns} of ${v.chunks - 1}; turn lengths ms ${v.turns.map((t) => t.lengthMs).join(', ')}`);
  if (turnsWanted !== null) check(G, `${turnsWanted} turns: every boundary got its KEYFRAME`, v.turns.length === turnsWanted && R.boundaries.every((b) => b.startUs !== null), `${v.turns.length} turns; boundaries: ${R.boundaries.map((b) => `${b.label} ${b.startUs !== null ? `${round(b.ms, 1)} ms` : `FAILED (${b.error})`}`).join(', ')}`);
  if (res) {
    check(G, 'the recorder counted no lost frame, no frame out of order, no repair, no lost connection, and said no problem', res.lostFrames === 0 && res.seqBreaks === 0 && res.repairs === 0 && res.connectionsLost === 0 && R.problems.length === 0, `lostFrames ${res.lostFrames}, seqBreaks ${res.seqBreaks} (the file: ${v.seqBreaks}), timesHeld ${res.timesHeld}, repairs ${res.repairs}, connectionsLost ${res.connectionsLost}, problems said ${R.problems.length}${R.problems.length ? `: ${R.problems.map((p) => p.text).join(' | ')}` : ''}`, expectHow !== 'failed');
    finding(G, 'the result', `usedArrivalTime ${res.usedArrivalTime}; maxGapUs ${res.maxGapUs} (the file read back: ${v.maxGapUs}); maxArrivalGapMs ${res.maxArrivalGapMs}; ${res.bytes} bytes in ${round(res.durationUs / 1e6, 2)} s = ${v.bytesPerMinute} bytes a minute (${round(v.bytesPerMinute / 1e6, 2)} MB), ${v.framesPerSecond} frames a second; FRAME size ${statsWords(v.frameBytes, 'B framed', 0)}, inflated ${statsWords(v.frameRawBytes, 'B', 0)}`);
  }
  finding(G, 'KEYFRAME sizes', v.keyframes.map((k, i) => `#${i} ${keyWords(k)}`).join('; '));
  finding(G, 'the stamps around each KEYFRAME (from the FRAME before it, to the FRAME after it)', v.keyframes.map((k, i) => `#${i} +${k.sincePrevUs ?? '-'} us / +${k.toNextUs ?? '-'} us`).join('; '));
  return v;
}

async function recordGroup(pc, { boundaries = true } = {}) {
  const G = boundaries ? 'record' : 'features';
  const f = pc.fork;
  // P's game: credit, start, and the plunger at 12.35 s on its clock. The recorder is attached close to the game's start (§3.2).
  const wait = RECORD_AT_MS - (Date.now() - (f.helloWall ?? Date.now()));
  if (wait > 0) await sleep(wait);
  const recDir = join(out, 'rec');
  mkdirSync(recDir, { recursive: true });
  const file = join(recDir, `${G}.castrec`);
  const R = startRecorder(pc, file);
  const started = await waitStarted(R);
  check(G, 'a TypeScript watcher is accepted by the real fork: the first KEYFRAME is in the file', !!started, started ? `started ${round(R.startedMs, 1)} ms after startGhostRecorder; player build "${started.build}", usedArrivalTime ${started.usedArrivalTime}, first chunk at ${new Date(started.firstChunkWallMs).toISOString()}` : `not started: ${R.startError}`);
  if (!started) {
    await R.recorder.stop();
    return { R, v: null };
  }
  finding(G, "the player's HELLO", `build "${started.build}"; physics-clock stamps promised (features bit 0): ${started.usedArrivalTime ? 'NO: chunk times are arrival times' : 'yes'}`);
  if (boundaries) {
    // N boundaries at the pace of a short ball.
    for (let i = 1; i <= TURNS; i++) {
      await sleep(TURN_MS);
      await boundary(R, `b${i}`).done;
    }
    // Two 200 ms apart.
    await sleep(TURN_MS);
    const c1 = boundary(R, 'close-1');
    await sleep(200);
    const c2 = boundary(R, 'close-2 (200 ms after)');
    await Promise.all([c1.done, c2.done]);
    // Two at once: the second is asked for while the first is in the making.
    await sleep(TURN_MS);
    const d1 = boundary(R, 'at-once-1');
    const d2 = boundary(R, 'at-once-2 (same moment)');
    await Promise.all([d1.done, d2.done]);
    finding(G, 'a boundary asked for while another is in the making', `asked ${round(d2.askedT - d1.askedT, 2)} ms apart: the first got its KEYFRAME after ${round(d1.ms, 1)} ms at ${d1.startUs} us, the second after ${round(d2.ms, 1)} ms at ${d2.startUs} us (${d2.startUs !== null && d1.startUs !== null ? `${d2.startUs - d1.startUs} us later` : 'FAILED'}); 200 ms apart: ${c1.startUs} us and ${c2.startUs} us (${c2.startUs !== null && c1.startUs !== null ? `${c2.startUs - c1.startUs} us apart` : 'FAILED'})`);
    await sleep(TURN_MS);
  } else await sleep(3000);
  R.stopAskedWall = Date.now();
  const t = now();
  const res = await R.recorder.stop();
  R.stopMs = now() - t;
  R.stoppedWall = Date.now();
  const v = checkRecording(G, R, { expectHow: 'stopped', turnsWanted: boundaries ? TURNS + 5 : 1 });
  finding(G, 'boundaries', `asked → KEYFRAME in the file: ${statsWords(R.boundaries.map((b) => b.ms))}; stop() took ${round(R.stopMs, 1)} ms`);
  summary.groups[G] = { file, result: res, boundaries: R.boundaries.map((b) => ({ ...b, done: undefined })), problems: R.problems, validation: { ...v, indexObj: undefined, frameBytes: undefined, frameRawBytes: undefined }, startedMs: round(R.startedMs, 1), stopMs: round(R.stopMs, 1) };
  return { R, v };
}

/** The frame probe against the rotations: what P's render thread paid where the recorder opened a connection. */
function rotationCost(G, pc, R) {
  const rows = readForkLog(pc.fork.streamLog);
  const acct = playerAccount(rows);
  const fr = readFrames(pc.fork.framesLog);
  const from = R.askedWall - 200;
  const to = (R.stopAskedWall ?? Date.now()) + 5;
  const conns = acct.watchers.filter((w) => w.wall >= from && w.wall <= to);
  const want = 1 + R.boundaries.length;
  check(G, "the fork's own log: one watcher accepted for the start and one for every boundary, none refused or dropped, no ERROR", conns.length === want && acct.dropped === 0 && acct.refused === 0 && acct.errors.length === 0, `${conns.length} watcher connections in the recording (${want} wanted), dropped ${acct.dropped}, refused ${acct.refused}, errors ${acct.errors.length}, other warnings ${acct.warnings.length}${acct.warnings.length ? `: ${acct.warnings.slice(0, 3).join(' | ')}` : ''}`);
  finding(G, "the fork's own account of each KEYFRAME it built (payload bytes before deflate, state bytes, stored calls)", conns.map((w, i) => `#${i} ${w.keyBytes} B, state ${w.stateBytes} B, ${w.calls} calls${w.keyWall !== null ? `, logged ${w.keyWall - w.wall} ms after the connection` : ''}`).join('; '));
  if (fr.frames.length === 0) {
    finding(G, 'the frame probe', `no frame lines in ${pc.fork.framesLog} (${fr.probeStart ?? 'no probe start line'})`);
    return { acct, fr, conns };
  }
  finding(G, 'the frame probe', `${fr.frames.length} frames of ${FRAMELOG_MS} ms or more logged; ${fr.end ?? fr.lastSummary ?? 'no summary'}`);
  const travel = ballTravel(pc.fork.streamLog, R.startedWall ?? from, to);
  finding(G, 'what the recorded table did (keys fired inside VPX: credit, start, plunger, flippers; no input to any window)', travel && travel.lines > 0 ? `${travel.lines} ball notes in the recording: ${travel.balls} balls on the table, ${travel.moved} of them travelled more than 100 VP units along the table (the widest ${travel.widest}), ${travel.path} VP units in all between notes${travel.moved > 0 ? ': the frames carry balls in motion' : ': NO ball moved, the recording is of an idle table'}` : 'the fork wrote no ball notes (CASTCADE_TEST_BALLLOG): whether a ball moved is not known from its log');
  summary.groups[`${G}-balls`] = travel;
  // The asked time of each rotation (when the harness called turnBoundary) against when the fork took the HELLO.
  const lag = conns.slice(1).map((w, i) => (R.boundaries[i] ? w.wall - R.boundaries[i].askedWall : null));
  const near = (f, t) => f.startWall - 100 <= t && t <= f.endWall + 100;
  const holds = (f, t) => f.startWall - 1 <= t && t <= f.endWall + 1;
  const rot = conns.map((w, i) => {
    const around = fr.frames.filter((f) => near(f, w.wall));
    const at = fr.frames.filter((f) => holds(f, w.wall));
    const worst = around.reduce((a, b) => (a && a.ms >= b.ms ? a : b), null);
    const worstCc = around.reduce((a, b) => (a && a.castcade >= b.castcade ? a : b), null);
    return { i, wall: w.wall, what: i === 0 ? 'the first connection' : (R.boundaries[i - 1]?.label ?? '?'), keyBytes: w.keyBytes, frames: around.length, atMs: at.map((f) => f.ms), atCastcade: at.map((f) => f.castcade), worstMs: worst?.ms ?? null, worstCastcade: worstCc?.castcade ?? null, worstLine: worst?.line ?? null, slow: around.filter((f) => f.ms >= 25).map((f) => f.line) };
  });
  const inRec = fr.frames.filter((f) => f.endWall >= (R.startedWall ?? from) + 300 && f.endWall <= (R.stopAskedWall ?? to));
  const atRot = inRec.filter((f) => conns.some((w) => near(f, w.wall)));
  const elsewhere = inRec.filter((f) => !conns.some((w) => near(f, w.wall)));
  const before = acct.t0Wall !== null ? fr.frames.filter((f) => f.endWall >= acct.t0Wall + 3000 && f.endWall < R.askedWall - 100) : [];
  for (const r of rot) log(`    rotation #${r.i} (${r.what}) at ${new Date(r.wall).toTimeString().slice(0, 8)}.${String(r.wall % 1000).padStart(3, '0')}: the frame that took the HELLO ${r.atMs.join(' / ') || '?'} ms (session part ${r.atCastcade.join(' / ') || '?'} ms); within 100 ms: ${r.frames} frames, longest ${r.worstMs} ms, largest session part ${r.worstCastcade} ms${r.slow.length ? `; 25 ms or more: ${r.slow.join(' || ')}` : ''}`);
  const sRot = frameStats(atRot);
  const sElse = frameStats(elsewhere);
  const sBefore = frameStats(before);
  finding(G, 'frames within 100 ms of a rotation', `${frameWords(sRot)}; per rotation, the frame that took the HELLO: length ${statsWords(rot.slice(1).flatMap((r) => r.atMs))}, session part ${statsWords(rot.slice(1).flatMap((r) => r.atCastcade), 'ms', 2)}; the first connection (no watcher before it): frame ${rot[0]?.atMs.join(' / ')} ms, session part ${rot[0]?.atCastcade.join(' / ')} ms`);
  finding(G, 'frames elsewhere in the recording (a recorder attached, no rotation near)', frameWords(sElse));
  finding(G, 'frames before the recorder was attached (no watcher: no frame is built)', frameWords(sBefore));
  finding(G, 'slow frames (25 ms or more) within 100 ms of a rotation', `${atRot.filter((f) => f.ms >= 25).length} of ${atRot.length}; elsewhere in the recording ${sElse.over25} of ${sElse.n}${atRot.filter((f) => f.ms >= 25).length ? `: ${atRot.filter((f) => f.ms >= 25).map((f) => f.line).slice(0, 6).join(' || ')}` : ''}`);
  finding(G, 'from turnBoundary() to the fork taking the new HELLO', statsWords(lag));
  const script = (w) => acct.statLines.filter((s) => (w === 0 ? s.watchers === 0 : s.watchers > 0) && s.frames > 100);
  finding(G, "the fork's own stats lines (5 s each)", `with no watcher: ${script(0).length} lines, OnScriptCall ${statsWords(script(0).map((s) => s.scriptUsAvg), 'us a frame', 1)}; with the recorder: ${script(1).length} lines, OnScriptCall ${statsWords(script(1).map((s) => s.scriptUsAvg), 'us a frame', 1)}, out ${statsWords(script(1).map((s) => s.outBps), 'B/s', 0)}, sent calls a frame ${statsWords(script(1).map((s) => s.sentCalls), '', 2)}`);
  summary.groups[`${G}-frames`] = { rotations: rot, atRotation: sRot, elsewhere: sElse, before: sBefore, lagMs: stats(lag), statLines: acct.statLines, t0Wall: acct.t0Wall, recFromGameMs: acct.t0Wall !== null ? R.startedWall - acct.t0Wall : null, recToGameMs: acct.t0Wall !== null ? R.stopAskedWall - acct.t0Wall : null };
  return { acct, fr, conns, inRec };
}

// --------------------------------------------------------------------------------- group: bye --
async function byeGroup(pc) {
  const G = 'bye';
  const file = join(out, 'rec-endings', 'bye.castrec');
  const R = startRecorder(pc, file);
  const started = await waitStarted(R);
  if (!check(G, 'the recording started', !!started, started ? `${round(R.startedMs, 1)} ms` : R.startError)) return;
  await sleep(2500);
  await boundary(R, 'b1').done;
  await sleep(2500);
  const t = now();
  const posted = await wmClose(pc.fork.pid);
  const ended = await until(() => R.ended !== null, 15_000, 5);
  const ms = R.ended ? R.ended.t - t : null;
  check(G, 'the table closed while recording (WM_CLOSE): the recorder ends by itself', posted && ended, `WM_CLOSE posted ${posted}; the recorder ended ${ended ? `${round(ms)} ms after it` : 'NOT within 15 s'}`);
  await until(() => pc.fork.exited, 25_000, 50);
  const v = checkRecording(G, R, { expectHow: 'bye', turnsWanted: 2 });
  const again = await R.recorder.stop();
  check(G, 'stop() after the end gives the same result; a boundary asked for now is refused as cancelled', again === R.ended?.result || again?.how === 'bye', `how ${again?.how}`);
  let late = null;
  await R.recorder.turnBoundary().catch((e) => (late = e));
  check(G, 'turnBoundary() after a bye rejects as cancelled (nothing went wrong with the stream)', late?.cancelled === true, `${late?.name}: "${late?.message}", cancelled ${late?.cancelled}`);
  summary.groups[G] = { file, result: R.ended?.result ?? null, endedAfterCloseMs: round(ms), problems: R.problems, validation: v ? { ...v, indexObj: undefined, frameBytes: undefined, frameRawBytes: undefined } : null };
}

// -------------------------------------------------------------------------------- group: kill --
async function killGroup() {
  const G = 'kill';
  const pc = makePc('P-kill', EXE, CONTROL_P);
  try {
    await startFork(pc, { seed: 4711 });
    checkHello(G, pc);
    await sleep(RECORD_AT_MS - 2000);
    const file = join(out, 'rec-endings', 'kill.castrec');
    const R = startRecorder(pc, file);
    const started = await waitStarted(R);
    if (!check(G, 'the recording started', !!started, started ? `${round(R.startedMs, 1)} ms` : R.startError)) return;
    await sleep(2500);
    await boundary(R, 'b1').done;
    await sleep(2500);
    const f = pc.fork;
    f.killedByHarness = true;
    const t = now();
    f.child.kill();
    const ended = await until(() => R.ended !== null, 30_000, 5);
    const ms = R.ended ? R.ended.t - t : null;
    check(G, "P killed while recording (the harness's own process): the recorder ends by itself", ended, ended ? `${round(ms)} ms after the kill` : 'NOT within 30 s');
    const v = checkRecording(G, R, { expectHow: 'failed', turnsWanted: 2 });
    const res = R.ended?.result;
    finding(G, 'what the recorder said', `reason: "${res?.reason}"; connectionsLost ${res?.connectionsLost}, lostFrames ${res?.lostFrames}, repairs ${res?.repairs}; problems: ${R.problems.map((p) => p.text).join(' | ') || 'none'}`);
    let late = null;
    await R.recorder.turnBoundary().catch((e) => (late = e));
    check(G, 'turnBoundary() after a failure rejects, not as cancelled', late?.cancelled === false, `${late?.name}: "${late?.message}", cancelled ${late?.cancelled}`);
    summary.groups[G] = { file, result: res ?? null, endedAfterKillMs: round(ms), problems: R.problems, validation: v ? { ...v, indexObj: undefined, frameBytes: undefined, frameRawBytes: undefined } : null };
  } finally {
    await closePc(pc, null);
  }
}

// ---------------------------------------------------------------------------- group: baseline --
/** The same game with no recorder: the frame times of a table nobody watches, over the same stretch of its game clock. */
async function baselineGroup(recFrames) {
  const G = 'baseline';
  const span = summary.groups['record-frames'];
  const fromGame = span?.recFromGameMs ?? RECORD_AT_MS;
  const toGame = span?.recToGameMs ?? RECORD_AT_MS + (TURNS + 4) * TURN_MS;
  const pc = makePc('P-base', EXE, CONTROL_P);
  try {
    await startFork(pc, { seed: 4711, frameLog: true, ballLog: true });
    checkHello(G, pc);
    await sleep(Math.max(0, toGame + 1500 - (Date.now() - pc.fork.helloWall)));
  } finally {
    await closePc(pc, G);
  }
  const acct = playerAccount(readForkLog(pc.fork.streamLog));
  const fr = readFrames(pc.fork.framesLog);
  check(G, 'no watcher ever connected to the baseline table', acct.watchers.length === 0, `${acct.watchers.length} watcher connections; ${fr.frames.length} frames logged; ${fr.end ?? fr.lastSummary ?? ''}`);
  if (acct.t0Wall === null || fr.frames.length === 0) {
    finding(G, 'frame times', 'the baseline has no game clock or no frames: nothing to compare');
    return;
  }
  const base = fr.frames.filter((f) => f.endWall - acct.t0Wall >= fromGame + 300 && f.endWall - acct.t0Wall <= toGame);
  const sBase = frameStats(base);
  finding(G, `no recorder, game clock ${round(fromGame / 1000, 1)} s to ${round(toGame / 1000, 1)} s`, frameWords(sBase));
  if (recFrames) {
    const sRec = frameStats(recFrames);
    finding(G, 'the recorded run over the same stretch of the game clock (rotations included)', frameWords(sRec));
    finding(G, 'recorder attached against no recorder', `frame length median ${sRec.ms?.median} against ${sBase.ms?.median} ms, p99 ${sRec.ms?.p99} against ${sBase.ms?.p99} ms, max ${sRec.ms?.max} against ${sBase.ms?.max} ms; frames of 25 ms or more ${sRec.over25} of ${sRec.n} against ${sBase.over25} of ${sBase.n}; the session's part of a frame: median ${sRec.castcade?.median} against ${sBase.castcade?.median} ms, p99 ${sRec.castcade?.p99} against ${sBase.castcade?.p99} ms, max ${sRec.castcade?.max} against ${sBase.castcade?.max} ms`);
    summary.groups[G] = { fromGame, toGame, baseline: sBase, recorded: sRec, statLines: acct.statLines };
  } else summary.groups[G] = { fromGame, toGame, baseline: sBase, statLines: acct.statLines };
}

// ------------------------------------------------------------------------------ group: replay --
let turnNo = 0;
const phases = [];
const eventsSince = (r, from, type) => r.events.slice(from).filter((e) => e.type === type);

/**
 * One recorded turn, as a match runs it (ghost-replay-harness.mjs `ghostTurn`). `again`: the fork is still watching (a
 * turn that follows on the open connection): no `watch` is expected. `hold`: 'play' (the grant moves on) or 'stay'.
 */
async function ghostTurn(pc, r, index, o = {}) {
  const { again = false, hold = 'play' } = o;
  turnNo += 1;
  const key = String(turnNo);
  const row = { turn: turnNo, index, again, ok: true, why: [], watchingMs: null, playingMs: null, answer: null, failed: [], stats: null, lengthMs: null, followsOn: null, connections: 0, startToWatchMs: null, how: null };
  const mark = pc.mark();
  const ev0 = r.events.length;
  const ended0 = r.ended.length;
  const p = { t0: Date.now(), t1: null, chain: again || hold === 'stay' };
  phases.push(p);
  const tStart = now();
  const start = await r.replay.begin(index);
  if (!start) {
    row.ok = false;
    row.why.push('the turn did not start on the worker');
  } else {
    row.lengthMs = start.lengthMs;
    row.followsOn = start.followsOn;
  }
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
  const over = await until(() => r.ended.length > ended0, (start?.lengthMs ?? 0) + 5000, 2);
  if (!over) {
    row.ok = false;
    row.why.push('the replay never said the turn ended');
  }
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
  p.t1 = Date.now();
  return row;
}

const rowWords = (r) =>
  `turn ${r.turn} (recorded turn ${r.index}, ${round(r.lengthMs)} ms)${r.again ? ' on the open connection' : ''}: ${r.again ? '' : `state watching after ${round(r.watchingMs) ?? '?'} ms, `}${r.stats ? `${r.stats.chunks} chunks sent (${r.stats.catchUpChunks} to catch up), worst ${round(r.stats.worstLateMs, 1)} ms late, mean ${round(r.stats.meanLateMs, 1)} ms, ${r.stats.lateSends} sent 20 ms late or more` : 'no stats'}${r.followsOn ? ', its clock following on' : ''}${r.playingMs !== null ? `, state playing after ${round(r.playingMs)} ms` : ''}${r.ok ? '' : `   PROBLEM: ${r.why.join('; ')}`}`;

/** The stitched file through the real replay server into W, turn by turn. */
async function replayGroup(file, v) {
  const G = 'replay';
  const index = v.indexObj;
  const ranges = v.turns.map((t) => ({ startUs: t.startUs, endUs: t.endUs }));
  const pc = makePc('W', WATCH_EXE, CONTROL_W, [{ id: GHOST, name: 'Ghost' }]);
  const rows = [];
  let replay = null;
  try {
    await startFork(pc, { seed: 815 });
    const facts = checkHello(G, pc);
    const same = index.header.partCount === facts.partCount && index.header.hash === facts.hash;
    check(G, 'the recording is of the table W has open (part count and hash of its header against the control hello)', same, `recording ${index.header.partCount} parts, hash ${index.header.hash}; W ${facts.partCount} parts, hash ${facts.hash}`);
    finding(G, 'builds', `the recording was made by build "${index.header.build}", W says "${facts.build}": ${index.header.build === facts.build ? 'equal' : 'NOT equal (the preflight of a ghost match wants them equal; this run says whether these two agree on the state bytes)'}`);
    if (!same) return;
    await sleep(13_000); // W's own game starts (credit, start, plunger) before the first turn
    const events = [];
    const evLog = join(out, 'replay.log');
    replay = startGhostReplay({
      source: { path: file },
      turns: ranges,
      port: nextReplayPort(),
      log: { info: (l) => appendFileSync(evLog, `[${stamp()}] ${l}\n`), warn: (l) => appendFileSync(evLog, `[${stamp()}] WARN ${l}\n`) },
      onEvent: (e) => events.push({ ...e, t: now(), wall: Date.now() }),
    });
    const t = now();
    const ready = await replay.prepare();
    const r = { replay, events, ready, ended: [] };
    replay.onTurnEnded((i) => r.ended.push({ index: i, t: now() }));
    pc.host.setLocalPeer(GHOST, { port: ready.port, caps: { build: ready.info.build, partCount: ready.info.partCount, hash: ready.info.hash }, name: 'Ghost' });
    await until(() => pc.stream.status().players.find((p) => p.id === GHOST)?.mode === '3d', 3000);
    log(`[${G}] replay server on 127.0.0.1:${ready.port}: ${ready.turns.length} turn(s), prepared in ${round(now() - t, 1)} ms${ready.problem ? `; problem: ${ready.problem}` : ''}; W shows the ghost as: ${pc.stream.status().players.find((p) => p.id === GHOST)?.line}`);
    // Every turn but the last five is a whole hand-over (watch … play). The last five run on one open connection, the
    // short ones among them: a turn of a few frames is over before a fork could connect for it.
    const chainFrom = Math.max(0, ranges.length - 5);
    for (let i = 0; i < ranges.length; i++) {
      const inChain = i >= chainFrom && ranges.length > 1;
      const row = await ghostTurn(pc, r, i, { again: inChain && i > chainFrom, hold: inChain && i < ranges.length - 1 ? 'stay' : 'play' });
      const want = v.turns[i].chunks;
      if (row.stats && row.stats.chunks !== want) {
        row.ok = false;
        row.why.push(`${row.stats.chunks} chunks sent, the turn has ${want}`);
      }
      if (row.how !== 'end') {
        row.ok = false;
        row.why.push(`the turn ended by ${row.how}`);
      }
      if (row.again && row.connections !== 0) {
        row.ok = false;
        row.why.push(`${row.connections} new watcher connection(s) in a turn on the open connection`);
      }
      if (!row.again && row.connections !== 1) {
        row.ok = false;
        row.why.push(`${row.connections} watcher connections in the turn, not 1`);
      }
      rows.push(row);
      log(`[${G}] ${rowWords(row)}`);
      if (!inChain || i === ranges.length - 1) await sleep(OWN_MS); // W's own ball
    }
  } finally {
    await replay?.closed().catch(() => undefined);
    await closePc(pc, G);
  }
  if (rows.length === 0) return;
  const clean = rows.filter((x) => x.ok).length;
  const handovers = rows.filter((x) => !x.again);
  const chained = rows.filter((x) => x.again);
  const worst = Math.max(0, ...rows.map((x) => x.stats?.worstLateMs ?? 0));
  const sent = rows.reduce((s, x) => s + (x.stats?.chunks ?? 0), 0);
  check(G, `${rows.length} recorded turns replayed, each clean: every chunk of the turn sent, the turn ended at its length, no state failed`, clean === rows.length, `${clean} of ${rows.length} clean; ${sent} chunks sent of ${v.chunks - 1} in the file${clean === rows.length ? '' : `: ${rows.filter((x) => !x.ok).map(rowWords).join(' | ')}`}`);
  check(G, 'state watching within 4 s of every watch', handovers.every((x) => typeof x.watchingMs === 'number' && x.watchingMs < 4000), `watch -> state watching ${statsWords(handovers.map((x) => x.watchingMs))} over ${handovers.length} hand-overs`);
  check(G, 'state playing after every play, no state failed anywhere', rows.filter((x) => x.playingMs !== null).length === handovers.length && rows.every((x) => x.failed.length === 0), `play -> state playing ${statsWords(rows.map((x) => x.playingMs))}`);
  check(G, `${chained.length} consecutive turns taken on one open connection (a KEYFRAME mid-connection, the clock following on)`, chained.length >= 1 && chained.every((x) => x.ok && x.followsOn === true), `turns ${chained.map((x) => `${x.index} (${round(x.lengthMs)} ms, ${x.stats?.chunks} chunks, ${x.stats?.catchUpChunks} at once)`).join(', ')}`);
  finding(G, 'the worst send against its due time', `${round(worst, 2)} ms over ${sent} chunks; ${rows.reduce((s, x) => s + (x.stats?.lateSends ?? 0), 0)} sent 20 ms late or more; per-turn worst ${statsWords(rows.map((x) => x.stats?.worstLateMs))}`);
  const forkRows = readForkLog(pc.fork.streamLog);
  const spanOf = (ps) => ({ from: Math.min(...ps.map((p) => p.t0)) - 50, to: Math.max(...ps.map((p) => p.t1 ?? Date.now())) + 400 });
  const span = spanOf(phases);
  const a = watchAccount(forkRows, span.from, span.to);
  // The whole hand-overs first, then the turns on one open connection: two stretches of W's log.
  const singles = phases.filter((p) => !p.chain);
  const chain = phases.filter((p) => p.chain);
  const aSingles = singles.length ? watchAccount(forkRows, spanOf(singles).from, spanOf(singles).to) : null;
  const aChain = chain.length ? watchAccount(forkRows, spanOf(chain).from + 100, spanOf(chain).to) : null;
  if (aSingles) check(G, `W's own log over the ${singles.length} whole hand-overs: starved 0, no gap`, aSingles.statsLines > 0 && aSingles.starved === 0 && aSingles.gaps === 0 && aSingles.sessionGaps === 0, aSingles.statsLines > 0 ? watchWords(aSingles) : 'no watch stats line could be read from the log (another format?)');
  if (aChain) finding(G, `W's own log over the ${chain.length} turns on one open connection (${chain.length - 1} joins: the replay holds a turn 100 ms after its last frame, then sends the next turn's first frames at once; ghost-replay-harness measured 2 starved frames at its one join)`, watchWords(aChain));
  check(G, "W's own log: no failed call, the own game identical after every watch, no ERROR, no malformed message", a.replayFailed === 0 && a.unresolved === 0 && a.keyframeFailed === 0 && a.physicsDifferent === 0 && a.malformed === 0 && a.errors.length === 0 && a.keyframes === rows.length, `${a.keyframes} keyframes applied for ${rows.length} turns; gaps ${a.gaps} (sessions ${a.sessionGaps}), buffering ${a.buffering}, jumps ${a.jumps}${a.errors.length ? `; ${a.errors.slice(0, 3).join(' | ')}` : ''}${a.warnings.length ? `; warnings: ${a.warnings.slice(0, 3).join(' | ')}` : ''}`);
  if (a.gapLines.length) finding(G, "stream gaps in W's log (a moment the PLAYER's PC stopped drawing while it was recorded)", a.gapLines.slice(0, 8).join(' || '));
  summary.groups[G] = { rows, account: a, handovers: aSingles, chain: aChain, watchExe: WATCH_EXE };
}

// -------------------------------------------------------------------------------- group: list --
/** The fork's own tool reads our file: `castcade-replay.ps1 -List <folder>` under Windows PowerShell 5.1. */
async function listGroup(folder, file) {
  const G = 'list';
  if (!existsSync(LISTER)) {
    check(G, "the fork's castcade-replay.ps1 is there", false, LISTER);
    return;
  }
  const q = (s) => `'${s.replaceAll("'", "''")}'`;
  const cmd = `& ${q(LISTER)} -List ${q(folder)} | ForEach-Object { [pscustomobject]@{ Name = $_.Name; Table = $_.Table; Start = $_.Start.ToString('o'); Seconds = $_.Seconds; Frames = $_.Frames; Bytes = $_.Bytes; Closed = $_.Closed; Problem = $_.Problem; Playable = $_.Playable } } | ConvertTo-Json -Compress`;
  const res = await new Promise((done) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let o = '';
    let e = '';
    p.stdout.on('data', (d) => (o += d));
    p.stderr.on('data', (d) => (e += d));
    p.on('error', (err) => done({ code: -1, o, e: String(err) }));
    p.on('exit', (code) => done({ code, o, e }));
  });
  let items;
  try {
    const j = JSON.parse(res.o.trim() || '[]');
    items = Array.isArray(j) ? j : [j];
  } catch {
    items = [];
  }
  const mine = items.find((x) => x.Name === basename(file));
  const st = statSync(file);
  log(`[${G}] castcade-replay.ps1 -List ${folder} (exit ${res.code}): ${res.o.trim() || res.e.trim()}`);
  check(G, "the fork's own castcade-replay.ps1 -List reads the stitched file: playable, closed, no problem", !!mine && mine.Playable === true && mine.Closed === true && !mine.Problem && mine.Bytes === st.size, mine ? JSON.stringify(mine) : `not listed; stderr: ${res.e.trim().slice(0, 300)}`);
  summary.groups[G] = { items, exit: res.code };
}

// --------------------------------------------------------------------------------------- main --
async function main() {
  log(`ghost-record-harness: out ${out}; fork ${EXE}${WATCH_EXE !== EXE ? `; W runs ${WATCH_EXE}` : ''}; node ${process.version} (${process.execPath}), no Electron; groups ${ONLY.join(', ')}; ${TURNS} boundaries ${TURN_MS} ms apart, then two 200 ms apart and two at once`);
  for (const f of [EXE, WATCH_EXE, TEMPLATE, TABLE, CLOSER]) if (!existsSync(f)) throw new Error(`missing: ${f}`);
  for (const f of [EXE, WATCH_EXE]) if (/^vpinballx/i.test(basename(f))) throw new Error('a fork must run under a name that does not start with VPinballX (the installed Castcade would take it for a game)');
  const started = now();
  let rec = null;
  try {
    const wantsP = ONLY.some((g) => ['record', 'features', 'bye'].includes(g));
    if (wantsP) {
      const pc = makePc('P', EXE, CONTROL_P);
      const first = ONLY.includes('record') ? 'record' : ONLY.includes('features') ? 'features' : 'bye';
      await startFork(pc, { seed: 4711, frameLog: true, ballLog: true });
      const facts = checkHello(first, pc);
      summary.fork = { exe: EXE, hello: pc.hello, facts, readyMs: round(pc.fork.readyMs) };
      if (ONLY.includes('record')) rec = await recordGroup(pc);
      else if (ONLY.includes('features')) rec = await recordGroup(pc, { boundaries: false });
      else await sleep(RECORD_AT_MS);
      if (ONLY.includes('bye')) await byeGroup(pc);
      await closePc(pc, ONLY.includes('bye') ? null : first);
      if (ONLY.includes('bye')) check('bye', 'P exited with code 0 after the close', pc.fork.code === 0 && !pc.fork.killedByHarness, `exit ${pc.fork.code}`);
      if (rec?.R && rec.v && ONLY.includes('record')) rec.cost = rotationCost('record', pc, rec.R);
    }
    if (ONLY.includes('kill')) await killGroup();
    if (ONLY.includes('baseline')) await baselineGroup(rec?.cost?.inRec ?? null);
    if (ONLY.includes('replay')) {
      if (rec?.v?.indexObj && rec.v.problem === null) await replayGroup(rec.R.file, rec.v);
      else check('replay', 'there is a recording to replay', false, 'the record group did not leave a readable file');
    }
    if (ONLY.includes('list')) {
      if (rec?.R && existsSync(rec.R.file)) await listGroup(dirname(rec.R.file), rec.R.file);
      else check('list', 'there is a recording to list', false, 'the record group did not leave a file');
    }
  } finally {
    for (const pc of allPcs) await closePc(pc, null).catch((e) => log(`closing ${pc.name}: ${e?.message ?? e}`));
  }
  const gates = results.filter((r) => r.gate);
  const failed = gates.filter((r) => !r.ok);
  log('');
  log('================ SUMMARY ================');
  for (const r of results) log(`${r.finding ? 'FOUND' : r.ok ? 'PASS' : r.gate ? 'FAIL' : 'NOTE'} [${r.group}] ${r.name}${r.detail ? `: ${r.detail}` : ''}`);
  log('');
  log(`${gates.length - failed.length} of ${gates.length} gate checks passed in ${Math.round((now() - started) / 1000)} s; ${failed.length ? 'HARNESS FAILED' : 'HARNESS OK'}`);
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ ok: failed.length === 0, results, groups: summary.groups, fork: summary.fork, pids }, (k, v) => (typeof v === 'bigint' ? String(v) : Buffer.isBuffer(v) ? undefined : v), 2));
  return failed.length === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    log(`harness failed: ${e?.stack ?? e}`);
    for (const p of pids) {
      try {
        process.kill(p.pid, 0);
        log(`PID ${p.pid} is still running: the .ps1 closes it`);
      } catch {
        // gone
      }
    }
    process.exit(3);
  },
);
