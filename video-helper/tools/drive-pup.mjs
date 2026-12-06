#!/usr/bin/env node
// drive-pup.mjs — the PuP track's proof (I11.5.2, docs/design/pup-video.md §5 point 1), drive-pair.mjs's sibling: two
// castcade-video.exe on this PC, their `signal` events relayed to each other as the match channel would, each sending a
// bench main picture and, as its PuP source, a test window titled PUPSCREEN2 (magenta with a moving white bar,
// `castcade-video.exe --test-window`); each receiving into a `recv` ring (main) and a `pup` ring, read by
// `castcade-video.exe --ring-watch`. Passes when each side's pup ring got only magenta frames of the window's size and
// its recv ring only main (non-magenta) frames.
//
//   node video-helper/tools/drive-pup.mjs [--exe <new.exe>] [--seconds 15] [--fps 30]
//        [--old <0.2.1.exe> --old-role initiator|answerer]   one side is an older helper: main video both ways, no PuP
//        [--by-class]   the PuP titles are ["NoSuchWindow-castcade", "CastcadeTestPupWindow"]: the class-name match
//        [--window]     B's PuP sink is the window over PUPSCREEN2 (its pupsink events are checked, not a ring)
//        [--noise]      the test window is 1280x720 with a drifting colour field and a noise block (the PuP encoder's
//                       cost: `enc_us` in the summary); the colour checks are skipped, the size check is 1280x720
//        [--no-pup]     `pupsource none` on both sides (a control run for the CPU cost: the PuP checks then fail)
//
// Every helper runs with CASTCADE_VIDEO_LOOPBACK_ONLY=1 (loopback candidates only: a helper in a fresh build folder
// never binds an address the Windows Firewall would ask about); an older helper must carry the same switch (the compat
// run patches it into a 0.2.1 build). Exits 1 on a failed check.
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
const T = { recvA: `rA${tok}`, recvB: `rB${tok}`, pupA: `pA${tok}`, pupB: `pB${tok}` };
const titles = byClass ? ['NoSuchWindow-castcade', 'CastcadeTestPupWindow'] : ['PUPSCREEN2'];

// The test window first: the PuP sources look for it once a second.
const win = spawn(exe, ['--test-window', 'PUPSCREEN2', '--seconds', String(seconds + 15), ...(noise ? ['--noise', '--width', '1280', '--height', '720'] : [])],
  { stdio: ['ignore', 'pipe', 'inherit'] });
createInterface({ input: win.stdout }).on('line', (l) => log('W', l));

function helper(name, path) {
  const p = spawn(path, [], { stdio: ['pipe', 'pipe', 'pipe'], env });
  const h = { name, p, old: path === oldExe, version: '?', events: [], send: (o) => p.stdin.write(JSON.stringify(o) + '\n'), on: () => {} };
  createInterface({ input: p.stdout }).on('line', (line) => {
    let ev; try { ev = JSON.parse(line); } catch { log(name, `junk ${line}`); return; }
    h.events.push(ev);
    h.on(ev);
  });
  createInterface({ input: p.stderr }).on('line', (line) => {
    if (/error|warn|pup|PuP|ring|m-line|adapters|negotiat/i.test(line)) log(name, `stderr ${line}`);
  });
  p.on('exit', (code) => log(name, `exit ${code}`));
  return h;
}

// A always initiates (the host's role). --old-role says which of the two runs the older helper.
const A = helper('A', oldExe && oldRole === 'initiator' ? oldExe : exe);
const B = helper('B', oldExe && oldRole === 'answerer' ? oldExe : exe);
const other = { A: B, B: A };
const ready = { A: false, B: false };

for (const h of [A, B]) {
  h.on = (ev) => {
    switch (ev.event) {
      case 'ready': ready[h.name] = true; h.version = ev.version; log(h.name, `ready ${ev.version} enc=${ev.encoder} dec=${ev.decoder}`); if (ready.A && ready.B) start(); break;
      case 'signal':
        if (ev.kind !== 'ice') log(h.name, `${ev.kind}: ${(ev.sdp.match(/^m=video.*$/gm) || []).join(' | ')}`);
        other[h.name].send({ cmd: 'signal', id: h.name, kind: ev.kind, sdp: ev.sdp, candidate: ev.candidate });
        break;
      case 'peer': log(h.name, `peer ${ev.id} ice=${ev.ice}${ev.pair ? ` pair=${ev.pair.local?.type}<->${ev.pair.remote?.type}` : ''}`); break;
      case 'stats': {
        const pup = ev.pup ? ` · pup ${ev.pup.dir} ${ev.pup.width}x${ev.pup.height} ${ev.pup.fps} fps ${ev.pup.kbps} kbps ${ev.pup.codec}${ev.pup.enc_us != null ? ` enc ${ev.pup.enc_us}us` : ''}${ev.pup.dec_us != null ? ` dec ${ev.pup.dec_us}us` : ''}` : '';
        log(h.name, `stats ${ev.dir} ${ev.width}x${ev.height} ${ev.fps} fps ${ev.kbps} kbps${pup}`);
        break;
      }
      case 'source': break;
      case 'pupsource': if (ev.state !== h.lastPup) { h.lastPup = ev.state; log(h.name, `pupsource ${ev.kind} ${ev.state} ${ev.window ?? ''} ${ev.width ?? ''}x${ev.height ?? ''}`); } break;
      case 'pupsink': log(h.name, `pupsink ${ev.kind} ${ev.state}${ev.width ? ` ${ev.x},${ev.y} ${ev.width}x${ev.height}` : ''}`); break;
      case 'error': log(h.name, `ERROR ${ev.code} ${ev.text ?? ''}`); break;
      case 'rung': break;
      default: log(h.name, `event ${JSON.stringify(ev)}`);
    }
  };
}

let watch, watchOut = [];
function start() {
  for (const h of [A, B]) {
    h.send({ cmd: 'ice', servers: [] });
    h.send({ cmd: 'source', kind: 'bench', width: 1354, height: 1440, fps });
    h.send({ cmd: 'sink', kind: 'ring', token: h.name === 'A' ? T.recvA : T.recvB, width: 2048, height: 2048 });
    h.send({ cmd: 'rungs', max_kbps: 20000 });
    // An older helper answers these two with `error bad_command` and carries on (what the companion relies on).
    h.send(flag('no-pup') ? { cmd: 'pupsource', kind: 'none' } : { cmd: 'pupsource', kind: 'wgc', titles, width: 1280, height: 720, fps: 24 });
    if (windowSink && h === B) h.send({ cmd: 'pupsink', kind: 'window', over: ['PUPSCREEN2'] });
    else h.send({ cmd: 'pupsink', kind: 'ring', token: h.name === 'A' ? T.pupA : T.pupB });
  }
  B.send({ cmd: 'peer', id: 'A', initiator: false });
  A.send({ cmd: 'peer', id: 'B', initiator: true });
  for (const h of [A, B]) h.send({ cmd: 'send', on: true });
  const rings = [`recv:${T.recvA}`, `pup:${T.pupA}`, `recv:${T.recvB}`, ...(windowSink ? [] : [`pup:${T.pupB}`])];
  watch = spawn(exe, ['--ring-watch', rings.join(','), '--seconds', String(seconds + 1)], { stdio: ['ignore', 'pipe', 'inherit'] });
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
  const ring = (k) => watchOut.find((r) => r.ring === k) ?? { frames: 0, magenta: 0, other: 0, sizes: [] };
  const fails = [];
  const check = (ok, text) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${text}`); if (!ok) fails.push(text); };
  const pupStats = (h, dir) => h.events.filter((e) => e.event === 'stats' && e.dir === dir && e.pup);
  const errors = (h) => h.events.filter((e) => e.event === 'error' && e.code !== 'bad_command');
  for (const [h, recv, pup] of [[A, T.recvA, T.pupA], [B, T.recvB, T.pupB]]) {
    const o = other[h.name];
    const r = ring(`recv:${recv}`);
    console.log(`${h.name} (${h.version}) recv ring: ${JSON.stringify(r)}`);
    check(r.frames > 0 && r.magenta === 0, `${h.name}: main ring got ${r.frames} frames from ${o.name}, ${r.magenta} of them PuP-coloured`);
    check(errors(h).length === 0, `${h.name}: no error events other than bad_command (${errors(h).map((e) => e.code).join(', ') || 'none'})`);
    if (h.old) continue;
    const sends = pupStats(h, 'send'), recvs = pupStats(h, 'recv');
    const avg = (a, k) => (a.length ? (a.reduce((x, s) => x + s.pup[k], 0) / a.length).toFixed(1) : '-');
    console.log(`${h.name} pup send: ${sends.length} s, ${avg(sends, 'fps')} fps, ${avg(sends, 'kbps')} kbps, enc ${avg(sends, 'enc_us')} us, ${sends[0]?.pup.codec ?? '-'} · pup recv: ${recvs.length} s, ${avg(recvs, 'fps')} fps, ${avg(recvs, 'kbps')} kbps, dec ${avg(recvs, 'dec_us')} us`);
    if (o.old) {
      check(sends.length === 0 && recvs.length === 0, `${h.name}: no PuP sent to or received from the older helper`);
      if (!(windowSink && h === B)) {
        const p = ring(`pup:${pup}`);
        check(p.frames === 0, `${h.name}: pup ring empty with an older helper (${p.frames} frames)`);
      }
      continue;
    }
    check(sends.length > 0 && sends.every((s) => s.pup.codec === 'VP8'), `${h.name}: PuP sent (VP8) for ${sends.length} s`);
    check(recvs.length > 0, `${h.name}: PuP received for ${recvs.length} s`);
    if (windowSink && h === B) {
      const ev = h.events.filter((e) => e.event === 'pupsink');
      const shown = ev.find((e) => e.state === 'open'), hidden = ev.filter((e) => e.state === 'hidden');
      check(!!shown, `${h.name}: PuP window shown at the first picture${shown ? ` (${shown.x},${shown.y} ${shown.width}x${shown.height})` : ''}`);
      check(hidden.length >= 2, `${h.name}: PuP window hidden at creation and again after the pictures stopped (${hidden.length} hidden events)`);
      continue;
    }
    const p = ring(`pup:${pup}`);
    console.log(`${h.name} pup ring: ${JSON.stringify(p)}`);
    if (noise) {
      check(p.frames > 0, `${h.name}: pup ring got ${p.frames} frames from ${o.name}`);
      check(p.sizes.length > 0 && p.sizes.every((s) => Number(s.split('x')[0]) <= 1280 && Number(s.split('x')[1]) <= 720), `${h.name}: pup frames within 1280x720 (${p.sizes.join(', ')})`);
      continue;
    }
    check(p.frames > 0 && p.other === 0, `${h.name}: pup ring got ${p.frames} frames from ${o.name}, all PuP-coloured (${p.other} not)`);
    check(p.sizes.length > 0 && p.sizes.every((s) => s === '640x360' || Number(s.split('x')[0]) < 640), `${h.name}: pup frames at the window's size or below (${p.sizes.join(', ')})`);
  }
  console.log(fails.length ? `FAILED: ${fails.length} check(s)` : 'ALL PASSED');
  for (const h of [A, B]) h.p.kill();
  win.kill();
  process.exit(fails.length ? 1 : 0);
}
