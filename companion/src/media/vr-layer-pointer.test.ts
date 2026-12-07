/**
 * D8.10.3 (2026-12-04): the controller pointer on the layer's pipe (`createVrLayerOverlay.setPointer` / `onPointer`):
 * `pointer: true` on the control to a protocol-6 layer only, and the layer's `CVP1` messages read back. A file of its
 * own beside vr-layer.test.ts.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { PanelFrame, PanelFrameSource, VrPointerEvent } from './match-media-types.js';
import { createLayerReader, createVrLayerOverlay, parsePointer, VR_LAYER_POINTER_PROTOCOL, VR_LAYER_PROTOCOL, VR_LAYER_STICK_PROTOCOL, type Exec } from './vr-layer.js';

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
  destroy(): void {
    this.writable = false;
  }
  /** The controls written, as their JSON objects. */
  controls(): Array<Record<string, unknown>> {
    const all = Buffer.concat(this.chunks);
    const out: Array<Record<string, unknown>> = [];
    for (let at = 0; at < all.length; ) {
      const magic = all.toString('latin1', at, at + 4);
      if (magic === 'CVC1') {
        const n = all.readUInt32LE(at + 4);
        out.push(JSON.parse(all.toString('utf8', at + 8, at + 8 + n)) as Record<string, unknown>);
        at += 8 + n;
      } else at += 16 + all.readUInt32LE(at + 12);
    }
    return out;
  }
}

const hello = (v: number): Buffer => {
  const b = Buffer.alloc(8);
  b.write('CVH1', 0, 'latin1');
  b.writeUInt32LE(v, 4);
  return b;
};

/** One CVP1 message as the layer writes it (panel_pipe.cpp panelPipeSendMessage): magic, u32 length, JSON. */
const pointerMessage = (json: string): Buffer => {
  const body = Buffer.from(json, 'utf8');
  const head = Buffer.alloc(8);
  head.write('CVP1', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};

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
  const src: PanelFrameSource = { onFrame: (_cb: (f: PanelFrame) => void) => () => undefined };
  const events: VrPointerEvent[] = [];
  ov.onPointer!((e) => events.push(e));
  return { ov, pipes, log, src, events };
}

describe('createVrLayerOverlay: the controller pointer (D8.10.3)', () => {
  it('protocol 6 is the first with the pointer, 7 the first with the stick in the menu, and this side speaks 7', () => {
    expect(VR_LAYER_POINTER_PROTOCOL).toBe(6);
    expect(VR_LAYER_STICK_PROTOCOL).toBe(7);
    expect(VR_LAYER_PROTOCOL).toBe(7);
  });

  it('parsePointer: hover and click with u, v clamped to 0..1, leave, menu; anything else is null', () => {
    expect(parsePointer(Buffer.from('{"kind":"hover","u":0.25,"v":0.5}'))).toEqual({ kind: 'hover', u: 0.25, v: 0.5 });
    expect(parsePointer(Buffer.from('{"kind":"click","u":1.2,"v":-0.1}'))).toEqual({ kind: 'click', u: 1, v: 0 });
    expect(parsePointer(Buffer.from('{"kind":"leave"}'))).toEqual({ kind: 'leave' });
    expect(parsePointer(Buffer.from('{"kind":"menu"}'))).toEqual({ kind: 'menu' });
    expect(parsePointer(Buffer.from('{"kind":"click","u":"x","v":0.1}'))).toBeNull();
    // D8.10.6: the left stick in the open menu.
    for (const key of ['up', 'down', 'left', 'right', 'choose'] as const) expect(parsePointer(Buffer.from(`{"kind":"nav","key":"${key}"}`))).toEqual({ kind: 'nav', key });
    expect(parsePointer(Buffer.from('{"kind":"nav","key":"sideways"}'))).toBeNull();
    expect(parsePointer(Buffer.from('{"kind":"nav"}'))).toBeNull();
    expect(parsePointer(Buffer.from('{"kind":"wave"}'))).toBeNull();
    expect(parsePointer(Buffer.from('[1,2]'))).toBeNull();
    expect(parsePointer(Buffer.from('not json'))).toBeNull();
  });

  it('the reader cuts CVP1 out of the stream, whatever the chunking; a CVP1 that does not parse is skipped whole', () => {
    const r = createLayerReader();
    const a = pointerMessage('{"kind":"click","u":0.5,"v":0.25}');
    const b = pointerMessage('{"kind":"nope"}');
    const c = pointerMessage('{"kind":"leave"}');
    const all = Buffer.concat([a, b, c]);
    const out = [...r.push(all.subarray(0, 5)), ...r.push(all.subarray(5, a.length + 3)), ...r.push(all.subarray(a.length + 3))];
    expect(out).toEqual([
      { kind: 'pointer', event: { kind: 'click', u: 0.5, v: 0.25 } },
      { kind: 'bad', magic: 'CVP1', reason: 'the pointer message is not JSON with a known kind' },
      { kind: 'pointer', event: { kind: 'leave' } },
    ]);
  });

  it('a protocol-6 layer: `pointer: true` on the control only while on; its messages reach onPointer while on', async () => {
    const h = setup();
    await h.ov.start(h.src);
    const p = h.pipes[0]!;
    p.answer();
    p.emit('data', hello(6));
    expect(p.controls().at(-1)).not.toHaveProperty('pointer');
    h.ov.setPointer!(true);
    expect(p.controls().at(-1)).toMatchObject({ mode: 'panel', pointer: true });
    expect(h.log).toContain('vr-layer: controller pointer on');
    h.ov.setPointer!(true); // the same again: nothing written
    const n = p.controls().length;
    expect(p.controls()).toHaveLength(n);

    p.emit('data', Buffer.concat([pointerMessage('{"kind":"hover","u":0.1,"v":0.2}'), pointerMessage('{"kind":"click","u":0.1,"v":0.2}'), pointerMessage('{"kind":"menu"}')]));
    expect(h.events).toEqual([{ kind: 'hover', u: 0.1, v: 0.2 }, { kind: 'click', u: 0.1, v: 0.2 }, { kind: 'menu' }]);
    expect(h.log.some((l) => l.startsWith('vr-layer: the first controller click on the panel this connection'))).toBe(true);

    h.ov.setPointer!(false);
    expect(p.controls().at(-1)).not.toHaveProperty('pointer');
    // A message the layer sent before it read that control: not passed on.
    p.emit('data', pointerMessage('{"kind":"click","u":0.5,"v":0.5}'));
    expect(h.events).toHaveLength(3);
  });

  it('a protocol-5 layer (0.8.0) never gets the key: its controls are byte for byte what they were, and the log says why', async () => {
    const h = setup();
    h.ov.setPointer!(true);
    await h.ov.start(h.src);
    // start() begins clean: the pointer is asked again after it, as the match host does at every emit.
    h.ov.setPointer!(true);
    const p = h.pipes[0]!;
    p.answer();
    p.emit('data', hello(5));
    expect(p.controls().length).toBeGreaterThan(0);
    for (const c of p.controls()) expect(c).not.toHaveProperty('pointer');
    expect(h.log.some((l) => l.includes('speaks pipe protocol 5 (before the pointer)'))).toBe(true);
  });

  it('D8.10.6, a protocol-7 layer: `menu: true` only while the menu is open with the pointer on; its stick moves reach onPointer only then', async () => {
    const h = setup();
    await h.ov.start(h.src);
    const p = h.pipes[0]!;
    p.answer();
    p.emit('data', hello(7));
    // The menu open without the pointer: nothing to say (the stick is the menu's only with the pointer).
    h.ov.setMenuOpen!(true);
    expect(p.controls().at(-1)).not.toHaveProperty('menu');
    h.ov.setPointer!(true);
    expect(p.controls().at(-1)).toMatchObject({ pointer: true, menu: true });
    expect(h.log.some((l) => l.includes('controller pointer, menu open'))).toBe(true);
    p.emit('data', Buffer.concat([pointerMessage('{"kind":"nav","key":"down"}'), pointerMessage('{"kind":"nav","key":"choose"}')]));
    expect(h.events).toEqual([
      { kind: 'nav', key: 'down' },
      { kind: 'nav', key: 'choose' },
    ]);
    expect(h.log).toContain('vr-layer: the first move of the left stick in the menu this connection (down)');
    h.ov.setMenuOpen!(false);
    expect(p.controls().at(-1)).toMatchObject({ pointer: true });
    expect(p.controls().at(-1)).not.toHaveProperty('menu');
    expect(h.log).toContain("vr-layer: menu closed: the left stick is VPX's");
    // A move the layer sent before it read that control: not passed on.
    p.emit('data', pointerMessage('{"kind":"nav","key":"up"}'));
    expect(h.events).toHaveLength(2);
    // Stop forgets the open menu.
    h.ov.setMenuOpen!(true);
    await h.ov.stop();
    await h.ov.start(h.src);
    h.ov.setPointer!(true);
    const q = h.pipes.at(-1)!;
    q.answer();
    q.emit('data', hello(7));
    expect(q.controls().at(-1)).toMatchObject({ pointer: true });
    expect(q.controls().at(-1)).not.toHaveProperty('menu');
  });

  it("D8.10.6: a protocol-6 layer (0.9.x) never gets `menu`: the stick stays VPX's, the pointer as before", async () => {
    const h = setup();
    await h.ov.start(h.src);
    const p = h.pipes[0]!;
    p.answer();
    p.emit('data', hello(6));
    h.ov.setPointer!(true);
    h.ov.setMenuOpen!(true);
    expect(p.controls().length).toBeGreaterThan(0);
    for (const c of p.controls()) expect(c).not.toHaveProperty('menu');
    expect(p.controls().at(-1)).toMatchObject({ pointer: true });
  });

  it('stop forgets the pointer: the next match asks for it again', async () => {
    const h = setup();
    await h.ov.start(h.src);
    h.ov.setPointer!(true);
    await h.ov.stop();
    await h.ov.start(h.src);
    const p = h.pipes.at(-1)!;
    p.answer();
    p.emit('data', hello(6));
    for (const c of p.controls()) expect(c).not.toHaveProperty('pointer');
  });
});

describe("the page's word about the pointer on its menu (D8.10.3)", () => {
  it('menuPointOf: a hover, a choose, a − or a + with a line index and its words; anything else is null', async () => {
    const { menuPointOf } = await import('./panel-page.js');
    expect(menuPointOf({ kind: 'choose', index: 2, label: 'Start match' })).toEqual({ kind: 'choose', index: 2, label: 'Start match' });
    expect(menuPointOf({ kind: 'left', index: 0, label: 'Voice volume', extra: 1 })).toEqual({ kind: 'left', index: 0, label: 'Voice volume' });
    expect(menuPointOf({ kind: 'open' })).toEqual({ kind: 'open' });
    expect(menuPointOf({ kind: 'choose', index: -1, label: 'x' })).toBeNull();
    expect(menuPointOf({ kind: 'choose', index: 1.5, label: 'x' })).toBeNull();
    expect(menuPointOf({ kind: 'choose', index: 1 })).toBeNull();
    expect(menuPointOf({ kind: 'press', index: 1, label: 'x' })).toBeNull();
    expect(menuPointOf(null)).toBeNull();
    expect(menuPointOf('choose')).toBeNull();
  });
});
