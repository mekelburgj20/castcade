import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PanelFrame, PanelFrameSource, VideoFrame, VideoFrameSource, VrOverlayStatus } from './match-media-types.js';
import {
  CONNECT_RETRY_MS,
  createVrLayerOverlay,
  deleteArgs,
  OPENXR_IMPLICIT_LAYERS_KEY,
  parseHello,
  parseRegQuery,
  registerArgs,
  registerVrLayer,
  resolveVrLayer,
  RESTART_VPX_AFTER_MS,
  VR_LAYER_JSON,
  VR_LAYER_PIPE,
  VR_LAYER_PROTOCOL,
  type Exec,
} from './vr-layer.js';

const JSON_PATH = 'C:\\Users\\p\\AppData\\Local\\Programs\\Castcade\\resources\\vr-layer\\XrApiLayer_castcade_panel.json';

/** A named-pipe client under the test's control: the test decides whether the layer answers. */
class FakePipe extends EventEmitter {
  readonly chunks: Buffer[] = [];
  writable = false;
  destroyed = false;
  constructor(readonly path: string) {
    super();
  }
  write(chunk: Uint8Array): boolean {
    this.chunks.push(Buffer.from(chunk));
    return true;
  }
  /** The layer accepted the connection. */
  answer(): void {
    this.writable = true;
    this.emit('connect');
  }
  /** Nobody serves the pipe (VPX not running, or running without the layer). */
  refuse(): void {
    this.emit('error', Object.assign(new Error(`connect ENOENT ${this.path}`), { code: 'ENOENT' }));
    this.emit('close');
  }
  /** The layer went away (VPX exited). */
  hangUp(): void {
    this.writable = false;
    this.emit('close');
  }
  destroy(): void {
    this.destroyed = true;
    this.writable = false;
  }
  /** The first pixel byte of each frame written. */
  tags(): number[] {
    const all = Buffer.concat(this.chunks);
    const out: number[] = [];
    for (let at = 0; at < all.length; at += 16 + all.readUInt32LE(at + 12)) out.push(all[at + 16]!);
    return out;
  }
}

function frame(tag: number): PanelFrame {
  return { width: 2, height: 1, bgra: new Uint8Array(8).fill(tag) };
}

function source() {
  const cbs = new Set<(f: PanelFrame) => void>();
  const src: PanelFrameSource = {
    onFrame(cb) {
      cbs.add(cb);
      return () => void cbs.delete(cb);
    },
  };
  return { src, push: (f: PanelFrame) => cbs.forEach((cb) => cb(f)), listeners: () => cbs.size };
}

function setup(o: { jsonPath?: string | null; query?: string; vpx?: boolean; failAdd?: boolean } = {}) {
  const pipes: FakePipe[] = [];
  const regCalls: string[][] = [];
  const exec: Exec = vi.fn(async (file: string, args: string[]) => {
    expect(file).toBe('reg.exe');
    regCalls.push(args);
    if (args[0] === 'query') {
      if (o.query === undefined) throw new Error('ERROR: The system was unable to find the specified registry key or value.');
      return { stdout: o.query };
    }
    if (args[0] === 'add' && o.failAdd) throw new Error('ERROR: Access is denied.');
    return { stdout: 'The operation completed successfully.\r\n' };
  });
  let clock = 0;
  let vpx = o.vpx ?? true;
  const log: string[] = [];
  const ov = createVrLayerOverlay({
    jsonPath: o.jsonPath === undefined ? JSON_PATH : o.jsonPath,
    log: (l) => log.push(l),
    exec,
    connect: (p) => {
      const pipe = new FakePipe(p);
      pipes.push(pipe);
      return pipe as never;
    },
    now: () => clock,
    vpxRunning: () => vpx,
  });
  const states: VrOverlayStatus[] = [];
  ov.onStatus((s) => states.push(s));
  return {
    ov,
    pipes,
    regCalls,
    log,
    states,
    ...source(),
    /** Fake time: the injected clock and vitest's timers together. */
    advance(ms: number) {
      clock += ms;
      vi.advanceTimersByTime(ms);
    },
    setVpx(v: boolean) {
      vpx = v;
    },
  };
}

afterEach(() => vi.useRealTimers());

describe('resolveVrLayer', () => {
  const at = (...have: string[]) => (p: string) => have.includes(p);
  const companionDir = resolve('/repo/companion');
  const built = resolve(companionDir, '..', 'vr-layer', 'build', 'Release', VR_LAYER_JSON);
  const fetched = resolve(companionDir, 'resources', 'vr-layer', VR_LAYER_JSON);

  it('packaged: resources/vr-layer', () => {
    const p = join('/app/resources', 'vr-layer', VR_LAYER_JSON);
    expect(resolveVrLayer({ packaged: true, resourcesPath: '/app/resources', companionDir }, at(p))).toBe(p);
  });

  it('dev: the local CMake build first, then a fetched copy, else null', () => {
    const i = { packaged: false, resourcesPath: '', companionDir };
    expect(resolveVrLayer(i, at(built, fetched))).toBe(built);
    expect(resolveVrLayer(i, at(fetched))).toBe(fetched);
    expect(resolveVrLayer(i, at())).toBeNull();
  });
});

describe('the registry', () => {
  it('registers the json path as an enabled implicit layer for the current user', () => {
    expect(OPENXR_IMPLICIT_LAYERS_KEY).toBe('HKCU\\SOFTWARE\\Khronos\\OpenXR\\1\\ApiLayers\\Implicit');
    expect(registerArgs(JSON_PATH)).toEqual(['add', OPENXR_IMPLICIT_LAYERS_KEY, '/v', JSON_PATH, '/t', 'REG_DWORD', '/d', '0', '/f']);
    expect(deleteArgs('C:\\old\\x.json')).toEqual(['delete', OPENXR_IMPLICIT_LAYERS_KEY, '/v', 'C:\\old\\x.json', '/f']);
  });

  it("parses reg query's output, names with spaces included", () => {
    const out =
      '\r\nHKEY_CURRENT_USER\\SOFTWARE\\Khronos\\OpenXR\\1\\ApiLayers\\Implicit\r\n' +
      '    C:\\Program Files\\OpenXR-Toolkit\\XR_APILAYER_MBUCCHIA_toolkit.json    REG_DWORD    0x0\r\n' +
      `    ${JSON_PATH}    REG_DWORD    0x1\r\n` +
      '    odd    REG_SZ    text\r\n\r\n';
    expect(parseRegQuery(out)).toEqual([
      { name: 'C:\\Program Files\\OpenXR-Toolkit\\XR_APILAYER_MBUCCHIA_toolkit.json', value: 0 },
      { name: JSON_PATH, value: 1 },
      { name: 'odd', value: null },
    ]);
  });
});

describe('createVrLayerOverlay', () => {
  it('without the json: unavailable layer_missing, no registry write, no pipe', async () => {
    const { ov, regCalls, pipes, src } = setup({ jsonPath: null });
    expect(await ov.start(src)).toEqual({ state: 'unavailable', reason: 'layer_missing' });
    expect(regCalls).toEqual([]);
    expect(pipes).toEqual([]);
  });

  it('registers (key absent before), connects to the pipe, showing on connect; frames go up as header + BGRA', async () => {
    const { ov, regCalls, pipes, src, push, log, states } = setup();
    expect(await ov.start(src)).toEqual({ state: 'starting', reason: null });
    expect(regCalls).toEqual([['query', OPENXR_IMPLICIT_LAYERS_KEY], registerArgs(JSON_PATH)]);
    expect(log.some((l) => l.includes('registered now') && l.includes('restart'))).toBe(true);
    expect(pipes).toHaveLength(1);
    expect(pipes[0]!.path).toBe(VR_LAYER_PIPE);
    push(frame(3)); // before the connection: held
    pipes[0]!.answer();
    expect(ov.status()).toEqual({ state: 'showing', reason: null });
    expect(pipes[0]!.tags()).toEqual([3]);
    push(frame(4));
    expect(pipes[0]!.tags()).toEqual([3, 4]);
    expect(states.map((s) => s.state)).toEqual(['starting', 'showing']);
  });

  it('removes other registrations of the same json name and keeps unrelated layers', async () => {
    const old = 'C:\\code\\castcade\\vr-layer\\build\\Release\\XrApiLayer_castcade_panel.json';
    const toolkit = 'C:\\Program Files\\OpenXR-Toolkit\\XR_APILAYER_MBUCCHIA_toolkit.json';
    const query = `\r\nHKEY_CURRENT_USER\\x\r\n    ${old}    REG_DWORD    0x0\r\n    ${toolkit}    REG_DWORD    0x0\r\n    ${JSON_PATH}    REG_DWORD    0x0\r\n`;
    const { ov, regCalls, src, log } = setup({ query });
    await ov.start(src);
    expect(regCalls).toEqual([['query', OPENXR_IMPLICIT_LAYERS_KEY], deleteArgs(old), registerArgs(JSON_PATH)]);
    expect(log.some((l) => l.includes(`removed an older registration ${old}`))).toBe(true);
    expect(log.some((l) => l.startsWith(`vr-layer: registered ${JSON_PATH}`))).toBe(true);
  });

  it('a registration the player disabled (1) stays: unavailable layer_disabled, no pipe', async () => {
    const { ov, regCalls, pipes, src, listeners } = setup({ query: `    ${JSON_PATH}    REG_DWORD    0x1\r\n` });
    expect(await ov.start(src)).toEqual({ state: 'unavailable', reason: 'layer_disabled' });
    expect(regCalls).toEqual([['query', OPENXR_IMPLICIT_LAYERS_KEY]]);
    expect(pipes).toEqual([]);
    expect(listeners()).toBe(0);
  });

  it('retries every 2 s; no answer for 20 s while VPX runs → starting restart_vpx (logged once); still trying, then connects', async () => {
    vi.useFakeTimers();
    const { ov, pipes, src, advance, log } = setup();
    await ov.start(src);
    pipes[0]!.refuse();
    expect(ov.status()).toEqual({ state: 'starting', reason: null });
    advance(CONNECT_RETRY_MS - 1);
    expect(pipes).toHaveLength(1);
    advance(1);
    expect(pipes).toHaveLength(2);
    while (pipes.length * CONNECT_RETRY_MS <= RESTART_VPX_AFTER_MS) {
      pipes.at(-1)!.refuse();
      advance(CONNECT_RETRY_MS);
    }
    expect(ov.status()).toEqual({ state: 'starting', reason: null });
    pipes.at(-1)!.refuse(); // the first failure at or after 20 s
    expect(ov.status()).toEqual({ state: 'starting', reason: 'restart_vpx' });
    advance(CONNECT_RETRY_MS);
    pipes.at(-1)!.refuse();
    expect(log.filter((l) => l.includes('restart VPX'))).toHaveLength(1);
    expect(log.filter((l) => l.includes('waiting for VPX'))).toHaveLength(1);
    advance(CONNECT_RETRY_MS);
    pipes.at(-1)!.answer(); // VPX restarted with the layer
    expect(ov.status()).toEqual({ state: 'showing', reason: null });
  });

  it('VPX not running: no restart_vpx however long it takes; it clears when VPX closes', async () => {
    vi.useFakeTimers();
    const { ov, pipes, src, advance, setVpx } = setup({ vpx: false });
    await ov.start(src);
    for (let i = 0; i < 15; i++) {
      pipes.at(-1)!.refuse();
      advance(CONNECT_RETRY_MS);
    }
    expect(ov.status()).toEqual({ state: 'starting', reason: null });
    setVpx(true);
    pipes.at(-1)!.refuse();
    expect(ov.status().reason).toBe('restart_vpx');
    setVpx(false); // the player closed VPX to restart it
    advance(CONNECT_RETRY_MS);
    pipes.at(-1)!.refuse();
    expect(ov.status()).toEqual({ state: 'starting', reason: null });
  });

  it('the pipe closes while frames continue → hidden pipe_closed; reconnects and the last frame goes up at once', async () => {
    vi.useFakeTimers();
    const { ov, pipes, src, push, advance, states } = setup();
    await ov.start(src);
    pipes[0]!.answer();
    push(frame(1));
    pipes[0]!.hangUp();
    expect(ov.status()).toEqual({ state: 'hidden', reason: 'pipe_closed' });
    push(frame(2)); // no pipe: held
    advance(CONNECT_RETRY_MS);
    expect(pipes).toHaveLength(2);
    pipes[1]!.answer();
    expect(pipes[1]!.tags()).toEqual([2]);
    expect(pipes[0]!.tags()).toEqual([1]);
    expect(states.map((s) => s.state)).toEqual(['starting', 'showing', 'hidden', 'showing']);
    // A connection that went once never says restart_vpx, however long the next wait.
    pipes[1]!.hangUp();
    for (let i = 0; i < 15; i++) {
      advance(CONNECT_RETRY_MS);
      pipes.at(-1)!.refuse();
    }
    expect(ov.status()).toEqual({ state: 'hidden', reason: 'pipe_closed' });
  });

  it('a failed registration still tries the pipe (an earlier registration may stand); after 20 s the reason is register_failed', async () => {
    vi.useFakeTimers();
    const { ov, pipes, src, advance, log } = setup({ failAdd: true });
    expect(await ov.start(src)).toEqual({ state: 'starting', reason: null });
    expect(log.some((l) => l.includes('could not register the layer (ERROR: Access is denied.)'))).toBe(true);
    for (let i = 0; i <= RESTART_VPX_AFTER_MS / CONNECT_RETRY_MS; i++) {
      pipes.at(-1)!.refuse();
      advance(CONNECT_RETRY_MS);
    }
    expect(ov.status()).toEqual({ state: 'starting', reason: 'register_failed' });
  });

  it('stop() closes the pipe, lets the source go, stops retrying; the registry entry stays', async () => {
    vi.useFakeTimers();
    const { ov, pipes, src, regCalls, listeners, advance } = setup();
    await ov.start(src);
    pipes[0]!.answer();
    await ov.stop();
    expect(pipes[0]!.destroyed).toBe(true);
    expect(ov.status()).toEqual({ state: 'stopped', reason: null });
    expect(listeners()).toBe(0);
    pipes[0]!.hangUp(); // the close that follows destroy()
    advance(CONNECT_RETRY_MS * 3);
    expect(pipes).toHaveLength(1);
    expect(regCalls.some((a) => a[0] === 'delete')).toBe(false);
  });

  it('start() again after stop() registers again and reconnects', async () => {
    const { ov, pipes, src, regCalls } = setup();
    await ov.start(src);
    await ov.stop();
    await ov.start(src);
    expect(regCalls.filter((a) => a[0] === 'add')).toHaveLength(2);
    expect(pipes).toHaveLength(2);
    pipes[1]!.answer();
    expect(ov.status().state).toBe('showing');
  });
});

// ---- D7.4 (2026-10-31): pipe protocol 2: the hello, the control, the video ----

/** Every message on a fake pipe: frames as [magic, first pixel byte], controls as ['CVC1', json]. */
function messages(pipe: FakePipe): Array<[string, unknown]> {
  const all = Buffer.concat(pipe.chunks);
  const out: Array<[string, unknown]> = [];
  for (let at = 0; at < all.length; ) {
    const magic = all.toString('latin1', at, at + 4);
    if (magic === 'CVC1') {
      const n = all.readUInt32LE(at + 4);
      out.push([magic, JSON.parse(all.toString('utf8', at + 8, at + 8 + n))]);
      at += 8 + n;
    } else {
      expect(['CVO1', 'CVO2']).toContain(magic);
      out.push([magic, all[at + 16]]);
      at += 16 + all.readUInt32LE(at + 12);
    }
  }
  return out;
}

const hello = (v: number): Buffer => {
  const b = Buffer.alloc(8);
  b.write('CVH1', 0, 'latin1');
  b.writeUInt32LE(v, 4);
  return b;
};

function videoSource() {
  const cbs = new Set<(f: VideoFrame) => void>();
  const wanted: boolean[] = [];
  const src: VideoFrameSource = {
    onFrame(cb) {
      cbs.add(cb);
      return () => void cbs.delete(cb);
    },
    setWanted: (on) => void wanted.push(on),
  };
  return { src, wanted, listeners: () => cbs.size, push: (f: VideoFrame) => cbs.forEach((cb) => cb(f)) };
}

const vframe = (tag: number, stereo: VideoFrame['stereo'] = 'mono'): VideoFrame => ({ width: 2, height: 1, rgba: new Uint8Array(8).fill(tag), stereo });

describe('createVrLayerOverlay: modes (D7.4)', () => {
  it('parseHello: "CVH1" + u32 version; anything shorter or else is no hello', () => {
    expect(VR_LAYER_PROTOCOL).toBe(7); // D8.10.6 (the left stick in the menu); D8.10.3 was 6 (the controller pointer); D8.12.3 was 5 (the scoreboard in the room); D8.12 was 4 (the scoreboard: vr-layer-scoreboard.test.ts); D7.5 was 3; the D7.4 tests below speak to a protocol-2 layer
    expect(parseHello(hello(2))).toBe(2);
    expect(parseHello(hello(7))).toBe(7);
    expect(parseHello(hello(2).subarray(0, 7))).toBeNull();
    expect(parseHello(Buffer.from('CVO1abcd', 'latin1'))).toBeNull();
  });

  it('D7.4.9: setTheaterScale sends the control live (clamped, once per change); the fed size is logged once per change', async () => {
    const h = setup();
    const v = videoSource();
    await h.ov.start(h.src, v.src);
    h.ov.setMode('theater');
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(2));
    h.ov.setTheaterScale?.(0.8);
    h.ov.setTheaterScale?.(0.8);
    expect(messages(h.pipes[0]!)).toEqual([
      ['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1 }],
      ['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 0.8 }],
    ]);
    h.ov.setTheaterScale?.(0.01);
    expect(messages(h.pipes[0]!).at(-1)).toEqual(['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 0.25 }]);
    v.push(vframe(1));
    v.push(vframe(2));
    expect(h.log.filter((l) => l.startsWith('theater: feeding'))).toHaveLength(1);
  });

  it('D7.6.10: the window tuning and soft edge go on a protocol-3 control only when set (not the defaults), live and once per change; a protocol-2 layer never sees them', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.src, null);
    h.ov.setMode('theater');
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(3));
    const controls = () => messages(h.pipes[0]!).filter(([m]) => m === 'CVC1');
    // The defaults: nothing added to the control, and no control sent.
    h.ov.setWindowTune?.({ depthM: null, dyDeg: [0, 0] });
    h.ov.setSoftEdge?.(0);
    expect(controls()).toEqual([['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1, camera: null }]]);
    h.ov.setWindowTune?.({ depthM: 2.6, dyDeg: [0.5, -0.5] });
    h.ov.setWindowTune?.({ depthM: 2.6, dyDeg: [0.5, -0.5] }); // the same again: no control
    expect(controls().at(-1)).toEqual(['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1, camera: null, tune: { depthM: 2.6, dyDeg: [0.5, -0.5] } }]);
    expect(controls()).toHaveLength(2);
    expect(h.log).toContain('vr-layer: mode theater (mono, camera off, window depth 2.6 m, vertical offset L +0.5 R -0.5 deg)');
    h.ov.setSoftEdge?.(0.03);
    expect(controls().at(-1)).toEqual(['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1, camera: null, tune: { depthM: 2.6, dyDeg: [0.5, -0.5] }, feather: 0.03 }]);
    expect(h.log).toContain('vr-layer: mode theater (mono, camera off, window depth 2.6 m, vertical offset L +0.5 R -0.5 deg, soft edge 3%)');
    // Clamped and rounded on this side too (the layer clamps again): 500 m -> 100 m, 12 deg -> 10, 0.9 -> 0.25.
    h.ov.setWindowTune?.({ depthM: 500, dyDeg: [12, -0.04] });
    h.ov.setSoftEdge?.(0.9);
    expect(controls().at(-1)).toEqual(['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1, camera: null, tune: { depthM: 100, dyDeg: [10, 0] }, feather: 0.25 }]);
    // Back to the defaults: the fields leave the control.
    h.ov.setWindowTune?.({ depthM: null, dyDeg: [0, 0] });
    h.ov.setSoftEdge?.(0);
    expect(controls().at(-1)).toEqual(['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1, camera: null }]);
    expect(controls()).toHaveLength(7);
    // A protocol-2 layer on the next connection: the tuning is set, but its control is byte for byte the 0.2.26 one.
    h.ov.setWindowTune?.({ depthM: 1, dyDeg: [0, 0] });
    h.ov.setSoftEdge?.(0.1);
    h.pipes[0]!.hangUp();
    h.advance(CONNECT_RETRY_MS);
    h.pipes[1]!.answer();
    h.pipes[1]!.emit('data', hello(2));
    expect(messages(h.pipes[1]!).filter(([m]) => m === 'CVC1')).toEqual([['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1 }]]);
    expect(h.log.filter((l) => l.startsWith('vr-layer: mode')).at(-1)).toBe('vr-layer: mode theater (mono)');
  });

  it('D10.3: the frame rings ride on a protocol-3 control only while set (camera.ring, video.ring); without them the control is byte for byte the 0.2.36 one', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.src);
    h.ov.setMode('theater');
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(3));
    const controls = () => messages(h.pipes[0]!).filter(([m]) => m === 'CVC1');
    const raw = () => h.pipes[0]!.chunks.filter((c) => c.toString('latin1', 0, 4) === 'CVC1').map((c) => c.toString('utf8', 8));
    const base = { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1, camera: null };
    expect(controls()).toEqual([['CVC1', base]]);
    const plain = raw()[0];
    expect(plain).toBe('{"mode":"theater","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null}');
    // The recv ring for theater.
    h.ov.setVideoRing?.('recv_tok_ABCDEFGH');
    h.ov.setVideoRing?.('recv_tok_ABCDEFGH'); // the same again: no control
    expect(controls().at(-1)).toEqual(['CVC1', { ...base, video: { ring: 'recv_tok_ABCDEFGH' } }]);
    expect(controls()).toHaveLength(2);
    expect(h.log).toContain("vr-layer: theater video from the helper's frame ring");
    expect(h.log).toContain('vr-layer: mode theater (mono, camera off, theater from the frame ring)');
    // The send ring on the camera request: the request object goes on the control as is, `ring` included.
    h.ov.setCamera?.({ width: 1440, height: 1440, fps: 60, whole: true, eye: 'left', ring: 'send_tok_ABCDEFGH' });
    expect(controls().at(-1)).toEqual(['CVC1', { ...base, camera: { width: 1440, height: 1440, fps: 60, whole: true, eye: 'left', ring: 'send_tok_ABCDEFGH' }, video: { ring: 'recv_tok_ABCDEFGH' } }]);
    expect(raw().at(-1)).toBe('{"mode":"theater","stereo":"mono","panelPos":"low","theaterScale":1,"camera":{"width":1440,"height":1440,"fps":60,"whole":true,"eye":"left","ring":"send_tok_ABCDEFGH"},"video":{"ring":"recv_tok_ABCDEFGH"}}');
    expect(h.log.at(-1)).toBe('vr-layer: mode theater (mono, camera 1440x1440 at 60 fps, whole view, one eye (left), to the frame ring, theater from the frame ring)');
    // The same request without the ring is a change (the layer goes back to JPEG frames).
    h.ov.setCamera?.({ width: 1440, height: 1440, fps: 60, whole: true, eye: 'left' });
    expect(controls()).toHaveLength(4);
    expect((controls().at(-1)![1] as { camera: object }).camera).toEqual({ width: 1440, height: 1440, fps: 60, whole: true, eye: 'left' });
    // Back off: the field leaves the control.
    h.ov.setVideoRing?.(null);
    h.ov.setCamera?.(null);
    expect(controls().at(-1)).toEqual(['CVC1', base]);
    expect(raw().at(-1)).toBe(plain);
    // A protocol-2 layer on the next connection: both set, neither sent; its control is the 0.2.26 one.
    h.ov.setVideoRing?.('recv_tok_ABCDEFGH');
    h.ov.setCamera?.({ width: 720, height: 1440, fps: 30, ring: 'send_tok_ABCDEFGH' });
    h.pipes[0]!.hangUp();
    h.advance(CONNECT_RETRY_MS);
    h.pipes[1]!.answer();
    h.pipes[1]!.emit('data', hello(2));
    expect(messages(h.pipes[1]!).filter(([m]) => m === 'CVC1')).toEqual([['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1 }]]);
    // stop clears the ring, like the test pattern: the next match sets it again.
    await h.ov.stop();
    await h.ov.start(h.src);
    h.advance(CONNECT_RETRY_MS);
    h.pipes[2]!.answer();
    h.pipes[2]!.emit('data', hello(3));
    expect((messages(h.pipes[2]!).filter(([m]) => m === 'CVC1').at(-1)![1] as { video?: unknown }).video).toBeUndefined();
  });

  it("D7.5.2: a theater frame's eyes go on a protocol-3 layer's control, once per change, and leave it when the frames stop carrying them", async () => {
    const h = setup();
    const v = videoSource();
    await h.ov.start(h.src, v.src);
    h.ov.setMode('theater');
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(3));
    const eyes: NonNullable<VideoFrame['eyes']> = [
      { fov: [-0.94, 0.7, 0.77, -0.96], rect: [348, 0, 1632, 3264], render: [3072, 3264] },
      { fov: [-0.7, 0.94, 0.77, -0.96], rect: [1092, 0, 1632, 3264], render: [3072, 3264] },
    ];
    v.push({ ...vframe(1, 'sbs'), eyes });
    v.push({ ...vframe(2, 'sbs'), eyes: eyes.map((e) => ({ ...e })) }); // the same eyes again: no control
    const controls = () => messages(h.pipes[0]!).filter(([m]) => m === 'CVC1');
    expect(controls()).toEqual([
      ['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1, camera: null }],
      ['CVC1', { mode: 'theater', stereo: 'sbs', panelPos: 'low', theaterScale: 1, camera: null, eyes }],
    ]);
    expect(h.log.some((l) => l.includes("the sender's eyes (crop 1632x3264 at 348,0 / 1092,0 of 3072x3264)"))).toBe(true);
    v.push(vframe(3, 'sbs')); // a picture without eyes (a screen capture): the control drops them
    expect(controls().at(-1)).toEqual(['CVC1', { mode: 'theater', stereo: 'sbs', panelPos: 'low', theaterScale: 1, camera: null }]);
    expect(controls()).toHaveLength(3);
  });

  it('a protocol-2 layer: the control after its hello, then on every change; video wanted and sent as CVO2 only in theater', async () => {
    const h = setup();
    const v = videoSource();
    await h.ov.start(h.src, v.src);
    h.ov.setMode('theater'); // before the connection: held
    h.pipes[0]!.answer();
    h.push(frame(1));
    expect(messages(h.pipes[0]!)).toEqual([['CVO1', 1]]);
    expect(v.wanted).toEqual([false]); // no hello yet: a protocol-1 layer would drop the pipe on CVO2
    // The hello may come in pieces.
    h.pipes[0]!.emit('data', hello(2).subarray(0, 3));
    h.pipes[0]!.emit('data', hello(2).subarray(3));
    expect(h.log).toContain('vr-layer: the layer speaks pipe protocol 2 (modes, theater)');
    expect(messages(h.pipes[0]!).slice(1)).toEqual([['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1 }]]);
    expect(v.wanted.at(-1)).toBe(true);
    v.push(vframe(5));
    // Side by side now: the control says so before the frame.
    v.push(vframe(6, 'sbs'));
    v.push(vframe(7, 'sbs'));
    expect(messages(h.pipes[0]!).slice(2)).toEqual([
      ['CVO2', 5],
      ['CVC1', { mode: 'theater', stereo: 'sbs', panelPos: 'low', theaterScale: 1 }],
      ['CVO2', 6],
      ['CVO2', 7],
    ]);
    // My ball: hidden; video no longer wanted; frames that still come are not sent.
    h.ov.setMode('hidden');
    h.ov.setMode('hidden');
    expect(v.wanted.at(-1)).toBe(false);
    v.push(vframe(8, 'sbs'));
    expect(messages(h.pipes[0]!).slice(6)).toEqual([['CVC1', { mode: 'hidden', stereo: 'sbs', panelPos: 'low', theaterScale: 1 }]]);
    h.ov.setMode('panel');
    expect(messages(h.pipes[0]!).slice(7)).toEqual([['CVC1', { mode: 'panel', stereo: 'sbs', panelPos: 'low', theaterScale: 1 }]]);
    expect(h.log).toContain('vr-layer: mode panel (sbs, panel low)');
  });

  it('a protocol-1 layer (0.2.26, no hello): panel frames only, never CVC1 / CVO2; the first other mode is logged once', async () => {
    const h = setup();
    const v = videoSource();
    await h.ov.start(h.src, v.src);
    h.pipes[0]!.answer();
    h.ov.setMode('theater');
    h.ov.setMode('hidden');
    h.push(frame(1));
    v.push(vframe(2));
    expect(messages(h.pipes[0]!)).toEqual([['CVO1', 1]]);
    expect(v.wanted.every((w) => !w)).toBe(true);
    expect(h.log.filter((l) => l.includes('predates pipe protocol 2'))).toHaveLength(1);
  });

  it('the pipe closes: video unwanted; the next connection starts on protocol 1 and gets the mode again after its hello', async () => {
    vi.useFakeTimers();
    const h = setup();
    const v = videoSource();
    await h.ov.start(h.src, v.src);
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(2));
    h.ov.setMode('theater');
    expect(v.wanted.at(-1)).toBe(true);
    h.pipes[0]!.hangUp();
    expect(v.wanted.at(-1)).toBe(false);
    h.advance(CONNECT_RETRY_MS);
    h.pipes[1]!.answer();
    expect(v.wanted.at(-1)).toBe(false);
    h.pipes[1]!.emit('data', hello(2));
    expect(messages(h.pipes[1]!)).toEqual([['CVC1', { mode: 'theater', stereo: 'mono', panelPos: 'low', theaterScale: 1 }]]);
    expect(v.wanted.at(-1)).toBe(true);
    await h.ov.stop();
    expect(v.wanted.at(-1)).toBe(false);
    expect(v.listeners()).toBe(0);
  });
});

describe('D7.3.3: registration at start and the layer age', () => {
  it('registerVrLayer says whether the value was written now (absent before) or was there', async () => {
    const exec = (q: string | null): Exec =>
      vi.fn(async (_f: string, args: string[]) => {
        if (args[0] === 'query') {
          if (q === null) throw new Error('not found');
          return { stdout: q };
        }
        return { stdout: '' };
      });
    const log: string[] = [];
    expect(await registerVrLayer(JSON_PATH, { log: (l) => log.push(l), exec: exec(null) })).toEqual({ result: 'ok', changed: true });
    expect(await registerVrLayer(JSON_PATH, { log: (l) => log.push(l), exec: exec(`    ${JSON_PATH}    REG_DWORD    0x0\r\n`) })).toEqual({ result: 'ok', changed: false });
    expect(await registerVrLayer(JSON_PATH, { log: (l) => log.push(l), exec: exec(`    ${JSON_PATH}    REG_DWORD    0x1\r\n`) })).toEqual({ result: 'disabled', changed: false });
  });

  it('the overlay reports each registration, and its status carries vpxBeforeLayer while the age watch says so', async () => {
    let stale = false;
    const cbs = new Set<() => void>();
    const registered: boolean[] = [];
    const exec: Exec = vi.fn(async (_f: string, args: string[]) => {
      if (args[0] === 'query') throw new Error('not found');
      return { stdout: '' };
    });
    const ov = createVrLayerOverlay({
      jsonPath: JSON_PATH,
      log: () => {},
      exec,
      connect: (p) => new FakePipe(p) as never,
      layerAge: {
        stale: () => stale,
        onChange(cb) {
          cbs.add(cb);
          return () => void cbs.delete(cb);
        },
      },
      onRegistered: (c) => registered.push(c),
    });
    const states: VrOverlayStatus[] = [];
    ov.onStatus((s) => states.push(s));
    vi.useFakeTimers();
    expect(await ov.start(source().src)).toEqual({ state: 'starting', reason: null });
    expect(registered).toEqual([true]);
    stale = true;
    cbs.forEach((cb) => cb());
    expect(ov.status()).toEqual({ state: 'starting', reason: null, vpxBeforeLayer: true });
    expect(states.at(-1)).toEqual({ state: 'starting', reason: null, vpxBeforeLayer: true });
    stale = false;
    cbs.forEach((cb) => cb());
    expect(ov.status()).toEqual({ state: 'starting', reason: null });
    await ov.stop();
  });
});
