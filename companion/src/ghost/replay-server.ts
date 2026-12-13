/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §5.4): the replay server. It is what a VPX fork in role `match`
 * connects to when it is told `watch 127.0.0.1:<port>` for the recorded player: a loopback listener that plays one
 * recorded turn at its recorded pace, so the fork shows it as it shows a live player; then the companion says `play`
 * and the fork puts its own game back.
 *
 * It runs alone on a worker thread (`replay-worker.ts`, hosted by `replay.ts`), so a busy or blocked main thread never
 * holds a frame back: the fork gives a watch up when no KEYFRAME comes within 4 s of the `watch`, and when a stream
 * it shows brings no frame for 3 s. `ReplayServer` is the whole of it and also runs in-process (the tests);
 * `serveReplay` is its life on a message port.
 *
 * - **The recording** comes through a `RandomAccessReader`: a `.castrec` file, or `game.castrec` where it lies inside
 *   a `.castghost` package. `prepare()` indexes it, checks every turn begins with a KEYFRAME, reads turn 0 and opens
 *   the listener: the slow part, done before the match starts. A turn is held whole in memory while it plays; the
 *   one after it is read meanwhile.
 * - **A connection**: the watcher's HELLO is read first (version 1, role watch, the recording's part count and hash;
 *   anything else is refused and closed, as a player's VPX refuses it). Then the scheduler decides what it is sent
 *   and when (`replay-scheduler.ts`: the HELLO once, the turn's KEYFRAME, the FRAMEs never early, a late watcher
 *   brought up to date). What the watcher sends after its HELLO is ignored and logged once; a BYE or a close ends
 *   that connection and nothing else; a new connection whose HELLO is accepted replaces the one before. TCP_NODELAY.
 *   No BYE is ever sent: the recorded player did not leave, their turn ended.
 * - **The turn's clock** runs whether or not anything is connected, and the turn ends at its recorded length (plus
 *   `endHoldMs`) or at `skip()`: a turn never sticks.
 * - **Timing.** A chunk is written at the first timer tick at or after its due time. Node's timers on Windows tick
 *   about every 15.6 ms unless the process has asked Windows for finer ones, so a send is up to that late; the
 *   watcher shows a frame 100 ms after it arrives, and measures the player's clock from the least-late arrivals, so
 *   this is not seen. Nothing here spins to do better. Every turn's end reports the worst and the mean lateness.
 *
 * Node built-ins only and no Electron.
 */
import { open, type FileHandle } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import type { MessagePort } from 'node:worker_threads';
import type { Clock } from '../match/clock.js';
import { fileReader, sliceReader, type RandomAccessReader } from './bytes.js';
import { CastrecError, CastrecTurnReader, indexCastrecFrom, type CastrecIndex, type CastrecInfo, type LoadedChunk, type LoadedTurn, type TurnRange } from './castrec.js';
import { ReplayScheduler, type ReplayItem, type TurnStart } from './replay-scheduler.js';
import { inflatePayload, MessageSplitter, MSG_BYE, MSG_HELLO, MSG_KEYFRAME, parseHello, ROLE_WATCH, STREAM_PROTOCOL, type WireMessage } from './stream-wire.js';
import type { GhostReplay } from './types.js';

/**
 * How long a turn is held after its last chunk's time before it ends: the fork's watch delay in a match
 * (`FORK_WATCH_DELAY_MS` in `launch/vpx-launch.ts`), so the watcher has shown the turn's last moments when the ghost's
 * BALL_END calls it back (design §5.4).
 */
export const DEFAULT_END_HOLD_MS = 100;
/** A connection that has not sent its HELLO after this long is closed. */
export const WATCHER_HELLO_WAIT_MS = 10_000;
/** Connections that have not said HELLO yet, at most: the oldest is closed for a new one. */
export const MAX_PENDING_WATCHERS = 4;
/** A watcher that has this much unread is not reading: it is dropped, as the fork's player drops one 8 MiB behind. */
export const DEFAULT_MAX_BACKLOG_BYTES = 32 * 1024 * 1024;
/** A send this late or later is counted (`TurnStats.lateSends`): the A19.2 gate's bound. */
export const LATE_SEND_MS = 20;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Milliseconds on the process's monotonic clock: the same number in every thread, so a position is the same in each. */
export const monotonicMs = (): number => Number(process.hrtime.bigint()) / 1e6;

/**
 * The replay's clock: the monotonic clock and Node's timers. `rate` above 1 is the tests' fast clock (time runs
 * that many times faster, timers that much shorter); production runs at 1.
 */
export function replayClock(rate = 1): Clock {
  return {
    now: () => monotonicMs() * rate,
    // Rounded up: a timer that fires before its time finds nothing due and costs a second tick.
    setTimeout: (fn, ms) => setTimeout(fn, Math.max(0, Math.ceil(ms / rate))),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
}

/** One turn per KEYFRAME of a recording: from it to the next one, or to the recording's last chunk. */
export function turnsOfKeyframes(index: CastrecIndex): TurnRange[] {
  const starts = index.chunks.filter((c) => c.type === MSG_KEYFRAME).map((c) => c.timeUs);
  return starts.map((startUs, i) => ({ startUs, endUs: starts[i + 1] ?? index.durationUs }));
}

/** What was sent in one turn, and how late against each chunk's due time. Catch-up chunks are not late sends. */
export interface TurnStats {
  /** KEYFRAMEs and FRAMEs written, catch-up included; and their bytes. */
  chunks: number;
  bytes: number;
  /** Chunks that were already due when their connection could first have them (a late watcher, a turn that follows on). */
  catchUpChunks: number;
  /** Of the chunks sent at their pace: the worst and the mean time between due and written, in milliseconds. */
  worstLateMs: number;
  meanLateMs: number;
  /** Paced chunks written `LATE_SEND_MS` or more after they were due. */
  lateSends: number;
}

/** What the server reports (the worker posts these to the main thread, which logs them). */
export type ReplayEvent =
  | { type: 'listening'; port: number }
  /** A watcher's HELLO was accepted: it is the connection sent to from here on. */
  | { type: 'watcher'; state: 'connected'; id: number; build: string; table: string }
  | { type: 'watcher'; state: 'disconnected'; id: number; why: string; chunks: number; bytes: number }
  | { type: 'turnStarted'; index: number; startMs: number; lengthMs: number; followsOn: boolean; watcher: number | null }
  | { type: 'turnEnded'; index: number; how: 'end' | 'skip'; stats: TurnStats; watcher: number | null }
  /** Something a person should hear of: a refused watcher, a recording that cannot be read. */
  | { type: 'problem'; text: string }
  | { type: 'note'; text: string };

/** What `prepare()` found. */
export interface ReplayReady {
  /** The loopback port the fork is sent to. */
  port: number;
  /** The turns the replay plays, in order: `startTurn(i)` plays `turns[i]`. */
  turns: TurnRange[];
  /** The recording's table identity and build (its header): what the preflight compares with the fork's `hello`. */
  info: CastrecInfo;
  durationUs: number;
  /** Why the recording's readable part ends before the file does (a recorder that crashed); null: it is whole. */
  problem: string | null;
}

export interface ReplayServerOptions {
  /** The recording: a `.castrec` file, or `game.castrec` inside a package (`sliceReader`). */
  source: RandomAccessReader;
  /** The turns as the package's manifest holds them (`GhostTurn`); `'keyframes'`: one turn per KEYFRAME in the file. */
  turns: readonly TurnRange[] | 'keyframes';
  /** The loopback port to listen on; 0 or absent: any free one. */
  port?: number;
  emit?: (e: ReplayEvent) => void;
  /** `replayClock()` unless a test brings its own. */
  clock?: Clock;
  endHoldMs?: number;
  catchUpLimitMs?: number;
  followOnMs?: number;
  maxBacklogBytes?: number;
  helloWaitMs?: number;
}

interface Watcher {
  id: number;
  socket: Socket;
  splitter: MessageSplitter;
  /** Its HELLO was read and accepted. */
  accepted: boolean;
  helloTimer: ReturnType<typeof setTimeout> | null;
  /** Messages after its HELLO that are not a BYE. */
  extra: number;
  chunks: number;
  bytes: number;
}

const noStats = (): TurnStats & { lateSum: number; paced: number } => ({ chunks: 0, bytes: 0, catchUpChunks: 0, worstLateMs: 0, meanLateMs: 0, lateSends: 0, lateSum: 0, paced: 0 });

export class ReplayServer implements GhostReplay {
  private readonly clock: Clock;
  private readonly emit: (e: ReplayEvent) => void;
  private readonly listeners = new Set<(index: number) => void>();
  private ready: Promise<ReplayReady> | null = null;
  private reader: CastrecTurnReader | null = null;
  private turns: TurnRange[] = [];
  private scheduler: ReplayScheduler<LoadedChunk> | null = null;
  private server: Server | null = null;
  private readonly watchers = new Map<number, Watcher>();
  /** The accepted connection: the one the scheduler sends to. */
  private current: Watcher | null = null;
  private nextWatcher = 0;
  /** Turns read and held, and reads on their way. */
  private readonly loaded = new Map<number, LoadedTurn>();
  private readonly loading = new Map<number, Promise<LoadedTurn>>();
  /** A `startTurn` whose turn is still being read. */
  private starting: { index: number; cancelled: boolean } | null = null;
  private stats = noStats();
  private isClosed = false;
  private closing: Promise<void> | null = null;

  constructor(private readonly o: ReplayServerOptions) {
    this.clock = o.clock ?? replayClock();
    this.emit = o.emit ?? (() => undefined);
  }

  /**
   * Index the recording, check its turns, read turn 0 and listen. Rejects with a `CastrecError` (words for a person)
   * for a file that is not a recording or a turn that has no KEYFRAME where it should start. Safe to call again.
   */
  prepare(): Promise<ReplayReady> {
    this.ready ??= this.doPrepare();
    return this.ready;
  }

  /** `GhostReplay`: begin turn `index`; resolves when its clock has started (or it was skipped while being read). */
  async startTurn(index: number): Promise<void> {
    await this.begin(index);
  }

  /** `startTurn`, with where the turn's clock stands; null: it was skipped before its bytes were read. */
  async begin(index: number): Promise<TurnStart | null> {
    if (this.isClosed) throw new Error('the replay is closed');
    const running = this.starting?.index ?? this.scheduler?.running() ?? null;
    if (running !== null) throw new Error(`turn ${running} is still running`);
    const mine = { index, cancelled: false };
    this.starting = mine;
    try {
      await this.prepare();
      if (!this.turns[index]) throw new Error(`the recording has no turn ${index}`);
      const t0 = this.clock.now();
      const turn = await this.load(index);
      const tookMs = this.clock.now() - t0;
      if (tookMs >= 50) this.emit({ type: 'note', text: `turn ${index} was not read ahead: reading it took ${Math.round(tookMs)} ms` });
      if (mine.cancelled || this.isClosed || !this.scheduler) return null;
      this.starting = null;
      const range = this.turns[index] as TurnRange;
      this.stats = noStats();
      const start = this.scheduler.startTurn({ index, startUs: range.startUs, endUs: range.endUs, chunks: turn.chunks });
      this.emit({ type: 'turnStarted', index, startMs: start.startMs, lengthMs: start.lengthMs, followsOn: start.followsOn, watcher: this.current?.id ?? null });
      // This turn and the next are held; the next is read while this one plays.
      for (const i of [...this.loaded.keys()]) if (i !== index && i !== index + 1) this.loaded.delete(i);
      if (this.turns[index + 1]) void this.load(index + 1).catch((e: unknown) => this.emit({ type: 'problem', text: `turn ${index + 1} could not be read ahead: ${errText(e)}` }));
      return start;
    } finally {
      if (this.starting === mine) this.starting = null;
    }
  }

  positionMs(): number {
    return this.scheduler ? this.scheduler.positionMs() : 0;
  }

  onTurnEnded(cb: (index: number) => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  skip(): void {
    const s = this.starting;
    if (s && !s.cancelled) {
      // Its bytes are still being read: it never plays, and it ended.
      s.cancelled = true;
      this.starting = null;
      this.stats = noStats();
      this.emit({ type: 'turnEnded', index: s.index, how: 'skip', stats: this.statsOut(), watcher: this.current?.id ?? null });
      this.tell(s.index);
      return;
    }
    this.scheduler?.skip();
  }

  /** The port once `prepare()` resolved; null before, and after `close()`. */
  port(): number | null {
    const a = this.server?.address();
    return a && typeof a === 'object' ? a.port : null;
  }

  /** End everything: the listener, the connection, the turn. Nothing is reported after this. */
  close(): void {
    void this.closed();
  }

  /** `close()`, resolved once the listener and every connection are gone. */
  closed(): Promise<void> {
    if (this.closing) return this.closing;
    this.isClosed = true;
    this.listeners.clear();
    this.scheduler?.close();
    if (this.starting) this.starting.cancelled = true;
    this.starting = null;
    for (const w of [...this.watchers.values()]) this.drop(w, 'the replay closed', true);
    this.loaded.clear();
    const server = this.server;
    this.server = null;
    this.closing = new Promise<void>((done) => {
      if (!server) return done();
      server.close(() => done());
    });
    return this.closing;
  }

  // --------------------------------------------------------------------------- the recording --

  private async doPrepare(): Promise<ReplayReady> {
    const index = await indexCastrecFrom(this.o.source);
    if (index.chunks.length === 0) throw new CastrecError(index.problem ?? 'The recording holds no messages.');
    const reader = new CastrecTurnReader(index, this.o.source);
    const turns = this.o.turns === 'keyframes' ? turnsOfKeyframes(index) : this.o.turns.map((t) => ({ startUs: t.startUs, endUs: t.endUs }));
    if (turns.length === 0) throw new CastrecError('The recording holds no turn: it has no full picture (keyframe) to start one from.');
    // Every turn must begin with a KEYFRAME (`select` throws the words for it): found now, not at that turn's grant.
    for (const t of turns) reader.select(t);
    this.reader = reader;
    this.turns = turns;
    const first = await this.load(0);
    if (this.isClosed) throw new Error('the replay is closed');
    this.scheduler = new ReplayScheduler<LoadedChunk>({
      clock: this.clock,
      hello: first.hello,
      send: (conn, items) => this.send(conn, items),
      onTurnEnded: (i, how) => this.turnEnded(i, how),
      onNote: (text) => this.emit({ type: 'note', text }),
      endHoldMs: this.o.endHoldMs ?? DEFAULT_END_HOLD_MS,
      ...(this.o.catchUpLimitMs !== undefined ? { catchUpLimitMs: this.o.catchUpLimitMs } : {}),
      ...(this.o.followOnMs !== undefined ? { followOnMs: this.o.followOnMs } : {}),
    });
    const port = await this.listen();
    this.emit({ type: 'listening', port });
    if (index.problem !== null) this.emit({ type: 'note', text: index.problem });
    const h = index.header;
    return { port, turns: turns.map((t) => ({ ...t })), info: { protocol: h.protocol, partCount: h.partCount, hash: h.hash, tableFile: h.tableFile, build: h.build }, durationUs: index.durationUs, problem: index.problem };
  }

  private load(index: number): Promise<LoadedTurn> {
    const held = this.loaded.get(index);
    if (held) return Promise.resolve(held);
    let p = this.loading.get(index);
    if (!p) {
      const reader = this.reader;
      const range = this.turns[index];
      if (!reader || !range) return Promise.reject(new Error(`the recording has no turn ${index}`));
      p = reader.load(range).then(
        (turn) => {
          this.loading.delete(index);
          if (!this.isClosed) this.loaded.set(index, turn);
          return turn;
        },
        (e: unknown) => {
          this.loading.delete(index);
          throw e;
        },
      );
      this.loading.set(index, p);
    }
    return p;
  }

  // ------------------------------------------------------------------------------- the turn --

  private send(conn: number, items: ReplayItem<LoadedChunk>[]): void {
    const w = this.watchers.get(conn);
    if (!w || w.socket.destroyed) return;
    const now = this.clock.now();
    const s = this.stats;
    w.socket.cork();
    for (const it of items) {
      w.socket.write(it.chunk.bytes);
      if (it.dueMs === null) continue; // the HELLO
      w.chunks += 1;
      w.bytes += it.chunk.bytes.length;
      s.chunks += 1;
      s.bytes += it.chunk.bytes.length;
      if (it.catchUp) {
        s.catchUpChunks += 1;
        continue;
      }
      const late = Math.max(0, now - it.dueMs);
      s.paced += 1;
      s.lateSum += late;
      if (late > s.worstLateMs) s.worstLateMs = late;
      if (late >= LATE_SEND_MS) s.lateSends += 1;
    }
    w.socket.uncork();
    const limit = this.o.maxBacklogBytes ?? DEFAULT_MAX_BACKLOG_BYTES;
    if (w.socket.writableLength > limit) {
      this.emit({ type: 'problem', text: `the watching VPX has ${Math.round(w.socket.writableLength / (1024 * 1024))} MiB of the replay unread: its connection is dropped` });
      this.drop(w, 'it stopped reading');
    }
  }

  private statsOut(): TurnStats {
    const s = this.stats;
    return { chunks: s.chunks, bytes: s.bytes, catchUpChunks: s.catchUpChunks, worstLateMs: s.worstLateMs, meanLateMs: s.paced > 0 ? s.lateSum / s.paced : 0, lateSends: s.lateSends };
  }

  private turnEnded(index: number, how: 'end' | 'skip'): void {
    this.emit({ type: 'turnEnded', index, how, stats: this.statsOut(), watcher: this.current?.id ?? null });
    this.tell(index);
  }

  private tell(index: number): void {
    for (const cb of [...this.listeners]) cb(index);
  }

  // ------------------------------------------------------------------------ the connections --

  private listen(): Promise<number> {
    return new Promise((done, fail) => {
      const server = createServer({ noDelay: true }, (socket) => this.onSocket(socket));
      server.once('error', fail);
      // Loopback only: nothing outside this PC connects, and Windows Firewall does not ask.
      server.listen(this.o.port ?? 0, '127.0.0.1', () => {
        server.off('error', fail);
        server.on('error', (e) => this.emit({ type: 'problem', text: `the replay's listener failed: ${e.message}` }));
        const a = server.address();
        if (this.isClosed || !a || typeof a !== 'object') {
          server.close();
          fail(new Error('the replay is closed'));
          return;
        }
        this.server = server;
        done(a.port);
      });
    });
  }

  private onSocket(socket: Socket): void {
    if (this.isClosed) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    const w: Watcher = { id: ++this.nextWatcher, socket, splitter: new MessageSplitter(), accepted: false, helloTimer: null, extra: 0, chunks: 0, bytes: 0 };
    const waiting = [...this.watchers.values()].filter((x) => !x.accepted);
    if (waiting.length >= MAX_PENDING_WATCHERS) this.drop(waiting[0] as Watcher, 'too many connections wait to say HELLO');
    this.watchers.set(w.id, w);
    w.helloTimer = setTimeout(() => this.drop(w, 'it sent no HELLO'), this.o.helloWaitMs ?? WATCHER_HELLO_WAIT_MS);
    w.helloTimer.unref();
    socket.on('data', (chunk: Buffer) => this.onData(w, chunk));
    socket.on('error', (e) => this.drop(w, `its connection failed (${e.message})`));
    socket.on('close', () => this.drop(w, 'it closed the connection'));
  }

  private onData(w: Watcher, chunk: Buffer): void {
    for (const m of w.splitter.push(chunk)) {
      if (!this.watchers.has(w.id)) return;
      if (!w.accepted) {
        const refusal = this.helloProblem(m);
        if (refusal !== null) {
          this.emit({ type: 'problem', text: `a connection to the replay was refused: ${refusal}` });
          this.drop(w, 'its HELLO was refused');
          return;
        }
        this.accept(w, m);
      } else if (m.type === MSG_BYE) {
        this.drop(w, 'it said goodbye');
        return;
      } else {
        w.extra += 1;
        if (w.extra === 1) this.emit({ type: 'note', text: `the watching VPX sent a message of type ${m.type} after its HELLO: ignored, as every one after it` });
      }
    }
    if (w.splitter.error !== null && this.watchers.has(w.id)) {
      this.emit({ type: 'problem', text: `the watching VPX sent bytes that are no message (${w.splitter.error}): its connection is closed` });
      this.drop(w, 'it sent bytes that are no message');
    }
  }

  /** Why a connection's first message is not the HELLO of a VPX that may watch this recording; null: it is. */
  private helloProblem(m: WireMessage): string | null {
    if (m.type !== MSG_HELLO) return `its first message has type ${m.type}, not HELLO`;
    let hello;
    try {
      hello = parseHello(inflatePayload(m));
    } catch (e) {
      return errText(e);
    }
    if (!hello) return 'its HELLO cannot be read';
    if (hello.version !== STREAM_PROTOCOL) return `it speaks version ${hello.version} of the stream, this replay version ${STREAM_PROTOCOL}`;
    if (hello.role !== ROLE_WATCH) return `it has role ${hello.role}, not a watcher's`;
    const h = (this.reader as CastrecTurnReader).index.header;
    if (hello.partCount !== h.partCount || hello.hash !== h.hash) return `its table '${hello.tableFile}' has ${hello.partCount} parts, hash ${hello.hash}; the recording is of '${h.tableFile}' with ${h.partCount} parts, hash ${h.hash}`;
    return null;
  }

  private accept(w: Watcher, m: WireMessage): void {
    w.accepted = true;
    if (w.helloTimer) clearTimeout(w.helloTimer);
    w.helloTimer = null;
    // One watcher at a time: the new one takes over (the fork connects again at a re-aim before its old close is read).
    const old = this.current;
    if (old && old !== w) this.drop(old, 'a new connection took its place');
    this.current = w;
    const hello = parseHello(inflatePayload(m));
    this.emit({ type: 'watcher', state: 'connected', id: w.id, build: hello?.build ?? '', table: hello?.tableFile ?? '' });
    this.scheduler?.connect(w.id);
  }

  private drop(w: Watcher, why: string, quiet = false): void {
    if (!this.watchers.delete(w.id)) return;
    if (w.helloTimer) clearTimeout(w.helloTimer);
    w.helloTimer = null;
    w.socket.destroy();
    if (this.current === w) {
      this.current = null;
      this.scheduler?.disconnect(w.id);
    }
    if (w.accepted && !quiet) this.emit({ type: 'watcher', state: 'disconnected', id: w.id, why, chunks: w.chunks, bytes: w.bytes });
  }
}

// ---------------------------------------------------------------------------------- the worker --

/** Where the recording lies: a `.castrec` file, or a member of a `.castghost` package (`PackageMember.offset`, `.bytes`). */
export interface ReplaySource {
  path: string;
  /** Where the recording starts in the file; 0 unless it is a member of a package. */
  offset?: number;
  /** Its size; to the file's end unless said. */
  bytes?: number;
}

/** `workerData` of the replay's worker thread. */
export interface ReplayWorkerData {
  source: ReplaySource;
  turns: TurnRange[] | 'keyframes';
  port?: number;
  endHoldMs?: number;
  catchUpLimitMs?: number;
  followOnMs?: number;
  /** Test seam: the fast clock (`replayClock`). */
  rate?: number;
}

/** What the main thread asks of the worker. `serial` names one `startTurn` call. */
export type ReplayCommand = { type: 'start'; serial: number; index: number } | { type: 'skip'; serial: number } | { type: 'close' };

/** What the worker posts: the server's events, and the answers to the commands. */
export type ReplayWorkerMessage =
  | ReplayEvent
  | ({ type: 'ready' } & ReplayReady)
  /** `prepare()` failed: the recording cannot be replayed. Nothing else follows. */
  | { type: 'failed'; text: string }
  /** That start's clock runs (`start`), or it was skipped while its bytes were read (`start` null). */
  | { type: 'started'; serial: number; index: number; start: TurnStart | null }
  | { type: 'startFailed'; serial: number; index: number; text: string }
  /** That start's turn ended: at its recorded end, or at a skip. */
  | { type: 'ended'; serial: number; index: number }
  | { type: 'closed' };

/** The replay on a message port: what `replay-worker.ts` runs. Opens the recording, prepares, then takes commands. */
export function serveReplay(port: Pick<MessagePort, 'postMessage' | 'on' | 'close'>, data: ReplayWorkerData): void {
  const post = (m: ReplayWorkerMessage): void => port.postMessage(m);
  let handle: FileHandle | null = null;
  /** The start whose turn is being read or runs. */
  let active: number | null = null;
  let closed = false;
  const boot = (async (): Promise<ReplayServer> => {
    handle = await open(data.source.path, 'r');
    const size = (await handle.stat()).size;
    const whole = fileReader(handle, size);
    const offset = data.source.offset ?? 0;
    const source = offset > 0 || data.source.bytes !== undefined ? sliceReader(whole, offset, data.source.bytes ?? size - offset) : whole;
    const server = new ReplayServer({
      source,
      turns: data.turns,
      emit: post,
      clock: replayClock(data.rate ?? 1),
      ...(data.port !== undefined ? { port: data.port } : {}),
      ...(data.endHoldMs !== undefined ? { endHoldMs: data.endHoldMs } : {}),
      ...(data.catchUpLimitMs !== undefined ? { catchUpLimitMs: data.catchUpLimitMs } : {}),
      ...(data.followOnMs !== undefined ? { followOnMs: data.followOnMs } : {}),
    });
    server.onTurnEnded((index) => {
      const serial = active;
      active = null;
      if (serial !== null) post({ type: 'ended', serial, index });
    });
    post({ type: 'ready', ...(await server.prepare()) });
    return server;
  })();
  boot.catch((e: unknown) => {
    if (!closed) post({ type: 'failed', text: errText(e) });
  });
  port.on('message', (m: ReplayCommand) => {
    if (m.type === 'start') {
      // One turn at a time (the main thread's side keeps to it): a second start never takes the running one's place.
      if (active !== null) {
        post({ type: 'startFailed', serial: m.serial, index: m.index, text: 'a turn is still running' });
        return;
      }
      active = m.serial;
      boot
        .then((server) => server.begin(m.index))
        .then(
          (start) => post({ type: 'started', serial: m.serial, index: m.index, start }),
          (e: unknown) => {
            if (active === m.serial) active = null;
            post({ type: 'startFailed', serial: m.serial, index: m.index, text: errText(e) });
          },
        );
    } else if (m.type === 'skip') {
      if (active === m.serial) void boot.then((server) => active === m.serial && server.skip()).catch(() => undefined);
    } else if (m.type === 'close' && !closed) {
      closed = true;
      void boot
        .then((server) => server.closed())
        .catch(() => undefined)
        .then(() => handle?.close())
        .catch(() => undefined)
        .then(() => {
          post({ type: 'closed' });
          port.close();
        });
    }
  });
}
