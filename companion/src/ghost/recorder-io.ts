/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §3.2): the recorder's I/O. It makes the watcher connections to
 * the player's own fork (loopback only), splits what arrives into messages, gives them to the stitcher
 * (`recorder.ts`) and does what the stitcher says: open and close connections, append chunks to the `.castrec`.
 *
 * It runs alone on a worker thread (`recorder-worker.ts`, hosted by `recorder-host.ts`): the fork drops a watcher
 * that is 8 MiB behind (castcade-vpx `CastcadeStream.cpp` 1956-1961, `CastcadeWire.cpp` 617), and a file write must
 * never wait on the main thread. One call records one game into one file, and is over when the recording is.
 *
 * What the fork is sent: a watcher's HELLO when a connection is made (version 1, role watch, the part count and hash
 * of the fork's control `hello`, the table's file name, a build string naming the companion, features 0) and a BYE
 * before a connection is closed. Nothing else: after its HELLO a watcher only reads.
 *
 * The file is created when the first KEYFRAME is here, with the player's HELLO in front of it, so a recording that
 * never got that far leaves no file. The header's table name is the caller's (UTF-8); the HELLO's own is in the PC's
 * ANSI code page (design §2). The header's build is the player's, from its HELLO.
 *
 * Node built-ins only and no Electron: it runs on a worker thread of the packaged app and, under vitest, in-process
 * over a `MessageChannel` or on a worker thread through tsx.
 */
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { CastrecWriter, FdCastrecSink } from './castrec.js';
import { StreamStitcher, type RecorderAction, type RecorderEnd } from './recorder.js';
import { buildHello, frameMessage, MessageSplitter, MSG_BYE, MSG_HELLO, ROLE_WATCH } from './stream-wire.js';

/** The recorder connects to the player's fork on this PC and nowhere else. */
const LOOPBACK = '127.0.0.1';
/** How often the stitcher's timeouts are looked at. */
const TICK_MS = 100;
/** How long a connection that was said goodbye to may take to close before it is cut. */
const CLOSE_GRACE_MS = 1_000;

/** What the worker is started with (`workerData`). */
export interface GhostRecorderWorkerData {
  /** The loopback port the fork's player side listens on (the control line's `<streamPort>`). */
  port: number;
  /** The table's part count and part-name hash (16 hex digits), from the control line. */
  partCount: number;
  hash: string;
  /** The table's file name, no folder: for the watcher's HELLO and the file's header. */
  tableFile: string;
  /** Names the companion in the watcher's HELLO (the fork logs it; it compares nothing). */
  companionBuild: string;
  /** The `.castrec` to write. Its folder is made when missing; a file already there is replaced. */
  file: string;
  /** The stitcher's limits (`recorder.ts`), for tests. */
  answerTimeoutMs?: number;
  tailTimeoutMs?: number;
  maxHeldBytes?: number;
  maxRepairs?: number;
  /** How often `stats` is posted while the recording grows; default 1000. */
  statsIntervalMs?: number;
}

/** How a recording stands, posted about once a second. */
export interface RecorderStats {
  /** The file so far: bytes, chunks, and of those the FRAMEs. */
  bytes: number;
  chunks: number;
  frames: number;
  /** The last chunk's time. */
  durationUs: number;
  /** The longest time between two chunks that follow each other, on the stream's own clock. */
  maxGapUs: number;
  /** The longest this side went without reading anything from the table (a stall of the table, or of this thread). */
  maxArrivalGapMs: number;
  /** Bytes held right now while two connections are joined. */
  heldBytes: number;
}

/** A recording at its end. The file is closed; when `chunks` is 0 there is none. */
export interface RecorderResult extends RecorderStats {
  how: RecorderEnd;
  /** Why it failed, for a person; null unless `how` is `failed`. */
  reason: string | null;
  /** Each turn's place in the file: the chunk time of its KEYFRAME, turn 0 first. */
  turns: { startUs: number }[];
  /** KEYFRAMEs in the middle of a turn: the connection was lost and made again. */
  repairs: number;
  connectionsLost: number;
  /** Frames the player sent that the file does not hold. */
  lostFrames: number;
  /** Frames whose number was not the one before plus 1 on their connection: the player's counter did not run as a join needs it to. */
  seqBreaks: number;
  /** Chunks whose own time was before the chunk ahead of them. */
  timesHeld: number;
  /** Chunk times are arrival times, not the player's stamps (its HELLO did not promise physics-clock stamps). */
  usedArrivalTime: boolean;
  /** The wall clock (Unix ms) when the first chunk was written: chunk time 0. Null when nothing was written. */
  firstChunkWallMs: number | null;
}

/** The main thread's requests to the worker. */
export type GhostRecorderCommand = { type: 'boundary'; req: number } | { type: 'stop' };

/** Everything the worker posts. */
export type GhostRecorderWorkerMessage =
  /** The first KEYFRAME is in the file. `build` is the player's own build string. */
  | { type: 'started'; firstChunkWallMs: number; usedArrivalTime: boolean; build: string }
  | { type: 'turn'; req: number; startUs: number }
  | { type: 'turn_failed'; req: number; reason: string; cancelled: boolean }
  | { type: 'problem'; text: string }
  | { type: 'stats'; stats: RecorderStats }
  /** The last message: the recording is over and the file is closed. */
  | { type: 'ended'; result: RecorderResult };

/** The part of a `MessagePort` the recorder uses. */
export interface RecorderPort {
  postMessage(message: GhostRecorderWorkerMessage): void;
  on(event: 'message', listener: (message: GhostRecorderCommand) => void): unknown;
}

interface Conn {
  socket: Socket;
  splitter: MessageSplitter;
  /** False once the stitcher wants nothing more of it. */
  wanted: boolean;
  /** A goodbye was sent, or the socket was cut. */
  closing: boolean;
  error: string | null;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const nowUs = (): number => Number(process.hrtime.bigint() / 1000n);

/** Record one game: the worker's whole job. `done` resolves with what was also posted as `ended`. */
export function runGhostRecorder(port: RecorderPort, data: GhostRecorderWorkerData): { done: Promise<RecorderResult> } {
  const post = (m: GhostRecorderWorkerMessage): void => port.postMessage(m);
  const toUs = (ms: number | undefined): number | undefined => (ms === undefined ? undefined : Math.round(ms * 1000));
  const stitcher = new StreamStitcher({
    partCount: data.partCount,
    hash: data.hash,
    answerTimeoutUs: toUs(data.answerTimeoutMs),
    tailTimeoutUs: toUs(data.tailTimeoutMs),
    maxHeldBytes: data.maxHeldBytes,
    maxRepairs: data.maxRepairs,
  });
  /** The watcher's HELLO; null when what the caller gave cannot make one (the recording then fails at once, below). */
  let watcherHello: Buffer | null = null;
  let badStart: string | null = null;
  try {
    watcherHello = frameMessage(MSG_HELLO, buildHello({ role: ROLE_WATCH, partCount: data.partCount, hash: data.hash, tableFile: data.tableFile, build: data.companionBuild, features: 0 }));
  } catch (err) {
    badStart = `The table's identity is not one a stream can be opened with (${errText(err)}).`;
  }
  // The fork's control line says port 0 when its table has no stream listener.
  if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) badStart = 'The table does not offer its stream on this PC (it named no port to read it from).';
  const conns = new Map<number, Conn>();
  let fd: number | null = null;
  let writer: CastrecWriter | null = null;
  let firstChunkWallMs: number | null = null;
  let usedArrivalTime = false;
  let playerBuild = '';
  /** The file could not be opened or written: no more chunks are tried, and the recording is failed. */
  let diskFailure: string | null = null;
  let failing = false;
  let result: RecorderResult | null = null;
  let lastDataUs: number | null = null;
  let maxArrivalGapUs = 0;
  let statsChunks = -1;
  let finish: (r: RecorderResult) => void = () => undefined;
  const done = new Promise<RecorderResult>((r) => (finish = r));

  const stats = (): RecorderStats => {
    const s = stitcher.stats();
    return {
      bytes: writer?.fileBytes ?? 0,
      chunks: writer?.chunks ?? 0,
      frames: s.frames,
      durationUs: writer?.durationUs ?? 0,
      maxGapUs: s.maxGapUs,
      maxArrivalGapMs: Math.round(maxArrivalGapUs / 1000),
      heldBytes: s.heldBytes,
    };
  };

  const openFile = (hello: { version: number; build: string }): void => {
    try {
      mkdirSync(dirname(data.file), { recursive: true });
      fd = openSync(data.file, 'w');
      writer = new CastrecWriter(
        new FdCastrecSink(fd),
        { protocol: hello.version, partCount: data.partCount, hash: data.hash, tableFile: data.tableFile, build: hello.build },
        { now: () => (firstChunkWallMs = Date.now()) },
      );
    } catch (err) {
      diskFailure = errText(err);
    }
  };

  const end = (how: RecorderEnd, reason: string | null): void => {
    if (result !== null) return;
    clearInterval(ticker);
    clearInterval(statsTimer);
    const w = writer;
    try {
      w?.close();
    } catch (err) {
      diskFailure ??= errText(err);
    }
    try {
      if (fd !== null) closeSync(fd);
    } catch {
      // A descriptor that does not close leaves the file as written.
    }
    fd = null;
    for (const c of conns.values()) hangUp(c);
    const s = stitcher.stats();
    result = {
      ...stats(),
      how,
      reason,
      turns: s.turns.map((startUs) => ({ startUs })),
      repairs: s.repairs,
      connectionsLost: s.connectionsLost,
      lostFrames: s.lostFrames,
      seqBreaks: s.seqBreaks,
      timesHeld: s.timesHeld + (w?.timesHeld ?? 0),
      usedArrivalTime: s.usedArrivalTime,
      firstChunkWallMs,
    };
    post({ type: 'ended', result });
    finish(result);
  };

  const apply = (actions: RecorderAction[]): void => {
    for (const a of actions) {
      switch (a.do) {
        case 'open':
          open(a.conn);
          break;
        case 'close': {
          const c = conns.get(a.conn);
          if (c) hangUp(c);
          break;
        }
        case 'hello':
          usedArrivalTime = a.usedArrivalTime;
          playerBuild = a.hello.build;
          openFile(a.hello);
          break;
        case 'chunk':
          if (diskFailure === null && writer !== null) {
            try {
              writer.write(a.timeUs, a.bytes);
            } catch (err) {
              diskFailure = errText(err);
            }
          }
          break;
        case 'started':
          if (diskFailure === null && firstChunkWallMs !== null) post({ type: 'started', firstChunkWallMs, usedArrivalTime, build: playerBuild });
          break;
        case 'turn':
          // A turn whose KEYFRAME did not reach the disk has no place in the file: the failure below says so.
          if (diskFailure === null) post({ type: 'turn', req: a.request, startUs: a.startUs });
          else post({ type: 'turn_failed', req: a.request, reason: 'The recording could not be written to the disk.', cancelled: false });
          break;
        case 'turn_failed':
          post({ type: 'turn_failed', req: a.request, reason: a.reason, cancelled: a.cancelled });
          break;
        case 'problem':
          post({ type: 'problem', text: a.text });
          break;
        case 'ended':
          end(a.how, a.reason);
          break;
      }
    }
    if (diskFailure !== null && !failing) {
      failing = true;
      apply(stitcher.fail(`The recording could not be written to the disk: ${diskFailure}.`, nowUs()));
    }
  };

  /** Say goodbye and close; nothing more of this connection is looked at. */
  const hangUp = (c: Conn): void => {
    c.wanted = false;
    if (c.closing || c.socket.destroyed) return;
    c.closing = true;
    if (c.socket.connecting) {
      c.socket.destroy();
      return;
    }
    c.socket.end(frameMessage(MSG_BYE));
    setTimeout(() => c.socket.destroy(), CLOSE_GRACE_MS).unref();
  };

  const open = (id: number): void => {
    const socket = connect({ host: LOOPBACK, port: data.port, noDelay: true });
    const c: Conn = { socket, splitter: new MessageSplitter(), wanted: true, closing: false, error: null };
    conns.set(id, c);
    socket.once('connect', () => {
      if (c.wanted && watcherHello !== null) socket.write(watcherHello);
    });
    socket.on('data', (chunk: Buffer) => {
      // A connection that is not wanted is still read to its end, so that the fork never finds it behind.
      if (!c.wanted) return;
      const at = nowUs();
      if (lastDataUs !== null) maxArrivalGapUs = Math.max(maxArrivalGapUs, at - lastDataUs);
      lastDataUs = at;
      for (const m of c.splitter.push(chunk)) {
        if (!c.wanted) return;
        apply(stitcher.message(id, m, nowUs()));
      }
      if (c.wanted && c.splitter.error !== null) {
        c.wanted = false;
        c.closing = true;
        socket.destroy();
        apply(stitcher.closed(id, `what the table sent is not a stream (${c.splitter.error})`, nowUs()));
      }
    });
    socket.on('error', (err) => {
      c.error = errText(err);
    });
    // However a connection ends (its end, an error, a connection that was never made), 'close' follows.
    socket.on('close', () => {
      if (conns.get(id) === c) conns.delete(id);
      if (!c.wanted) return;
      c.wanted = false;
      apply(stitcher.closed(id, c.error, nowUs()));
    });
  };

  const ticker = setInterval(() => apply(stitcher.tick(nowUs())), TICK_MS);
  const statsTimer = setInterval(() => {
    const s = stats();
    if (s.chunks === statsChunks) return;
    statsChunks = s.chunks;
    post({ type: 'stats', stats: s });
  }, data.statsIntervalMs ?? 1_000);

  port.on('message', (m: GhostRecorderCommand) => {
    if (m.type === 'boundary') apply(stitcher.turnBoundary(m.req, nowUs()));
    else if (m.type === 'stop') apply(stitcher.stop(nowUs()));
  });

  if (badStart !== null) apply(stitcher.fail(badStart, nowUs()));
  else apply(stitcher.start(nowUs()));
  return { done };
}
