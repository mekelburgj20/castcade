/**
 * A19 rung 1: `restart` on the control connection (`Stream3dHost.restartFork`), against the real control listener with
 * a scripted Castcade VPX build on loopback. Only to the build Castcade started for the open table, only when it said
 * `caps restart` after its hello; ok when the restarted table says hello again on the same stream port.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { RESTART_COMMAND, createStream3dHost, type ForkQuit, type Stream3dHost } from './stream3d-host.js';
import { ScriptedFork, TunnelHub } from './stream3d.test-support.js';

const VPX = String.raw`C:\vpx\VPinballX_GL64.exe`;
const PID = 4242;
const STREAM_PORT = 50_311;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const hosts: Stream3dHost[] = [];
const forks: ScriptedFork[] = [];
afterEach(async () => {
  for (const f of forks.splice(0)) f.close();
  for (const h of hosts.splice(0)) await h.stop();
});

function control(): { host: Stream3dHost & ForkQuit; logs: string[] } {
  const logs: string[] = [];
  const hub = new TunnelHub();
  const host = createStream3dHost({
    log: { info: (l) => void logs.push(l), warn: (l) => void logs.push(`WARN ${l}`) },
    logsDir: String.raw`C:\logs`,
    pageDir: String.raw`C:\userData`,
    vpxExe: () => VPX,
    exists: async () => true,
    iceServers: () => [],
    tunnel: (t) => hub.make(t),
    freePort: async () => STREAM_PORT,
    ports: { read: () => null, write: () => undefined },
  });
  hosts.push(host);
  return { host, logs };
}

async function forkOn(c: { host: Stream3dHost }, caps: string | null, streamPort = STREAM_PORT): Promise<ScriptedFork> {
  const f = await ScriptedFork.connect(await c.host.controlPort());
  forks.push(f);
  f.hello(undefined, undefined, streamPort);
  if (caps !== null) f.say(caps);
  f.say('state playing');
  await sleep(30);
  return f;
}

describe('A19: restart on the control connection', () => {
  it('the build Castcade started, which said caps restart: restart is sent, and the restarted table`s hello on the same port answers ok', async () => {
    expect(RESTART_COMMAND).toBe('restart');
    const c = control();
    const l = await c.host.launch('auto');
    l?.spawned?.(PID);
    const fork = await forkOn(c, 'caps restart');
    expect(c.logs.some((x) => x === 'stream3d: the Castcade VPX build on the control port can: restart')).toBe(true);
    const asking = c.host.restartFork(PID);
    await fork.next('restart');
    // The build stops its table and plays it again in the same process: its control connection goes, a new one says hello.
    fork.close();
    await sleep(20);
    const again = await forkOn(c, 'caps restart');
    const r = await asking;
    expect(r).toMatchObject({ ok: true, sent: true });
    expect(r.why).toMatch(/^the Castcade VPX build played its table again \(\d+\.\d s\)$/);
    expect(again.got).toEqual([]);
    // The same process: a second restart goes to the new connection.
    const second = c.host.restartFork(PID);
    await again.next('restart');
    again.close();
    await forkOn(c, 'caps restart');
    expect(await second).toMatchObject({ ok: true });
  });

  it('a build from before the line (no caps) gets nothing, and is answered at once', async () => {
    const c = control();
    const l = await c.host.launch('auto');
    l?.spawned?.(PID);
    const fork = await forkOn(c, null);
    expect(await c.host.restartFork(PID)).toEqual({ ok: false, why: 'the Castcade VPX build on this PC is from before the restart line', sent: false });
    await sleep(30);
    expect(fork.got).toEqual([]);
  });

  it('a build not proven to be the process (started by hand, or another pid): nothing is sent', async () => {
    const c = control();
    const byHand = await forkOn(c, 'caps restart', 47_801);
    expect(await c.host.restartFork(PID)).toMatchObject({ ok: false, sent: false });
    const d = control();
    const l = await d.host.launch('auto');
    l?.spawned?.(PID);
    const other = await forkOn(d, 'caps restart');
    expect(await d.host.restartFork(999)).toMatchObject({ ok: false, sent: false });
    await sleep(30);
    expect([...byHand.got, ...other.got]).toEqual([]);
  });

  it('the VPX exits instead of coming back: not ok, sent', async () => {
    const c = control();
    const l = await c.host.launch('auto');
    l?.spawned?.(PID);
    const fork = await forkOn(c, 'caps restart');
    const asking = c.host.restartFork(PID);
    await fork.next('restart');
    fork.close();
    l?.options.onExit?.(0);
    expect(await asking).toEqual({ ok: false, why: 'that VPX closed', sent: true });
  });

  it('a caps line is never taken for a fork line, and a new connection starts with no caps', async () => {
    const c = control();
    const l = await c.host.launch('auto');
    l?.spawned?.(PID);
    const fork = await forkOn(c, 'caps restart');
    fork.close();
    await sleep(20);
    await forkOn(c, null);
    expect(await c.host.restartFork(PID)).toMatchObject({ ok: false, why: 'the Castcade VPX build on this PC is from before the restart line' });
    expect(c.logs.some((x) => /does not know|did not begin with hello/.test(x))).toBe(false);
  });
});
