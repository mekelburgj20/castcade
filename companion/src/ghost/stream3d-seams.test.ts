/**
 * Ghost match (docs/design/ghost-match.md §5.1, §5.3, §5.4, §8): the two seams of the state stream's shell
 * (`main/stream3d-host.ts`), with the real control listener on loopback, a scripted control client standing in for the
 * Castcade VPX build and the tunnel doubles of `main/stream3d.test-support.ts`. `forkFacts()` is what the preflight
 * reads; `setLocalPeer()` makes a player inside this process watchable on a loopback port, with no data connection
 * and no wait at the first start.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaSignal } from '../media/match-media-types.js';
import { createStream3dHost, type MatchStream3d, type Stream3dHost } from '../main/stream3d-host.js';
import { ScriptedFork, TunnelHub, until, type FakeTunnel } from '../main/stream3d.test-support.js';
import { checkGhost } from './preflight.js';

const VPX = String.raw`C:\vpx\VPinballX_GL64.exe`;
const FORK = String.raw`C:\vpx\VPinballX_GL64_castcade.exe`;
const BUILD = '10.8.0.2078.castcade';
const GHOST = 'ghost.3fa9c2d17e';
/** The table the scripted build says it has (`ScriptedFork.hello`'s default). */
const CAPS = { build: BUILD, partCount: 617, hash: '9f3a61c2d4e5b701' };
const REPLAY_PORT = 50_777;

interface Pc {
  id: string;
  host: Stream3dHost;
  logs: string[];
  tunnel(): FakeTunnel | undefined;
}

const hosts: Stream3dHost[] = [];
const forks: ScriptedFork[] = [];
afterEach(async () => {
  for (const f of forks.splice(0)) f.close();
  for (const h of hosts.splice(0)) await h.stop();
});

function pc(hub: TunnelHub, id: string): Pc {
  const logs: string[] = [];
  const saved: { text: string | null } = { text: null };
  let port = id.charCodeAt(0) * 100;
  const host = createStream3dHost({
    log: { info: (l) => void logs.push(l), warn: (l) => void logs.push(`WARN ${l}`) },
    logsDir: String.raw`C:\logs`,
    pageDir: String.raw`C:\userData`,
    vpxExe: () => VPX,
    exists: async (p) => p === VPX || p === FORK,
    iceServers: () => [],
    tunnel: (t) => hub.make(t),
    freePort: async () => ++port,
    ports: { read: () => saved.text, write: (t) => void (saved.text = t) },
  });
  hosts.push(host);
  return { id, host, logs, tunnel: () => hub.all.filter((t) => t.id === id).at(-1) };
}

async function socketTo(p: Pc): Promise<ScriptedFork> {
  const f = await ScriptedFork.connect(await p.host.controlPort());
  forks.push(f);
  return f;
}

/** The Castcade VPX build of `p`'s table: connected, through its hello and its first `state playing`, answering by itself. */
async function forkOf(p: Pc, table?: string, streamPort = 50_101): Promise<ScriptedFork> {
  const f = await socketTo(p);
  f.obey().hello(table, BUILD, streamPort);
  await until(() => p.host.forkFacts() !== null, 5000, 'the hello to be read');
  return f;
}

/** A match on `p` alone: what it signals is kept, per player it was sent to. */
function open(p: Pc, peers: Array<{ id: string; name: string }> = []): { stream: MatchStream3d; signalled: Array<[string, MediaSignal]> } {
  const signalled: Array<[string, MediaSignal]> = [];
  const stream = p.host.open({ localId: p.id, setting: 'auto', sendSignal: (to, s) => void signalled.push([to, s]) });
  stream.setPeers(peers);
  return { stream, signalled };
}

const playerOf = (s: MatchStream3d, id: string): { mode: string; why: string | null; name: string } | undefined => s.status().players.find((x) => x.id === id);

describe('forkFacts(): the Castcade VPX build on the control connection', () => {
  it('null until a build has said hello; then its build, part count, hash and stream port; null again when it is gone', async () => {
    const a = pc(new TunnelHub(), 'a');
    expect(a.host.forkFacts()).toBeNull();
    const f = await socketTo(a);
    // Connected and silent: nothing is known of it.
    await new Promise((r) => setTimeout(r, 30));
    expect(a.host.forkFacts()).toBeNull();
    f.say(`hello 1 ${BUILD} 617 9F3A61C2D4E5B701 50101`);
    await until(() => a.host.forkFacts() !== null, 5000, 'the hello to be read');
    // From the hello on (its first `state playing` is not waited for), the hash in lower case as the stream writes it.
    expect(a.host.forkFacts()).toEqual({ build: BUILD, partCount: 617, hash: '9f3a61c2d4e5b701', streamPort: 50_101 });
    f.close();
    await until(() => a.host.forkFacts() === null, 5000, 'the close to be seen');
  });

  it('a build of another version of the control connection, or one whose table does not read as a count and a hash, is none', async () => {
    const a = pc(new TunnelHub(), 'a');
    const old = await socketTo(a);
    old.say(`hello 2 ${BUILD} 617 9f3a61c2d4e5b701 50101`);
    await until(() => a.logs.some((l) => l.includes('version 2')), 5000, 'the hello to be read');
    expect(a.host.forkFacts()).toBeNull();
    old.close();
    const b = pc(new TunnelHub(), 'b');
    const odd = await socketTo(b);
    odd.say(`hello 1 ${BUILD} many nothex 50101`, 'state playing');
    await until(() => b.logs.some((l) => l.includes(BUILD)), 5000, 'the hello to be read');
    expect(b.host.forkFacts()).toBeNull();
  });

  it('a build without a stream listener has no port; a stopped host answers null', async () => {
    const a = pc(new TunnelHub(), 'a');
    await forkOf(a, undefined, 0);
    expect(a.host.forkFacts()).toEqual({ ...CAPS, streamPort: null });
    await a.host.stop();
    expect(a.host.forkFacts()).toBeNull();
  });

  it('is what the preflight takes', async () => {
    const a = pc(new TunnelHub(), 'a');
    await forkOf(a);
    const here = { fork: a.host.forkFacts(), speaksProtocols: [2], lobbyBallsPerGame: 3 };
    expect(checkGhost({ manifestTable: { protocol: 2, ...CAPS }, ballsPerGame: 3 }, here)).toEqual({ ok: true });
    expect(checkGhost({ manifestTable: { protocol: 2, ...CAPS, partCount: 618 }, ballsPerGame: 3 }, here)).toMatchObject({ ok: false, reason: 'other_table' });
  });
});

describe('setLocalPeer(): a player inside this process', () => {
  it('is shown in 3D on its own loopback port: never aimed through the tunnel, no data connection, no signal', async () => {
    const hub = new TunnelHub();
    const a = pc(hub, 'a');
    const f = await forkOf(a);
    a.host.setLocalPeer(GHOST, { port: REPLAY_PORT, caps: CAPS, name: 'Krobs (ghost)' });
    const { stream, signalled } = open(a);
    await until(() => stream.status().fork === 'ready', 5000, 'the build to be ready');
    expect(playerOf(stream, GHOST)).toMatchObject({ mode: '3d', why: null, name: 'Krobs (ghost)' });
    stream.setTarget(GHOST, 'turn 1');
    expect(await f.next(/^watch /)).toBe(`watch 127.0.0.1:${REPLAY_PORT}`);
    await until(() => stream.showing3d(), 5000, 'the watch to be answered');
    expect(stream.status().watching).toBe(GHOST);
    // The turn is over: back to this PC's own table, as after any player.
    stream.setTarget(null);
    await f.next('play');
    // The next turn of the ghost is watched on the same port.
    stream.setTarget(GHOST, 'turn 2');
    await until(() => f.count('watch') === 2, 5000, 'the second watch');
    expect(f.got.filter((l) => l.startsWith('watch '))).toEqual([`watch 127.0.0.1:${REPLAY_PORT}`, `watch 127.0.0.1:${REPLAY_PORT}`]);
    expect(a.tunnel()?.watched ?? []).toEqual([]);
    expect(a.tunnel()?.peers ?? []).toEqual([]);
    expect(signalled).toEqual([]);
  });

  it('never makes the first start wait, while a PC that has not been heard from does', async () => {
    const hub = new TunnelHub();
    const a = pc(hub, 'a');
    await forkOf(a);
    const { stream } = open(a);
    await until(() => stream.status().fork === 'ready', 5000, 'the build to be ready');
    stream.setTableOpen(true);
    stream.setStartGate(true);
    expect(stream.startWait().pending).toBe(false);
    // Seated in the middle of the lobby: known at once.
    a.host.setLocalPeer(GHOST, { port: REPLAY_PORT, caps: CAPS });
    expect(playerOf(stream, GHOST)).toMatchObject({ mode: '3d' });
    expect(stream.startWait()).toEqual({ pending: false, until: null, why: null, waitingFor: [] });
    // A person on another PC, whose data connection is not up yet, is what a start waits for: not the ghost.
    stream.setPeers([{ id: 'b', name: 'Krobs' }]);
    expect(stream.startWait()).toMatchObject({ pending: true, why: 'peers', waitingFor: ['b'] });
    expect(playerOf(stream, GHOST)).toMatchObject({ mode: '3d' });
    expect(a.tunnel()?.peers).toEqual(['b']);
    // The roster changes again: what the ghost "said" is still held.
    stream.setPeers([]);
    expect(stream.startWait().pending).toBe(false);
    expect(playerOf(stream, GHOST)).toMatchObject({ mode: '3d' });
  });

  it('a match that names the ghost among its peers still opens no data connection to it', async () => {
    const hub = new TunnelHub();
    const a = pc(hub, 'a');
    const f = await forkOf(a);
    a.host.setLocalPeer(GHOST, { port: REPLAY_PORT, caps: CAPS });
    const { stream, signalled } = open(a, [
      { id: 'b', name: 'Krobs' },
      { id: GHOST, name: 'Krobs (ghost)' },
    ]);
    await until(() => a.tunnel() !== undefined, 5000, 'the tunnel end');
    expect(a.tunnel()?.peers).toEqual(['b']);
    expect(signalled.map(([to]) => to)).toEqual(['b']);
    expect(stream.status().players.map((p) => p.id)).toEqual(['b', GHOST]);
    stream.setTarget(GHOST, 'turn 1');
    expect(await f.next(/^watch /)).toBe(`watch 127.0.0.1:${REPLAY_PORT}`);
    // The live player is aimed at through the tunnel, as ever.
    stream.setTarget(null);
    await f.next('play');
    expect(a.tunnel()?.watched).toEqual([]);
  });

  it('a recording of another table is the 2D picture, with the reason any other PC would get', async () => {
    const hub = new TunnelHub();
    const a = pc(hub, 'a');
    const f = await forkOf(a);
    a.host.setLocalPeer(GHOST, { port: REPLAY_PORT, caps: { ...CAPS, partCount: 618 } });
    const { stream } = open(a);
    await until(() => stream.status().fork === 'ready', 5000, 'the build to be ready');
    expect(playerOf(stream, GHOST)).toMatchObject({ mode: '2d', why: 'other_table' });
    stream.setTarget(GHOST, 'turn 1');
    await new Promise((r) => setTimeout(r, 50));
    expect(f.count('watch')).toBe(0);
    // The hash is compared as the stream writes it: lower case.
    a.host.setLocalPeer(GHOST, { port: REPLAY_PORT, caps: { ...CAPS, hash: CAPS.hash.toUpperCase() } });
    expect(playerOf(stream, GHOST)).toMatchObject({ mode: '3d' });
  });

  it('stands across matches until it is taken back; null makes them a player like any other', async () => {
    const hub = new TunnelHub();
    const a = pc(hub, 'a');
    await forkOf(a);
    a.host.setLocalPeer(GHOST, { port: REPLAY_PORT, caps: CAPS });
    const first = open(a);
    expect(playerOf(first.stream, GHOST)).toMatchObject({ mode: '3d' });
    await first.stream.close();
    const second = open(a);
    await until(() => second.stream.status().fork === 'ready', 5000, 'the build to be ready');
    expect(playerOf(second.stream, GHOST)).toMatchObject({ mode: '3d' });
    a.host.setLocalPeer(GHOST, null);
    expect(second.stream.status().players).toEqual([]);
    // Named by the match now, they are a PC that has not been heard from: a data connection, and the 2D picture until then.
    second.stream.setPeers([{ id: GHOST, name: 'Somebody' }]);
    expect(playerOf(second.stream, GHOST)).toMatchObject({ mode: '2d', why: 'not_connected' });
    expect(a.tunnel()?.peers).toEqual([GHOST]);
    // Taking back what was never given does nothing.
    a.host.setLocalPeer('nobody', null);
    expect(second.stream.status().players.map((p) => p.id)).toEqual([GHOST]);
  });

  it('caps that do not read as a build and a table are "no build": 2D, and still no wait', async () => {
    const hub = new TunnelHub();
    const a = pc(hub, 'a');
    await forkOf(a);
    a.host.setLocalPeer(GHOST, { port: REPLAY_PORT, caps: { build: '', partCount: 617, hash: CAPS.hash } });
    const { stream } = open(a);
    await until(() => stream.status().fork === 'ready', 5000, 'the build to be ready');
    stream.setTableOpen(true);
    stream.setStartGate(true);
    expect(playerOf(stream, GHOST)).toMatchObject({ mode: '2d', why: 'no_fork_there' });
    expect(stream.startWait().pending).toBe(false);
    expect(a.logs.some((l) => l.startsWith('WARN stream3d: the Castcade VPX build and table of the recorded player'))).toBe(true);
  });
});
