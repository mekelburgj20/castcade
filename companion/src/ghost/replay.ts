/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §5.4): the main thread's side of the replay. It starts the worker
 * that serves the recorded turns to the watching VPX (`replay-worker.ts` → `replay-server.ts`), logs what it reports,
 * and is the `GhostReplay` the ghost player drives (`ghost/types.ts`): `startTurn`, `positionMs`, `onTurnEnded`,
 * `skip`, `close`.
 *
 * What it keeps to, as the tests' `FakeReplay` does:
 *
 * - One turn at a time: `startTurn` while a turn runs is refused.
 * - `onTurnEnded` fires once per started turn. At a `skip()` it fires inside the call, as the fake's does; the
 *   worker's own word that the turn ended is then not said a second time.
 * - `positionMs()` is read here, without asking the worker: both threads read one monotonic clock
 *   (`monotonicMs`), and the worker says where the turn's clock started. It is 0 until the worker has said so. A
 *   turn that follows on from the one before (`replay-scheduler.ts`) starts above 0, by the gap between the two.
 * - **A turn never sticks**, also when the worker is gone (it died, which is a bug, or its file could not be read
 *   any more): a turn that runs then ends here at its recorded length, and turns started after that run on this
 *   thread's clock with nothing sent to VPX: scoreboard and sound, no picture. A problem is reported once.
 *
 * The recording is named by a path (and, inside a package, an offset and a size): a reader cannot cross to a worker.
 */
import { Worker } from 'node:worker_threads';
import type { Clock, TimerHandle } from '../match/clock.js';
import type { TurnRange } from './castrec.js';
import type { TurnStart } from './replay-scheduler.js';
import { DEFAULT_END_HOLD_MS, replayClock, type ReplayCommand, type ReplayEvent, type ReplayReady, type ReplaySource, type ReplayWorkerData, type ReplayWorkerMessage } from './replay-server.js';
import type { GhostReplay } from './types.js';

export interface GhostReplayLog {
  info(line: string): void;
  warn(line: string): void;
}

export interface GhostReplayOptions {
  /** The recording: a `.castrec` file, or the package file with `game.castrec`'s offset and size in it. */
  source: ReplaySource;
  /** The turns as the manifest holds them (`GhostTurn` has `startUs` and `endUs`); `'keyframes'`: one per KEYFRAME. */
  turns: readonly TurnRange[] | 'keyframes';
  /** The loopback port to listen on; 0 or absent: any free one (`prepare()` says which). */
  port?: number;
  log?: GhostReplayLog;
  /** Every event of the server, after it was logged (the harness and the tests watch them). */
  onEvent?: (e: ReplayEvent) => void;
  endHoldMs?: number;
  catchUpLimitMs?: number;
  followOnMs?: number;
  /** The worker's entry; default the built `replay-worker.js` beside this module. Tests run the TypeScript through tsx. */
  workerUrl?: URL;
  execArgv?: string[];
  /** Extra `workerData` for a test's own worker entry. */
  workerData?: Record<string, unknown>;
  /** Test seam: the fast clock, here and in the worker (`replayClock`). */
  rate?: number;
}

/** What was sent since the replay started, summed over its turns (`TurnStats`). */
export interface ReplayTotals {
  /** Turns that ended, and of them the ones skipped. */
  turns: number;
  skipped: number;
  chunks: number;
  bytes: number;
  catchUpChunks: number;
  /** The worst send of any turn against its due time, in milliseconds; and the sends 20 ms late or more. */
  worstLateMs: number;
  lateSends: number;
  /** Watcher connections accepted. */
  watchers: number;
  problems: number;
}

export interface GhostReplayHost extends GhostReplay {
  /**
   * The slow part, before the match starts: the worker indexes the recording, checks its turns, reads turn 0 and
   * listens. Rejects (words for a person) when the recording cannot be replayed.
   */
  prepare(): Promise<ReplayReady>;
  /** The loopback port the fork is sent to, once `prepare()` resolved; else null. */
  port(): number | null;
  /** `startTurn`, with where the turn's clock stands; null: skipped before it started, or played here without the worker. */
  begin(index: number): Promise<TurnStart | null>;
  /** Whether a VPX is connected and was accepted as the watcher. */
  watching(): boolean;
  totals(): ReplayTotals;
  onEvent(cb: (e: ReplayEvent) => void): () => void;
  /** `close()`, resolved once the worker has ended. */
  closed(): Promise<void>;
}

interface Turn {
  serial: number;
  index: number;
  /** Where its clock started; null until the worker said so. */
  startMs: number | null;
  /** Set when the turn runs on this thread's clock (the worker is gone). */
  local: TimerHandle | null;
  isLocal: boolean;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A promise settled from outside. Settling it twice does nothing. */
function deferred<T>(): { promise: Promise<T>; resolve(v: T): void; reject(e: Error): void } {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: Error) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve: (v) => resolve(v), reject: (e) => reject(e) };
}

export function startGhostReplay(o: GhostReplayOptions): GhostReplayHost {
  const clock: Clock = replayClock(o.rate ?? 1);
  const endHoldMs = o.endHoldMs ?? DEFAULT_END_HOLD_MS;
  const listeners = new Set<(index: number) => void>();
  const eventListeners = new Set<(e: ReplayEvent) => void>();
  const starts = new Map<number, { resolve(v: TurnStart | null): void; reject(e: Error): void }>();
  const totals: ReplayTotals = { turns: 0, skipped: 0, chunks: 0, bytes: 0, catchUpChunks: 0, worstLateMs: 0, lateSends: 0, watchers: 0, problems: 0 };
  let worker: Worker | null = null;
  /** The worker is gone and was not asked to go. */
  let dead = false;
  let closed = false;
  let ready: ReplayReady | null = null;
  const prepared = deferred<ReplayReady>();
  // A caller that never asks is not an unhandled rejection.
  prepared.promise.catch(() => undefined);
  let turn: Turn | null = null;
  let serial = 0;
  let watcher: number | null = null;
  /** Resolved when the worker has ended, whatever ended it. */
  const gone = deferred<void>();

  const event = (e: ReplayEvent): void => {
    switch (e.type) {
      case 'listening':
        o.log?.info(`ghost replay: listening on 127.0.0.1:${e.port}`);
        break;
      case 'watcher':
        if (e.state === 'connected') {
          watcher = e.id;
          totals.watchers += 1;
          o.log?.info(`ghost replay: VPX connected to watch (connection ${e.id}, build ${e.build})`);
        } else {
          if (watcher === e.id) watcher = null;
          o.log?.info(`ghost replay: connection ${e.id} ended (${e.why}) after ${e.chunks} frames, ${e.bytes} bytes`);
        }
        break;
      case 'turnStarted':
        o.log?.info(`ghost replay: turn ${e.index} started (${(e.lengthMs / 1000).toFixed(1)} s${e.followsOn ? ', following on from the turn before' : ''}${e.watcher === null ? ', nothing watches yet' : ''})`);
        break;
      case 'turnEnded': {
        const s = e.stats;
        totals.turns += 1;
        if (e.how === 'skip') totals.skipped += 1;
        totals.chunks += s.chunks;
        totals.bytes += s.bytes;
        totals.catchUpChunks += s.catchUpChunks;
        totals.lateSends += s.lateSends;
        if (s.worstLateMs > totals.worstLateMs) totals.worstLateMs = s.worstLateMs;
        o.log?.info(`ghost replay: turn ${e.index} ${e.how === 'skip' ? 'skipped' : 'ended'}: ${s.chunks} frames sent (${s.bytes} bytes, ${s.catchUpChunks} to catch up), worst ${s.worstLateMs.toFixed(1)} ms late, mean ${s.meanLateMs.toFixed(1)} ms${s.lateSends > 0 ? `, ${s.lateSends} sent 20 ms late or more` : ''}`);
        break;
      }
      case 'problem':
        totals.problems += 1;
        o.log?.warn(`ghost replay: ${e.text}`);
        break;
      case 'note':
        o.log?.info(`ghost replay: ${e.text}`);
        break;
    }
    try {
      o.onEvent?.(e);
    } catch (err) {
      o.log?.warn(`ghost replay: a listener of its events failed: ${errText(err)}`);
    }
    for (const cb of [...eventListeners]) {
      try {
        cb(e);
      } catch (err) {
        o.log?.warn(`ghost replay: a listener of its events failed: ${errText(err)}`);
      }
    }
  };

  /** The turn that runs ended (the worker's word, or this thread's clock): said once. */
  const finish = (t: Turn): void => {
    if (turn !== t) return;
    turn = null;
    if (t.local !== null) clock.clearTimeout(t.local);
    for (const cb of [...listeners]) cb(t.index);
  };

  /** A turn on this thread's clock, nothing sent: what is left when the worker is gone. */
  const runLocal = (t: Turn, fromMs: number): void => {
    const range = ready?.turns[t.index];
    const lengthMs = range ? Math.max(0, (range.endUs - range.startUs) / 1000) : 0;
    t.isLocal = true;
    t.startMs = fromMs;
    t.local = clock.setTimeout(() => {
      t.local = null;
      finish(t);
    }, Math.max(0, fromMs + lengthMs + endHoldMs - clock.now()));
  };

  const onMessage = (m: ReplayWorkerMessage): void => {
    switch (m.type) {
      case 'ready': {
        const { type: _type, ...r } = m;
        ready = r;
        prepared.resolve(r);
        break;
      }
      case 'failed':
        o.log?.warn(`ghost replay: the recording cannot be replayed: ${m.text}`);
        prepared.reject(new Error(m.text));
        break;
      case 'started': {
        const s = starts.get(m.serial);
        starts.delete(m.serial);
        if (turn && turn.serial === m.serial && m.start) turn.startMs = m.start.startMs;
        s?.resolve(m.start);
        break;
      }
      case 'startFailed': {
        const s = starts.get(m.serial);
        starts.delete(m.serial);
        if (turn && turn.serial === m.serial) turn = null;
        s?.reject(new Error(m.text));
        break;
      }
      case 'ended':
        if (turn && turn.serial === m.serial) finish(turn);
        break;
      case 'closed':
        break;
      default:
        event(m);
    }
  };

  const onGone = (why: string): void => {
    if (worker === null) return;
    worker = null;
    watcher = null;
    if (closed) {
      gone.resolve();
      return;
    }
    dead = true;
    totals.problems += 1;
    o.log?.warn(`ghost replay: the worker stopped (${why}); the recorded turns go on without a picture in VPX`);
    prepared.reject(new Error(`the replay's worker stopped (${why})`));
    // Starts it never answered: the turn they asked for plays here.
    for (const [n, s] of [...starts]) {
      starts.delete(n);
      if (turn && turn.serial === n && !turn.isLocal) runLocal(turn, clock.now());
      s.resolve(null);
    }
    if (turn && !turn.isLocal) runLocal(turn, turn.startMs ?? clock.now());
    gone.resolve();
  };

  const spawn = (): void => {
    const data: ReplayWorkerData & Record<string, unknown> = {
      ...o.workerData,
      source: o.source,
      turns: o.turns === 'keyframes' ? 'keyframes' : o.turns.map((t) => ({ startUs: t.startUs, endUs: t.endUs })),
      ...(o.port !== undefined ? { port: o.port } : {}),
      endHoldMs,
      ...(o.catchUpLimitMs !== undefined ? { catchUpLimitMs: o.catchUpLimitMs } : {}),
      ...(o.followOnMs !== undefined ? { followOnMs: o.followOnMs } : {}),
      ...(o.rate !== undefined ? { rate: o.rate } : {}),
    };
    let w: Worker;
    try {
      w = new Worker(o.workerUrl ?? new URL('./replay-worker.js', import.meta.url), { workerData: data, execArgv: o.execArgv ?? [], name: 'castcade-ghost-replay' });
    } catch (e) {
      dead = true;
      totals.problems += 1;
      o.log?.warn(`ghost replay: could not start the worker (${errText(e)})`);
      prepared.reject(new Error(`the replay's worker could not be started (${errText(e)})`));
      gone.resolve();
      return;
    }
    worker = w;
    w.on('message', (m: ReplayWorkerMessage) => {
      if (w === worker) onMessage(m);
    });
    w.on('error', (e) => {
      if (w === worker) o.log?.warn(`ghost replay: the worker failed: ${errText(e)}`);
    });
    w.on('exit', (code) => {
      if (w === worker) onGone(`exit code ${code}`);
    });
  };

  spawn();

  const begin = (index: number): Promise<TurnStart | null> => {
    if (closed) return Promise.reject(new Error('the replay is closed'));
    if (turn) return Promise.reject(new Error(`turn ${turn.index} is still running`));
    const t: Turn = { serial: ++serial, index, startMs: null, local: null, isLocal: false };
    const w = worker;
    if (dead || !w) {
      if (!ready?.turns[index]) return Promise.reject(new Error(ready ? `the recording has no turn ${index}` : 'the replay never started'));
      turn = t;
      runLocal(t, clock.now());
      return Promise.resolve(null);
    }
    turn = t;
    return new Promise((resolve, reject) => {
      starts.set(t.serial, { resolve, reject });
      w.postMessage({ type: 'start', serial: t.serial, index } satisfies ReplayCommand);
    });
  };

  const close = (): Promise<void> => {
    if (closed) return gone.promise;
    closed = true;
    listeners.clear();
    if (turn && turn.local !== null) clock.clearTimeout(turn.local);
    turn = null;
    for (const s of starts.values()) s.resolve(null);
    starts.clear();
    prepared.reject(new Error('the replay is closed'));
    const w = worker;
    if (!w) {
      gone.resolve();
      return gone.promise;
    }
    w.postMessage({ type: 'close' } satisfies ReplayCommand);
    // It ends by itself once its listener and its file are closed; ended here if it has not within a second.
    const timer = setTimeout(() => void w.terminate(), 1_000);
    timer.unref();
    void gone.promise.then(() => clearTimeout(timer));
    return gone.promise;
  };

  return {
    prepare: () => prepared.promise,
    port: () => (closed || dead ? null : (ready?.port ?? null)),
    begin,
    startTurn: (index) => begin(index).then(() => undefined),
    positionMs: () => (turn && turn.startMs !== null ? Math.max(0, clock.now() - turn.startMs) : 0),
    onTurnEnded(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    skip() {
      const t = turn;
      if (!t) return;
      if (!t.isLocal) worker?.postMessage({ type: 'skip', serial: t.serial } satisfies ReplayCommand);
      finish(t);
    },
    watching: () => watcher !== null,
    totals: () => ({ ...totals }),
    onEvent(cb) {
      eventListeners.add(cb);
      return () => void eventListeners.delete(cb);
    },
    close: () => void close(),
    closed: close,
  };
}
