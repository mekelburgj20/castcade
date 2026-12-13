/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §3.2): the main thread's side of the recorder. It starts the
 * worker that reads the player's stream into a `.castrec` (`recorder-worker.ts` → `recorder-io.ts` → the stitcher in
 * `recorder.ts`), one worker for one recording, and turns its messages into three things the rest of the companion
 * uses: `started`, `turnBoundary()` and `stop()`.
 *
 * A recording is never started again by this side: a worker that dies takes its recording with it (the file is left
 * as far as it was written, its header not completed; a reader takes such a file up to its last whole chunk), and
 * the recorder ends as failed.
 */
import { Worker } from 'node:worker_threads';
import type { GhostRecorderCommand, GhostRecorderWorkerData, GhostRecorderWorkerMessage, RecorderResult, RecorderStats } from './recorder-io.js';

export interface GhostRecorderOptions extends GhostRecorderWorkerData {
  /** The worker's entry; default the built `recorder-worker.js` beside this module. Tests run the TypeScript through tsx. */
  workerUrl?: URL;
  execArgv?: string[];
  /** How long `stop` waits for the worker to close the file before the recorder is taken for dead; default 5000. */
  stopTimeoutMs?: number;
}

/** The first KEYFRAME is in the file. */
export interface RecorderStarted {
  /** The wall clock (Unix ms) at chunk time 0: what the sound tracks are lined up with (design §3.4). */
  firstChunkWallMs: number;
  /** Chunk times are arrival times: the player's build does not stamp its frames with its physics clock. */
  usedArrivalTime: boolean;
  /** The player's (the fork's) build string, from its HELLO. */
  build: string;
}

/** A turn boundary that got no KEYFRAME. The message is for a person. */
export class RecorderBoundaryError extends Error {
  constructor(
    message: string,
    /** Only because the recording ended first (a stop, the table closed): nothing went wrong with the stream. */
    readonly cancelled: boolean,
  ) {
    super(message);
    this.name = 'RecorderBoundaryError';
  }
}

export interface GhostRecorder {
  /** Resolves when the first KEYFRAME is in the file (turn 0 starts at chunk time 0); rejects when the recording ends before that. */
  readonly started: Promise<RecorderStarted>;
  /**
   * A turn ended here: the next turn starts at the KEYFRAME this asks the table for. Resolves with that KEYFRAME's
   * chunk time once it is in the file; rejects with a `RecorderBoundaryError`. Boundaries are made one after the
   * other, in the order asked.
   */
  turnBoundary(): Promise<{ startUs: number }>;
  /** End the recording and close the file. Safe to call twice, and after the recording ended by itself. */
  stop(): Promise<RecorderResult>;
  /** Something a log should hold; the recording goes on. */
  onProblem(cb: (text: string) => void): () => void;
  /** About once a second while the file grows. */
  onStats(cb: (stats: RecorderStats) => void): () => void;
  /** The recording is over, however it ended (a stop included). Fires once. */
  onEnded(cb: (result: RecorderResult) => void): () => void;
}

/** The worker as the proxy sees it; a `MessagePort` in tests. */
export interface RecorderEndpoint {
  post(command: GhostRecorderCommand): void;
  onMessage(cb: (m: GhostRecorderWorkerMessage) => void): void;
  /** The other end is gone (the worker failed or exited). After `ended` it means nothing. */
  onGone(cb: (why: string) => void): void;
  /** The recording is over: let the other end go. */
  dispose(): void;
}

const DEFAULT_STOP_TIMEOUT_MS = 5_000;
/** How long a worker whose recording is over may take to exit before it is ended. */
const WORKER_EXIT_GRACE_MS = 3_000;
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The proxy over an endpoint that is already recording. */
export function attachGhostRecorder(endpoint: RecorderEndpoint, opts: { stopTimeoutMs?: number } = {}): GhostRecorder {
  let result: RecorderResult | null = null;
  let begun: RecorderStarted | null = null;
  let stats: RecorderStats = { bytes: 0, chunks: 0, frames: 0, durationUs: 0, maxGapUs: 0, maxArrivalGapMs: 0, heldBytes: 0 };
  const turns: { startUs: number }[] = [];
  let nextReq = 0;
  const boundaries = new Map<number, { resolve: (t: { startUs: number }) => void; reject: (err: RecorderBoundaryError) => void }>();
  const problemListeners = new Set<(text: string) => void>();
  const statsListeners = new Set<(stats: RecorderStats) => void>();
  const endedListeners = new Set<(result: RecorderResult) => void>();
  let stopping: Promise<RecorderResult> | null = null;
  let stopTimer: NodeJS.Timeout | null = null;
  let resolveStarted: (s: RecorderStarted) => void = () => undefined;
  let rejectStarted: (err: Error) => void = () => undefined;
  const started = new Promise<RecorderStarted>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  // Nobody may be waiting for it; its rejection is still theirs when they do.
  started.catch(() => undefined);
  let resolveEnded: (r: RecorderResult) => void = () => undefined;
  const ended = new Promise<RecorderResult>((resolve) => (resolveEnded = resolve));

  const finish = (r: RecorderResult): void => {
    if (result !== null) return;
    result = r;
    if (stopTimer) clearTimeout(stopTimer);
    if (begun === null) rejectStarted(new Error(r.reason ?? (r.how === 'bye' ? 'The table was closed before the recording began.' : 'The recording was stopped before it began.')));
    for (const b of boundaries.values()) b.reject(new RecorderBoundaryError(r.reason ?? 'The recording has ended.', r.how !== 'failed'));
    boundaries.clear();
    endpoint.dispose();
    resolveEnded(r);
    for (const cb of [...endedListeners]) cb(r);
  };

  /** The worker is gone with no `ended`: what is known of the recording, as failed. */
  const lost = (reason: string): RecorderResult => ({
    ...stats,
    how: 'failed',
    reason,
    turns: [...turns],
    repairs: 0,
    connectionsLost: 0,
    lostFrames: 0,
    seqBreaks: 0,
    timesHeld: 0,
    usedArrivalTime: begun?.usedArrivalTime ?? false,
    firstChunkWallMs: begun?.firstChunkWallMs ?? null,
  });

  endpoint.onMessage((m) => {
    if (result !== null) return;
    switch (m.type) {
      case 'started':
        begun = { firstChunkWallMs: m.firstChunkWallMs, usedArrivalTime: m.usedArrivalTime, build: m.build };
        turns.push({ startUs: 0 });
        resolveStarted(begun);
        break;
      case 'turn': {
        turns.push({ startUs: m.startUs });
        const b = boundaries.get(m.req);
        boundaries.delete(m.req);
        b?.resolve({ startUs: m.startUs });
        break;
      }
      case 'turn_failed': {
        const b = boundaries.get(m.req);
        boundaries.delete(m.req);
        b?.reject(new RecorderBoundaryError(m.reason, m.cancelled));
        break;
      }
      case 'problem':
        for (const cb of [...problemListeners]) cb(m.text);
        break;
      case 'stats':
        stats = m.stats;
        for (const cb of [...statsListeners]) cb(m.stats);
        break;
      case 'ended':
        finish(m.result);
        break;
    }
  });
  endpoint.onGone((why) => finish(lost(`The recorder stopped unexpectedly (${why}); the recording is not whole.`)));

  return {
    started,
    turnBoundary() {
      if (result !== null) return Promise.reject(new RecorderBoundaryError(result.reason ?? 'The recording has ended.', result.how !== 'failed'));
      const req = nextReq++;
      return new Promise((resolve, reject) => {
        boundaries.set(req, { resolve, reject });
        endpoint.post({ type: 'boundary', req });
      });
    },
    stop() {
      if (result !== null) return Promise.resolve(result);
      if (stopping === null) {
        stopping = ended;
        stopTimer = setTimeout(() => finish(lost('The recorder did not close the recording in time; the recording is not whole.')), opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
        endpoint.post({ type: 'stop' });
      }
      return stopping;
    },
    onProblem(cb) {
      problemListeners.add(cb);
      return () => problemListeners.delete(cb);
    },
    onStats(cb) {
      statsListeners.add(cb);
      return () => statsListeners.delete(cb);
    },
    onEnded(cb) {
      endedListeners.add(cb);
      return () => endedListeners.delete(cb);
    },
  };
}

/**
 * Start recording the table whose fork listens on `opts.port` into `opts.file`: a worker thread of its own, a
 * watcher connection to `127.0.0.1:<port>`, and from then on every message the table sends. The caller asks for a
 * turn boundary where a turn ends and stops the recorder when the game is over.
 */
export function startGhostRecorder(opts: GhostRecorderOptions): GhostRecorder {
  const { workerUrl, execArgv, stopTimeoutMs, ...data } = opts;
  let worker: Worker | null = null;
  let failure: string | null = null;
  try {
    worker = new Worker(workerUrl ?? new URL('./recorder-worker.js', import.meta.url), { workerData: data satisfies GhostRecorderWorkerData, execArgv: execArgv ?? [], name: 'castcade-ghost-recorder' });
  } catch (err) {
    failure = errText(err);
  }
  const w = worker;
  return attachGhostRecorder(
    {
      post: (command) => w?.postMessage(command),
      onMessage: (cb) => void w?.on('message', cb),
      onGone: (cb) => {
        if (!w) {
          // No worker at all: said after the caller has the recorder in hand.
          queueMicrotask(() => cb(`its thread could not be started: ${failure ?? 'unknown'}`));
          return;
        }
        w.on('error', (err) => cb(errText(err)));
        w.on('exit', (code) => cb(`its thread exited with code ${code}`));
      },
      // The worker ends by itself once its goodbyes to the table are sent (`recorder-worker.ts`); this is for one that does not.
      dispose: () => {
        if (w) setTimeout(() => void w.terminate(), WORKER_EXIT_GRACE_MS).unref();
      },
    },
    { stopTimeoutMs },
  );
}
