/**
 * D8.12 (2026-11-15): the corner scoreboard on the layer's pipe (`createVrLayerOverlay.setScoreboard`): `CVB1` frames
 * and `scoreboard: {corner}` on the control, to a protocol-4 layer only. A file of its own beside vr-layer.test.ts.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VR_LAYER_SCOREBOARD_MAGIC, type PanelFrame, type PanelFrameSource } from './match-media-types.js';
import { KEEPALIVE_MS } from './panel-frame-writer.js';
import { CONNECT_RETRY_MS, createVrLayerOverlay, VR_LAYER_PROTOCOL, VR_LAYER_SCOREBOARD_PROTOCOL, VR_LAYER_SCOREBOARD_ROOM_PROTOCOL, type Exec } from './vr-layer.js';

class FakePipe extends EventEmitter {
  readonly chunks: Buffer[] = [];
  writable = false;
  write(chunk: Uint8Array): boolean {
    this.chunks.push(Buffer.from(chunk));
    return true;
  }
  answer(): void {
    this.writable = true;
    this.emit('connect');
  }
  hangUp(): void {
    this.writable = false;
    this.emit('close');
  }
  destroy(): void {
    this.writable = false;
  }
}

/** Everything written to the pipe, in order: controls as their JSON text, frames as [magic, width, height, first pixel byte]. */
function written(pipe: FakePipe): Array<string | [string, number, number, number]> {
  const all = Buffer.concat(pipe.chunks);
  const out: Array<string | [string, number, number, number]> = [];
  for (let at = 0; at < all.length; ) {
    const magic = all.toString('latin1', at, at + 4);
    if (magic === 'CVC1') {
      const n = all.readUInt32LE(at + 4);
      out.push(all.toString('utf8', at + 8, at + 8 + n));
      at += 8 + n;
    } else {
      out.push([magic, all.readUInt32LE(at + 4), all.readUInt32LE(at + 8), all[at + 16]!]);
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

const frame = (tag: number): PanelFrame => ({ width: 2, height: 1, bgra: new Uint8Array(8).fill(tag) });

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

function setup() {
  const pipes: FakePipe[] = [];
  const exec: Exec = async (_file, args) => {
    if (args[0] === 'query') throw new Error('no key');
    return { stdout: '' };
  };
  const log: string[] = [];
  const ov = createVrLayerOverlay({
    jsonPath: 'C:\\layer\\XrApiLayer_castcade_panel.json',
    log: (l) => log.push(l),
    exec,
    connect: () => {
      const p = new FakePipe();
      pipes.push(p);
      return p as never;
    },
  });
  return { ov, pipes, log, panel: source(), board: source() };
}

/** The control a 0.2.40 companion sends a protocol-3 layer, and this one sends any layer while no scoreboard is asked. */
const PLAIN = (mode: string): string => `{"mode":"${mode}","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null}`;

afterEach(() => vi.useRealTimers());

describe('createVrLayerOverlay: the corner scoreboard (D8.12)', () => {
  it('protocol 4 is the first with the scoreboard, and its frames are CVB1; this side speaks 5 since D8.12.3 (the scoreboard in the room)', () => {
    expect(VR_LAYER_PROTOCOL).toBe(7); // D8.10.6: the left stick in the menu; D8.10.3 was 6 (the controller pointer)
    expect(VR_LAYER_SCOREBOARD_PROTOCOL).toBe(4);
    expect(VR_LAYER_SCOREBOARD_ROOM_PROTOCOL).toBe(5);
    expect(VR_LAYER_SCOREBOARD_MAGIC).toBe('CVB1');
  });

  it('a protocol-4 layer: the corner rides on the control, the frames go as CVB1 (the newest at once, then each change, then the keepalive)', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.panel.src);
    h.ov.setMode('hidden');
    // Asked before the layer is there: kept, and the page's first paint is kept too.
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right' });
    h.board.push(frame(7));
    expect(h.log).toContain('vr-layer: scoreboard top-right (sent once a protocol-4 layer is connected)');
    h.pipes[0]!.answer();
    expect(written(h.pipes[0]!)).toEqual([]); // nothing but panel frames before the hello (none was painted)
    h.pipes[0]!.emit('data', hello(4));
    expect(h.log).toContain('vr-layer: the layer speaks pipe protocol 4 (modes, theater, camera, scoreboard)');
    expect(written(h.pipes[0]!)).toEqual(['{"mode":"hidden","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":{"corner":"top-right"}}', ['CVB1', 2, 1, 7]]);
    expect(h.log).toContain('vr-layer: mode hidden (mono, camera off, scoreboard top-right)');
    // The same again: no control, no frame.
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right' });
    expect(written(h.pipes[0]!)).toHaveLength(2);
    h.board.push(frame(8));
    expect(written(h.pipes[0]!).at(-1)).toEqual(['CVB1', 2, 1, 8]);
    // The layer hides a stream after 5 s without a frame: a still scoreboard is re-sent.
    vi.advanceTimersByTime(KEEPALIVE_MS);
    expect(written(h.pipes[0]!).slice(2)).toEqual([['CVB1', 2, 1, 8], ['CVB1', 2, 1, 8]]);
    // The other corner: a control, no frame of its own.
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-left' });
    expect(written(h.pipes[0]!).at(-1)).toBe('{"mode":"hidden","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":{"corner":"top-left"}}');
    // Theater keeps it; the mode is the match host's business, the layer leaves the scoreboard out of panel mode itself.
    h.ov.setMode('theater');
    expect(written(h.pipes[0]!).at(-1)).toBe('{"mode":"theater","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":{"corner":"top-left"}}');
    await h.ov.stop();
  });

  it('no corner (the lobby): the control is byte for byte the one without a scoreboard and no frame goes; the newest frame goes the moment a corner is back', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.panel.src);
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(4));
    expect(written(h.pipes[0]!)).toEqual([PLAIN('panel')]);
    h.ov.setScoreboard?.({ frames: h.board.src, corner: null });
    h.board.push(frame(1));
    h.board.push(frame(2));
    vi.advanceTimersByTime(3 * KEEPALIVE_MS);
    expect(written(h.pipes[0]!)).toEqual([PLAIN('panel')]);
    expect(h.board.listeners()).toBe(1); // subscribed all the same: the page paints only on a change
    h.ov.setMode('hidden');
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right' });
    expect(written(h.pipes[0]!).slice(1)).toEqual([PLAIN('hidden'), '{"mode":"hidden","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":{"corner":"top-right"}}', ['CVB1', 2, 1, 2]]);
    // Off again (back in the lobby): the control drops the field, the frames stop, the keepalive too.
    h.ov.setScoreboard?.({ frames: h.board.src, corner: null });
    const n = written(h.pipes[0]!).length;
    expect(written(h.pipes[0]!).at(-1)).toBe(PLAIN('hidden'));
    h.board.push(frame(3));
    vi.advanceTimersByTime(3 * KEEPALIVE_MS);
    expect(written(h.pipes[0]!)).toHaveLength(n);
    // No page at all (the setting is off): unsubscribed; a corner without frames asks for nothing.
    h.ov.setScoreboard?.({ frames: null, corner: 'top-right' });
    expect(h.board.listeners()).toBe(0);
    expect(written(h.pipes[0]!)).toHaveLength(n);
    await h.ov.stop();
  });

  it('a protocol-3 layer (0.6.0): never a CVB1 (it would lose its place in the stream), its control byte for byte the 0.2.40 one; said once; a new layer after a VPX restart gets both', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.panel.src);
    h.ov.setMode('hidden');
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right' });
    h.board.push(frame(5));
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(3));
    h.board.push(frame(6));
    h.ov.setMode('theater');
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-left' });
    vi.advanceTimersByTime(3 * KEEPALIVE_MS);
    expect(written(h.pipes[0]!)).toEqual([PLAIN('hidden'), PLAIN('theater')]);
    expect(h.log.filter((l) => l.includes('before the corner scoreboard'))).toEqual([
      'vr-layer: the scoreboard is asked, but the layer in VPX speaks pipe protocol 3 (before the corner scoreboard): no scoreboard in the headset until VPX restarts with the new layer',
    ]);
    // VPX restarts with layer 0.7.0: the next connection gets the corner and the newest frame.
    h.pipes[0]!.hangUp();
    vi.advanceTimersByTime(CONNECT_RETRY_MS);
    h.pipes[1]!.answer();
    h.pipes[1]!.emit('data', hello(4));
    expect(written(h.pipes[1]!)).toEqual(['{"mode":"theater","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":{"corner":"top-left"}}', ['CVB1', 2, 1, 6]]);
    await h.ov.stop();
  });

  it('a protocol-2 layer and one without a hello get nothing new either; a companion that never asks sends a protocol-4 layer the old control', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.panel.src);
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right' });
    h.board.push(frame(5));
    h.pipes[0]!.answer();
    h.panel.push(frame(1));
    expect(written(h.pipes[0]!)).toEqual([['CVO1', 2, 1, 1]]); // no hello: panel frames only, as 0.2.26
    h.pipes[0]!.emit('data', hello(2));
    expect(written(h.pipes[0]!).slice(1)).toEqual(['{"mode":"panel","stereo":"mono","panelPos":"low","theaterScale":1}']);
    await h.ov.stop();
    const g = setup();
    await g.ov.start(g.panel.src);
    g.pipes[0]!.answer();
    g.pipes[0]!.emit('data', hello(4));
    g.ov.setMode('hidden');
    expect(written(g.pipes[0]!)).toEqual([PLAIN('panel'), PLAIN('hidden')]);
    await g.ov.stop();
  });

  it('a place from match.json rides in the scoreboard object, live; without one the object is the corner alone', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.panel.src);
    h.ov.setMode('hidden');
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(4));
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', place: { offset: [0.5, 0.45, 1.2], widthM: 0.4 } });
    expect(written(h.pipes[0]!).at(-1)).toBe('{"mode":"hidden","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":{"corner":"top-right","offset":[0.5,0.45,1.2],"widthM":0.4}}');
    expect(h.log).toContain('vr-layer: mode hidden (mono, camera off, scoreboard top-right at 0.5, 0.45, 1.2 m, 0.4 m wide)');
    const n = written(h.pipes[0]!).length;
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', place: { offset: [0.5, 0.45, 1.2], widthM: 0.4 } });
    expect(written(h.pipes[0]!)).toHaveLength(n);
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', place: null });
    expect(written(h.pipes[0]!).at(-1)).toBe('{"mode":"hidden","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":{"corner":"top-right"}}');
    await h.ov.stop();
  });

  it('stop lets go of the scoreboard: unsubscribed, and the next start begins without one', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.panel.src);
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right' });
    expect(h.board.listeners()).toBe(1);
    await h.ov.stop();
    expect(h.board.listeners()).toBe(0);
    await h.ov.start(h.panel.src);
    h.pipes.at(-1)!.answer();
    h.pipes.at(-1)!.emit('data', hello(4));
    h.board.push(frame(9));
    expect(written(h.pipes.at(-1)!)).toEqual([PLAIN('panel')]);
    await h.ov.stop();
  });
});

/**
 * D8.12.3 (2026-11-21): the scoreboard fixed in the room. Pipe protocol 5 adds no message, only `anchor` and `place` in
 * the control's scoreboard object; a protocol-4 layer (0.7.0, loaded by a VPX started before the update) must get the
 * control it always got.
 */
describe('createVrLayerOverlay: the scoreboard fixed in the room (D8.12.3)', () => {
  const BOARD = (mode: string, board: string): string => `{"mode":"${mode}","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":${board}}`;
  /** A connected layer of `protocol` in hidden mode with a scoreboard page. */
  async function connected(protocol: number) {
    const h = setup();
    await h.ov.start(h.panel.src);
    h.ov.setMode('hidden');
    h.pipes[0]!.answer();
    h.pipes[0]!.emit('data', hello(protocol));
    return h;
  }

  it('a protocol-5 layer: `anchor: room` rides in the scoreboard object; `head` is byte for byte the D8.12 control; a change during a match is one control, no restart', async () => {
    vi.useFakeTimers();
    const h = await connected(5);
    expect(h.log).toContain('vr-layer: the layer speaks pipe protocol 5 (modes, theater, camera, scoreboard, scoreboard in the room)');
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', anchor: 'room' });
    expect(written(h.pipes[0]!).at(-1)).toBe(BOARD('hidden', '{"corner":"top-right","anchor":"room"}'));
    expect(h.log).toContain('vr-layer: scoreboard top-right, fixed in the room');
    expect(h.log).toContain('vr-layer: mode hidden (mono, camera off, scoreboard top-right, fixed in the room)');
    // The same again: nothing.
    const n = written(h.pipes[0]!).length;
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', anchor: 'room' });
    expect(written(h.pipes[0]!)).toHaveLength(n);
    // "Follows my head" on the Match tab, mid-match: one control, the one a 0.2.47 companion sends.
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', anchor: 'head' });
    expect(written(h.pipes[0]!).slice(n)).toEqual([BOARD('hidden', '{"corner":"top-right"}')]);
    expect(h.log).toContain('vr-layer: scoreboard on the head');
    // No anchor given (a caller from before D8.12.3) is the head too: nothing more is sent.
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right' });
    expect(written(h.pipes[0]!)).toHaveLength(n + 1);
    // And back to the room; the corner and the tuning knob keep their places in the object.
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-left', anchor: 'room', place: { offset: [0.7, 0.2, 1], widthM: 0.3 } });
    expect(written(h.pipes[0]!).at(-1)).toBe(BOARD('hidden', '{"corner":"top-left","anchor":"room","offset":[0.7,0.2,1],"widthM":0.3}'));
    // The lobby (no corner): no scoreboard object at all, whatever the anchor.
    h.ov.setScoreboard?.({ frames: h.board.src, corner: null, anchor: 'room' });
    expect(written(h.pipes[0]!).at(-1)).toBe(PLAIN('hidden'));
    await h.ov.stop();
  });

  it('"place it again": `place: true` on one control only, never deduplicated, never left on the next control', async () => {
    vi.useFakeTimers();
    const h = await connected(5);
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', anchor: 'room' });
    const n = written(h.pipes[0]!).length;
    expect(h.ov.placeScoreboard?.()).toBe('placed');
    expect(written(h.pipes[0]!).slice(n)).toEqual([BOARD('hidden', '{"corner":"top-right","anchor":"room","place":true}')]);
    expect(h.log).toContain('vr-layer: asked the layer to place the scoreboard again, where the head points');
    // Asked again with nothing else changed: sent again (a request, not a state).
    expect(h.ov.placeScoreboard?.()).toBe('placed');
    expect(written(h.pipes[0]!).slice(n)).toHaveLength(2);
    // The next control (the turn changes) does not carry it, and an unchanged state is still not re-sent.
    h.ov.setMode('theater');
    expect(written(h.pipes[0]!).at(-1)).toBe(BOARD('theater', '{"corner":"top-right","anchor":"room"}'));
    h.ov.setMode('theater');
    expect(written(h.pipes[0]!).slice(n)).toHaveLength(3);
    // The menu is on the panel: the request goes in panel mode too (the layer takes it while the panel hides the scoreboard).
    h.ov.setMode('panel');
    expect(h.ov.placeScoreboard?.()).toBe('placed');
    expect(written(h.pipes[0]!).at(-1)).toBe(BOARD('panel', '{"corner":"top-right","anchor":"room","place":true}'));
    // A session report asked afterwards is its own request, without the place.
    void h.ov.requestSession?.(1000);
    expect(written(h.pipes[0]!).at(-1)).toBe('{"mode":"panel","stereo":"mono","panelPos":"low","theaterScale":1,"camera":null,"scoreboard":{"corner":"top-right","anchor":"room"},"report":true}');
    vi.advanceTimersByTime(1000);
    await h.ov.stop();
  });

  it('nothing to place: on the head, in the lobby, or with no layer on the pipe; nothing is written', async () => {
    vi.useFakeTimers();
    const h = setup();
    await h.ov.start(h.panel.src);
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', anchor: 'room' });
    expect(h.ov.placeScoreboard?.()).toBe('not_connected'); // no pipe yet
    h.pipes[0]!.answer();
    expect(h.ov.placeScoreboard?.()).toBe('not_connected'); // connected, but the layer has not said its protocol
    h.pipes[0]!.emit('data', hello(5));
    const n = written(h.pipes[0]!).length;
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', anchor: 'head' });
    expect(h.ov.placeScoreboard?.()).toBe('not_in_room');
    h.ov.setScoreboard?.({ frames: h.board.src, corner: null, anchor: 'room' });
    expect(h.ov.placeScoreboard?.()).toBe('not_in_room');
    expect(written(h.pipes[0]!).slice(n).filter((w) => typeof w === 'string' && w.includes('place'))).toEqual([]);
    await h.ov.stop();
  });

  it('a protocol-4 layer (0.7.0): asked for the room, it gets byte for byte the D8.12 control and frames, said once; no place request; the room and the request reach the 0.8.0 layer after a VPX restart', async () => {
    vi.useFakeTimers();
    const h = await connected(4);
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', anchor: 'room' });
    h.board.push(frame(4));
    h.ov.setMode('theater');
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-left', anchor: 'room' });
    expect(written(h.pipes[0]!).slice(1)).toEqual([
      BOARD('hidden', '{"corner":"top-right"}'),
      ['CVB1', 2, 1, 4],
      BOARD('theater', '{"corner":"top-right"}'),
      BOARD('theater', '{"corner":"top-left"}'),
    ]);
    expect(h.log.filter((l) => l.includes('before the scoreboard in the room'))).toEqual([
      'vr-layer: the scoreboard is asked fixed in the room, but the layer in VPX speaks pipe protocol 4 (before the scoreboard in the room): it follows the head until VPX restarts with the new layer',
    ]);
    const n = written(h.pipes[0]!).length;
    expect(h.ov.placeScoreboard?.()).toBe('old_layer');
    expect(written(h.pipes[0]!)).toHaveLength(n);
    // VPX restarts with layer 0.8.0: the next connection gets the anchor (and the newest frame); the request works.
    h.pipes[0]!.hangUp();
    vi.advanceTimersByTime(CONNECT_RETRY_MS);
    h.pipes[1]!.answer();
    h.pipes[1]!.emit('data', hello(5));
    expect(written(h.pipes[1]!)).toEqual([BOARD('theater', '{"corner":"top-left","anchor":"room"}'), ['CVB1', 2, 1, 4]]);
    expect(h.ov.placeScoreboard?.()).toBe('placed');
    expect(written(h.pipes[1]!).at(-1)).toBe(BOARD('theater', '{"corner":"top-left","anchor":"room","place":true}'));
    await h.ov.stop();
  });

  it('a protocol-3 layer gets nothing of it, and a layer newer than this companion (a hello of 6) is spoken to as protocol 5', async () => {
    vi.useFakeTimers();
    const old = await connected(3);
    old.ov.setScoreboard?.({ frames: old.board.src, corner: 'top-right', anchor: 'room' });
    expect(written(old.pipes[0]!)).toEqual([PLAIN('hidden')]);
    expect(old.ov.placeScoreboard?.()).toBe('old_layer');
    await old.ov.stop();
    const newer = await connected(6);
    newer.ov.setScoreboard?.({ frames: newer.board.src, corner: 'top-right', anchor: 'room' });
    expect(written(newer.pipes[0]!).at(-1)).toBe(BOARD('hidden', '{"corner":"top-right","anchor":"room"}'));
    expect(newer.ov.placeScoreboard?.()).toBe('placed');
    await newer.ov.stop();
  });

  it('stop forgets the anchor: the next start is on the head until the match host says otherwise', async () => {
    vi.useFakeTimers();
    const h = await connected(5);
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right', anchor: 'room' });
    await h.ov.stop();
    await h.ov.start(h.panel.src);
    h.pipes.at(-1)!.answer();
    h.pipes.at(-1)!.emit('data', hello(5));
    h.ov.setScoreboard?.({ frames: h.board.src, corner: 'top-right' });
    expect(written(h.pipes.at(-1)!).at(-1)).toBe(BOARD('hidden', '{"corner":"top-right"}'));
    expect(h.ov.placeScoreboard?.()).toBe('not_in_room');
    await h.ov.stop();
  });
});
