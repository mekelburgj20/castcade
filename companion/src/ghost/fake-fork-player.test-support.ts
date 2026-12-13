/**
 * Ghost match test support (WORK A19.3): a player's side of the fork's state stream in TypeScript, over real
 * loopback TCP, for the recorder's tests and later harnesses. It does what castcade-vpx `CastcadeStream.cpp` does
 * as far as a watcher can tell:
 *
 * - it accepts any number of watchers and sends each its HELLO when the connection is accepted (`PlayFrame`), or,
 *   with `holdMs`, only after holding it that long (the match role while the table shows another player's);
 * - it checks a watcher's HELLO as `CheckHello` does (version 1, role watch, the same part count and hash) and drops
 *   one that does not pass;
 * - it answers a good HELLO with one KEYFRAME carrying the frame counter as it stands (`PlayService`), then sends
 *   every FRAME to every accepted watcher; the counter moves only when a watcher gets the frame (`EmitFrame`);
 * - a watcher's BYE closes its connection; closing the table sends every watcher a BYE.
 *
 * A FRAME's and a KEYFRAME's payload begin as the real ones (`u64 stamp`, `u32 seq`); the rest is filler, which no
 * recorder reads. Stamps come from one clock that never goes back (`PhysicsStamp`). Nothing here is VPX.
 *
 * `keyframeInTick` is how the real builds were seen to time a KEYFRAME (ghost-record-harness, 2026-12-12, builds up
 * to castcade-df9d3bd): a watcher's HELLO is read on the render thread, so its KEYFRAME is made in the tick of the
 * FRAME that follows it and carries that FRAME's stamp, or, the stamp being read through two counters once for each
 * message, a stamp one microsecond after it (`keyframeAheadUs: 1`).
 */
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { deflateRawSync } from 'node:zlib';
import {
  buildHello,
  ByteWriter,
  FLAG_DEFLATED,
  frameMessage,
  HELLO_PHYSICS_STAMPS,
  inflatePayload,
  MessageSplitter,
  MSG_BYE,
  MSG_FRAME,
  MSG_HELLO,
  MSG_KEYFRAME,
  parseHello,
  ROLE_PLAY,
  ROLE_WATCH,
  STREAM_PROTOCOL,
  type StreamHello,
} from './stream-wire.js';

export interface FakeForkOptions {
  partCount?: number;
  /** 16 hex digits. */
  hash?: string;
  tableFile?: string;
  build?: string;
  /** The HELLO's features byte; null sends none, as a build from before the byte existed. Default: physics-clock stamps. */
  features?: number | null;
  /** The frame counter before the first watcher. */
  firstSeq?: number;
  /** The player's clock at the start, and how far it moves with each frame. */
  stampStart?: number;
  stampStepUs?: number;
  /** Filler bytes after the stamp and the counter. */
  frameBytes?: number;
  keyframeBytes?: number;
  /** Send KEYFRAMEs deflated (flag bit 0), as the fork does for a payload of 512 bytes or more. */
  deflateKeyframes?: boolean;
  /** Hold each new watcher this long before its HELLO; its own HELLO is not read meanwhile. */
  holdMs?: number;
  /** A KEYFRAME is made in the next tick, just before that tick's FRAME, with that FRAME's stamp (as the real fork). */
  keyframeInTick?: boolean;
  /** With `keyframeInTick`: the KEYFRAME's stamp is this much after the FRAME's that follows it (the real builds: 0 or 1). */
  keyframeAheadUs?: number;
}

/** One message this player sent. */
export interface FakeForkSent {
  /** The connection, counted from 0 in the order accepted. */
  conn: number;
  type: number;
  seq: number;
  stamp: number;
}

interface Watcher {
  id: number;
  socket: Socket;
  splitter: MessageSplitter;
  held: boolean;
  /** Its HELLO, read while it was held. */
  waiting: StreamHello | null;
  helloOk: boolean;
  /** Its HELLO passed; its KEYFRAME is made in the next tick (`keyframeInTick`). */
  keyDue: boolean;
  gone: boolean;
}

/** `payload` framed with flag bit 0: `u32 raw length` and a raw deflate stream. */
export function frameDeflated(type: number, payload: Uint8Array): Buffer {
  const body = deflateRawSync(payload);
  const out = Buffer.allocUnsafe(10 + body.length);
  out.writeUInt32LE(6 + body.length, 0);
  out[4] = type;
  out[5] = FLAG_DEFLATED;
  out.writeUInt32LE(payload.length, 6);
  body.copy(out, 10);
  return out;
}

/** A FRAME's or KEYFRAME's payload: the real first 12 bytes, then filler that does not deflate to nothing. */
export function statePayload(stamp: number, seq: number, fillerBytes: number): Buffer {
  const filler = Buffer.allocUnsafe(fillerBytes);
  for (let i = 0; i < fillerBytes; i++) filler[i] = (seq * 31 + i * 7 + (i >> 3)) & 0xff;
  return new ByteWriter().u64(stamp).u32(seq).raw(filler).bytes();
}

export class FakeForkPlayer {
  readonly partCount: number;
  readonly hash: string;
  readonly tableFile: string;
  readonly build: string;
  /** Everything sent, in order. */
  readonly sent: FakeForkSent[] = [];
  /** Every FRAME as framed, by its number: what a recording must hold byte for byte. */
  readonly frames = new Map<number, Buffer>();
  /** Every KEYFRAME as framed, in the order made. */
  readonly keyframes: Buffer[] = [];
  /** The HELLOs watchers sent, good or not. */
  readonly watcherHellos: StreamHello[] = [];
  /** Why watchers were dropped. */
  readonly refused: string[] = [];
  /** BYEs watchers sent. */
  byes = 0;
  /** How long each new watcher is held before its HELLO; may be changed at any time. */
  holdMs: number;
  /** The loopback port: the control line's `<streamPort>`. Still known after the player is gone. */
  readonly port: number;

  private readonly server: Server;
  private readonly watchers: Watcher[] = [];
  private readonly features: number | null;
  private readonly stampStepUs: number;
  private readonly frameBytes: number;
  private readonly keyframeBytes: number;
  private readonly deflateKeyframes: boolean;
  private readonly keyframeInTick: boolean;
  private readonly keyframeAheadUs: number;
  private counter: number;
  private clock: number;
  private timer: NodeJS.Timeout | null = null;
  private accepted = 0;

  private constructor(server: Server, opts: FakeForkOptions) {
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.partCount = opts.partCount ?? 1175;
    this.hash = opts.hash ?? '0123456789abcdef';
    this.tableFile = opts.tableFile ?? 'Fake Table (Test 2026).vpx';
    this.build = opts.build ?? '10.8.0.9999.castcade-fake';
    this.features = opts.features === undefined ? HELLO_PHYSICS_STAMPS : opts.features;
    this.counter = opts.firstSeq ?? 0;
    this.clock = opts.stampStart ?? 5_000_000_000;
    this.stampStepUs = opts.stampStepUs ?? 6_944;
    this.frameBytes = opts.frameBytes ?? 300;
    this.keyframeBytes = opts.keyframeBytes ?? 20_000;
    this.deflateKeyframes = opts.deflateKeyframes ?? false;
    this.keyframeInTick = opts.keyframeInTick ?? false;
    this.keyframeAheadUs = opts.keyframeAheadUs ?? 0;
    this.holdMs = opts.holdMs ?? 0;
    server.on('connection', (socket) => this.onConnection(socket));
  }

  /** A player listening on a free loopback port. */
  static listen(opts: FakeForkOptions = {}): Promise<FakeForkPlayer> {
    return new Promise((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(new FakeForkPlayer(server, opts)));
    });
  }


  /** The number of the last FRAME sent. */
  get seq(): number {
    return this.counter;
  }

  /** The player's clock now. */
  get stamp(): number {
    return this.clock;
  }

  /** Watchers whose HELLO was accepted and that are still connected. */
  get watching(): number {
    return this.watchers.filter((w) => w.helloOk && !w.gone).length;
  }

  /** Connections accepted so far, dropped ones included. */
  get connections(): number {
    return this.accepted;
  }

  /** The framed HELLO this player sends. */
  helloMessage(): Buffer {
    return frameMessage(MSG_HELLO, buildHello({ role: ROLE_PLAY, partCount: this.partCount, hash: this.hash, tableFile: this.tableFile, build: this.build, features: this.features }));
  }

  /** `n` frames: the clock moves, and when a watcher is there the counter does and each gets the FRAME. */
  tick(n = 1): void {
    for (let i = 0; i < n; i++) {
      this.clock += this.stampStepUs;
      for (const w of this.watchers) {
        if (!w.keyDue || w.gone) continue;
        w.keyDue = false;
        w.helloOk = true;
        this.sendKeyframe(w, this.clock + this.keyframeAheadUs);
      }
      const to = this.watchers.filter((w) => w.helloOk && !w.gone);
      if (to.length === 0) continue;
      const seq = ++this.counter;
      const bytes = frameMessage(MSG_FRAME, statePayload(this.clock, seq, this.frameBytes));
      this.frames.set(seq, bytes);
      for (const w of to) this.send(w, bytes, MSG_FRAME, seq, this.clock);
    }
  }

  /** `perTick` frames every `intervalMs` until `pause` (Windows timers are coarse: more than one a tick keeps a test short). */
  run(intervalMs = 5, perTick = 1): void {
    this.pause();
    this.timer = setInterval(() => this.tick(perTick), intervalMs);
  }

  pause(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Cut one watcher's connection with no BYE, as the fork does to one that fell 8 MiB behind. Default: the oldest still connected. */
  dropWatcher(conn?: number): void {
    const w = this.watchers.find((x) => !x.gone && (conn === undefined || x.id === conn));
    if (!w) return;
    w.gone = true;
    w.socket.destroy();
  }

  /** The player closed the table: a BYE to every watcher, then the listener closes. */
  async closeTable(): Promise<void> {
    this.pause();
    for (const w of this.watchers) {
      if (w.gone) continue;
      w.gone = true;
      if (w.helloOk) this.sent.push({ conn: w.id, type: MSG_BYE, seq: -1, stamp: -1 });
      w.socket.end(w.helloOk ? frameMessage(MSG_BYE) : undefined);
    }
    await this.closeServer();
  }

  /** VPX is gone with no goodbye: every connection cut, the port closed. */
  async kill(): Promise<void> {
    this.pause();
    for (const w of this.watchers) {
      w.gone = true;
      w.socket.destroy();
    }
    await this.closeServer();
  }

  private closeServer(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private send(w: Watcher, bytes: Buffer, type: number, seq: number, stamp: number): void {
    this.sent.push({ conn: w.id, type, seq, stamp });
    w.socket.write(bytes);
  }

  private onConnection(socket: Socket): void {
    socket.setNoDelay(true);
    const w: Watcher = { id: this.accepted++, socket, splitter: new MessageSplitter(), held: this.holdMs > 0, waiting: null, helloOk: false, keyDue: false, gone: false };
    this.watchers.push(w);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      w.gone = true;
    });
    socket.on('data', (chunk: Buffer) => {
      for (const m of w.splitter.push(chunk)) {
        if (w.gone) return;
        if (m.type === MSG_HELLO && !w.helloOk && !w.keyDue && w.waiting === null) {
          let hello: StreamHello | null;
          try {
            hello = parseHello(inflatePayload(m));
          } catch {
            hello = null;
          }
          if (hello === null) return this.refuse(w, 'malformed HELLO');
          this.watcherHellos.push(hello);
          if (w.held) w.waiting = hello;
          else this.serve(w, hello);
        } else if (m.type === MSG_BYE) {
          this.byes++;
          w.gone = true;
          socket.end();
        } else {
          return this.refuse(w, `unexpected message type ${m.type}`);
        }
      }
      if (w.splitter.error !== null && !w.gone) this.refuse(w, w.splitter.error);
    });
    if (!w.held) {
      socket.write(this.helloMessage());
      return;
    }
    setTimeout(() => {
      if (w.gone) return;
      w.held = false;
      socket.write(this.helloMessage());
      if (w.waiting !== null) this.serve(w, w.waiting);
    }, this.holdMs);
  }

  /** `CheckHello`, then the KEYFRAME with the counter as it stands. */
  private serve(w: Watcher, hello: StreamHello): void {
    if (hello.version !== STREAM_PROTOCOL) return this.refuse(w, `protocol version ${hello.version}`);
    if (hello.role !== ROLE_WATCH) return this.refuse(w, `role ${hello.role}`);
    if (hello.partCount !== this.partCount || hello.hash !== this.hash) return this.refuse(w, 'table mismatch');
    if (this.keyframeInTick) {
      w.keyDue = true;
      return;
    }
    w.helloOk = true;
    // A stamp of its own, between the last frame's and the next one's.
    this.clock += 1;
    this.sendKeyframe(w, this.clock);
  }

  /** One KEYFRAME with the counter as it stands. */
  private sendKeyframe(w: Watcher, stamp: number): void {
    const payload = statePayload(stamp, this.counter, this.keyframeBytes);
    const bytes = this.deflateKeyframes ? frameDeflated(MSG_KEYFRAME, payload) : frameMessage(MSG_KEYFRAME, payload);
    this.keyframes.push(bytes);
    this.send(w, bytes, MSG_KEYFRAME, this.counter, stamp);
  }

  private refuse(w: Watcher, why: string): void {
    this.refused.push(why);
    w.gone = true;
    w.socket.destroy();
  }
}
