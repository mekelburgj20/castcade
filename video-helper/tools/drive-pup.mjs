#!/usr/bin/env node
// drive-pup.mjs — the proof of the extra tracks (I11.5.2 backglass, I11.5.2.5 DMD; docs/design/pup-video.md §5 point 1
// and §7), drive-pair.mjs's sibling: two castcade-video.exe on this PC, their `signal` events relayed to each other as
// the match channel would, each sending a bench main picture and two test windows (`castcade-video.exe --test-window`):
// the backglass, titled PUPSCREEN2 (magenta with a moving white bar, 640x360, bottom right), and the DMD, titled
// formDMD (cyan, 512x128, bottom left); each receiving into a `recv` ring (main), a `pup` ring and a `dmd` ring,
// read by `castcade-video.exe --ring-watch`. Passes when each side's pup ring got only magenta frames, its dmd ring only
// cyan frames, each at its window's size or below, and its recv ring only main frames (neither colour).
//
//   node video-helper/tools/drive-pup.mjs [--exe <new.exe>] [--seconds 15] [--fps 30]
//        [--old <0.2.1.exe> --old-role initiator|answerer]   one side is an older helper: main video both ways, no extras
//        [--by-class]   the titles are ["NoSuchWindow-castcade", <the test window's class>]: the class-name match
//        [--window]     B's backglass and DMD sinks are windows over its own test windows (their pupsink events are
//                       checked, not rings)
//        [--noise]      the backglass test window is 1280x720 with a drifting colour field and a noise block (the VP8
//                       encoder's cost: `enc_us` in the summary); its colour checks are skipped, its size check is 1280x720
//        [--no-pup]     `pupsource none` for both tracks on both sides (a control run for the CPU cost: the extra checks
//                       then fail)
//
// The test windows' titles are names from the design's lists (§1 and §7: TRACKS[].list). Every helper runs with CASTCADE_VIDEO_LOOPBACK_ONLY=1 (loopback candidates only:
// a helper in a fresh build folder never binds an address the Windows Firewall would ask about); an older helper must
// carry the same switch (the compat run patches it into a 0.2.1 build). Exits 1 on a failed check.
import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const flag = (k) => args.includes(`--${k}`);
const exe = resolve(opt('exe', resolve(here, '..', 'build', 'Release', 'castcade-video.exe')));
const oldExe = opt('old', null) ? resolve(opt('old')) : null;
const oldRole = opt('old-role', 'answerer');
const seconds = Number(opt('seconds', 15));
const fps = Number(opt('fps', 30));
const byClass = flag('by-class');
const windowSink = flag('window');
const noise = flag('noise');
for (const e of [exe, oldExe]) if (e && !existsSync(e)) { console.error(`missing ${e}`); process.exit(2); }

const t0 = Date.now();
const log = (who, text) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(5)} ${who} ${text}`);
const env = { ...process.env, CASTCADE_VIDEO_LOOPBACK_ONLY: '1' };
const tok = Date.now().toString(36);

// The two extra tracks: their test window, the design's list of names, the ring role, the stats key and the colour.
const TRACKS = [
  { track: 'backglass', key: 'pup', colour: 'magenta', title: 'PUPSCREEN2', cls: 'CastcadeTestPupWindow',
    list: ['PUPSCREEN2', 'Form1', 'B2S Backglass Server', 'B2S Background', 'B2S DMD'],
    width: noise ? 1280 : 640, height: noise ? 720 : 360, fps: 24,
    winArgs: ['--color', '255,0,255', ...(noise ? ['--noise'] : [])] },
  { track: 'dmd', key: 'dmd', colour: 'cyan', title: 'formDMD', cls: 'CastcadeTestDmdWindow',
    list: ['Virtual DMD', 'pygame', 'PUPSCREEN1', 'formDMD', 'PUPSCREEN5'],
    width: 512, height: 128, fps: 30, winArgs: ['--color', '0,255,255', '--left'] },
];
// One name of each list, not the whole list: the first name found wins and the largest window of a name wins, so a
// real window of the rig (a test VPX's two `Virtual DMD` windows were open during this work) would take the place of
// the test window. Hence `formDMD` (FlexDMD's) for the DMD, which a dmddevice or PuP DMD never uses.
const titlesOf = (x) => (byClass ? ['NoSuchWindow-castcade', x.cls] : [x.title]);
const ringTok = (who, x) => `${x.key[0]}${who}${tok}`;
const recvTok = (who) => `r${who}${tok}`;

// The test windows first: the sources look for them once a second.
const wins = TRACKS.map((x) => {
  const w = spawn(exe, ['--test-window', x.title, '--class', x.cls, '--width', String(x.width), '--height', String(x.height),
    '--seconds', String(seconds + 15), ...x.winArgs], { stdio: ['ignore', 'pipe', 'inherit'] });
  createInterface({ input: w.stdout }).on('line', (l) => log('W', l));
  return w;
});

function helper(name, path) {
  const p = spawn(path, [], { stdio: ['pipe', 'pipe', 'pipe'], env });
  const h = { name, p, old: path === oldExe, version: '?', events: [], last: {}, send: (o) => p.stdin.write(JSON.stringify(o) + '\n'), on: () => {} };
  createInterface({ input: p.stdout }).on('line', (line) => {
    let ev; try { ev = JSON.parse(line); } catch { log(name, `junk ${line}`); return; }
    h.events.push(ev);
    h.on(ev);
  });
  createInterface({ input: p.stderr }).on('line', (line) => {
    if (/error|warn|pup|dmd|PuP|DMD|ring|m-line|adapters|negotiat/i.test(line)) log(name, `stderr ${line}`);
  });
  p.on('exit', (code) => log(name, `exit ${code}`));
  return h;
}

// A always initiates (the host's role). --old-role says which of the two runs the older helper.
const A = helper('A', oldExe && oldRole === 'initiator' ? oldExe : exe);
const B = helper('B', oldExe && oldRole === 'answerer' ? oldExe : exe);
const other = { A: B, B: A };
const ready = { A: false, B: false };
const extraText = (o, key) => (o ? ` · ${key} ${o.dir} ${o.width}x${o.height} ${o.fps} fps ${o.kbps} kbps ${o.codec}${o.enc_us != null ? ` enc ${o.enc_us}us` : ''}${o.dec_us != null ? ` dec ${o.dec_us}us` : ''}` : '');

for (const h of [A, B]) {
  h.on = (ev) => {
    switch (ev.event) {
      case 'ready': ready[h.name] = true; h.version = ev.version; log(h.name, `ready ${ev.version} enc=${ev.encoder} dec=${ev.decoder}`); if (ready.A && ready.B) start(); break;
      case 'signal':
        if (ev.kind !== 'ice') log(h.name, `${ev.kind}: ${(ev.sdp.match(/^m=video.*$/gm) || []).join(' | ')}`);
        other[h.name].send({ cmd: 'signal', id: h.name, kind: ev.kind, sdp: ev.sdp, candidate: ev.candidate });
        break;
      case 'peer': log(h.name, `peer ${ev.id} ice=${ev.ice}${ev.pair ? ` pair=${ev.pair.local?.type}<->${ev.pair.remote?.type}` : ''}`); break;
      case 'stats': log(h.name, `stats ${ev.dir} ${ev.width}x${ev.height} ${ev.fps} fps ${ev.kbps} kbps${extraText(ev.pup, 'pup')}${extraText(ev.dmd, 'dmd')}`); break;
      case 'source': break;
      case 'pupsource': {
        const k = ev.track ?? '?';
        if (ev.state !== h.last[k]) { h.last[k] = ev.state; log(h.name, `pupsource ${k} ${ev.kind} ${ev.state} ${ev.window ?? ''} ${ev.width ?? ''}x${ev.height ?? ''}`); }
        break;
      }
      case 'pupsink': log(h.name, `pupsink ${ev.track ?? '?'} ${ev.kind} ${ev.state}${ev.width ? ` ${ev.x},${ev.y} ${ev.width}x${ev.height}` : ''}`); break;
      case 'error': log(h.name, `ERROR ${ev.code} ${ev.text ?? ''}`); break;
      case 'rung': break;
      default: log(h.name, `event ${JSON.stringify(ev)}`);
    }
  };
}

let watchOut = [];
function start() {
  for (const h of [A, B]) {
    h.send({ cmd: 'ice', servers: [] });
    h.send({ cmd: 'source', kind: 'bench', width: 1354, height: 1440, fps });
    h.send({ cmd: 'sink', kind: 'ring', token: recvTok(h.name), width: 2048, height: 2048 });
    h.send({ cmd: 'rungs', max_kbps: 20000 });
    // An older helper answers these with `error bad_command` and carries on (what the companion relies on).
    for (const x of TRACKS) {
      h.send(flag('no-pup') ? { cmd: 'pupsource', track: x.track, kind: 'none' }
        : { cmd: 'pupsource', track: x.track, kind: 'wgc', titles: titlesOf(x), width: 1280, height: 720, fps: x.fps });
      if (windowSink && h === B) h.send({ cmd: 'pupsink', track: x.track, kind: 'window', over: titlesOf(x) });
      else h.send({ cmd: 'pupsink', track: x.track, kind: 'ring', token: ringTok(h.name, x) });
    }
  }
  B.send({ cmd: 'peer', id: 'A', initiator: false });
  A.send({ cmd: 'peer', id: 'B', initiator: true });
  for (const h of [A, B]) h.send({ cmd: 'send', on: true });
  const rings = [];
  for (const who of ['A', 'B']) {
    rings.push(`recv:${recvTok(who)}`);
    if (!(windowSink && who === 'B')) for (const x of TRACKS) rings.push(`${x.key}:${ringTok(who, x)}`);
  }
  const watch = spawn(exe, ['--ring-watch', rings.join(','), '--seconds', String(seconds + 1)], { stdio: ['ignore', 'pipe', 'inherit'] });
  createInterface({ input: watch.stdout }).on('line', (l) => { try { watchOut.push(JSON.parse(l)); } catch { log('R', l); } });
  watch.on('exit', finish);
  setTimeout(() => { for (const h of [A, B]) h.send({ cmd: 'send', on: false }); }, seconds * 1000);
}

function finish() {
  // A window sink hides 2 s after the last picture: give it 3 s before quitting.
  setTimeout(() => {
    for (const h of [A, B]) h.send({ cmd: 'quit' });
    setTimeout(() => { evaluate(); }, 2000);
  }, windowSink ? 3000 : 500);
}

function evaluate() {
  const ring = (k) => watchOut.find((r) => r.ring === k) ?? { frames: 0, magenta: 0, cyan: 0, other: 0, sizes: [] };
  const fails = [];
  const check = (ok, text) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${text}`); if (!ok) fails.push(text); };
  const extraStats = (h, dir, key) => h.events.filter((e) => e.event === 'stats' && e.dir === dir && e[key]);
  const errors = (h) => h.events.filter((e) => e.event === 'error' && e.code !== 'bad_command');
  const within = (s, w, hh) => { const [x, y] = s.split('x').map(Number); return x <= w && y <= hh; };
  for (const h of [A, B]) {
    const o = other[h.name];
    const r = ring(`recv:${recvTok(h.name)}`);
    console.log(`${h.name} (${h.version}) recv ring: ${JSON.stringify(r)}`);
    check(r.frames > 0 && r.magenta === 0 && r.cyan === 0, `${h.name}: main ring got ${r.frames} frames from ${o.name}, ${r.magenta} backglass- and ${r.cyan} DMD-coloured`);
    check(errors(h).length === 0, `${h.name}: no error events other than bad_command (${errors(h).map((e) => e.code).join(', ') || 'none'})`);
    if (h.old) continue;
    for (const x of TRACKS) {
      const sends = extraStats(h, 'send', x.key), recvs = extraStats(h, 'recv', x.key);
      const avg = (a, k) => (a.length ? (a.reduce((s, e) => s + (e[x.key][k] ?? 0), 0) / a.length).toFixed(1) : '-');
      console.log(`${h.name} ${x.key} send: ${sends.length} s, ${avg(sends, 'fps')} fps, ${avg(sends, 'kbps')} kbps, enc ${avg(sends, 'enc_us')} us, ${sends[0]?.[x.key].codec ?? '-'} · recv: ${recvs.length} s, ${avg(recvs, 'fps')} fps, ${avg(recvs, 'kbps')} kbps, dec ${avg(recvs, 'dec_us')} us`);
      const matched = h.events.find((e) => e.event === 'pupsource' && e.track === x.track && e.state === 'ok');
      check(!!matched && matched.window === titlesOf(x)[byClass ? 1 : 0], `${h.name}: ${x.track} source found its test window (${matched?.window ?? 'none'})`);
      if (o.old) {
        check(sends.length === 0 && recvs.length === 0, `${h.name}: no ${x.track} sent to or received from the older helper`);
        if (!(windowSink && h === B)) {
          const p = ring(`${x.key}:${ringTok(h.name, x)}`);
          check(p.frames === 0, `${h.name}: ${x.key} ring empty with an older helper (${p.frames} frames)`);
        }
        continue;
      }
      check(sends.length > 0 && sends.every((s) => s[x.key].codec === 'VP8'), `${h.name}: ${x.track} sent (VP8) for ${sends.length} s`);
      check(recvs.length > 0, `${h.name}: ${x.track} received for ${recvs.length} s`);
      if (windowSink && h === B) {
        const ev = h.events.filter((e) => e.event === 'pupsink' && e.track === x.track);
        const shown = ev.find((e) => e.state === 'open'), hidden = ev.filter((e) => e.state === 'hidden');
        check(!!shown, `${h.name}: ${x.track} window shown at the first picture${shown ? ` (${shown.x},${shown.y} ${shown.width}x${shown.height})` : ''}`);
        check(!!shown && shown.width === x.width && shown.height === x.height, `${h.name}: ${x.track} window the size of the window it sits over (${x.width}x${x.height})`);
        check(hidden.length >= 2, `${h.name}: ${x.track} window hidden at creation and again after the pictures stopped (${hidden.length} hidden events)`);
        continue;
      }
      const p = ring(`${x.key}:${ringTok(h.name, x)}`);
      console.log(`${h.name} ${x.key} ring: ${JSON.stringify(p)}`);
      if (noise && x.key === 'pup') {
        check(p.frames > 0 && p.cyan === 0, `${h.name}: pup ring got ${p.frames} frames from ${o.name}, ${p.cyan} DMD-coloured`);
        check(p.sizes.length > 0 && p.sizes.every((s) => within(s, 1280, 720)), `${h.name}: pup frames within 1280x720 (${p.sizes.join(', ')})`);
        continue;
      }
      const own = p[x.colour], rest = p.frames - own;
      check(p.frames > 0 && rest === 0, `${h.name}: ${x.key} ring got ${p.frames} frames from ${o.name}, all ${x.colour} (${rest} not)`);
      check(p.sizes.length > 0 && p.sizes.every((s) => within(s, x.width, x.height)), `${h.name}: ${x.key} frames at the window's size or below (${p.sizes.join(', ')})`);
    }
  }
  console.log(fails.length ? `FAILED: ${fails.length} check(s)` : 'ALL PASSED');
  for (const h of [A, B]) h.p.kill();
  for (const w of wins) w.kill();
  process.exit(fails.length ? 1 : 0);
}
