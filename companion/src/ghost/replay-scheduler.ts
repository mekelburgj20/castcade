/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §5.4): which chunk of a recorded turn goes to the watching VPX
 * when. The replay server (`replay-server.ts`) owns the socket and the file; this is the rule, on a `Clock`
 * (`match/clock.ts`; a `ManualClock` in the tests).
 *
 * A turn is its KEYFRAME and the FRAMEs after it, each with its chunk time in the recording. The turn's clock starts
 * when `startTurn` is called, whether or not anything watches, and a chunk is due at
 * `turn start + (chunk time − startUs)`. The rules:
 *
 * - **Never early.** A chunk is handed over at or after its due time, never before: the watcher shows a frame its
 *   delay (100 ms in a match) after the moment the player's clock says, and learns that clock from arrivals.
 * - **One HELLO per connection**, the first thing it gets, before any KEYFRAME (the fork drops a connection on a
 *   second one: castcade-vpx `CastcadeStream.cpp` `WatchService`).
 * - **A turn never sticks.** It ends at its recorded length (plus `endHoldMs`), or at `skip()`, with or without a
 *   watcher; `onTurnEnded` fires once per started turn.
 *
 * **A watcher that connects late, or connects again** (the fork was told `watch` a moment after the turn began: the
 * normal case, 40 to 60 ms; or its connection broke and it came back): it gets the HELLO, the turn's KEYFRAME and
 * every FRAME that is already due, at once, then the rest at their pace. Why this and nothing less:
 *
 * - A KEYFRAME is the table at the turn's START and a FRAME carries what the script did since the frame before (a
 *   lamp put, a reel, a DMD draw) as well as where the balls are. A frame left out is a lamp that stays wrong for the
 *   rest of the turn, so no frame may be skipped, and there is no later keyframe to start from.
 * - It does not mislead the watcher's clock. The fork places frames by `arrival − stamp`, taking the SMALLEST of the
 *   last 300 (`CastcadeTimeline.h` `AddOffsetSample`; cleared at a HELLO). Frames sent in one go arrive later than
 *   their stamps say, each by a different amount, the last one by nothing: every one of them gives a larger sample
 *   than the frames that follow at their pace, so the smallest is the true one from the first paced frame on.
 * - It shows the present moment at once. Frames whose time has passed are shown and their calls replayed in order in
 *   the watcher's next frame, and a timeline longer than 2 s jumps to its newest frame minus the delay (`Step`).
 *   That is what the fork does when a live player stalls and its frames come all at once.
 *
 * The cost grows with how late the watcher is (about 150 frames and 100 KB to 1 MB a second of recording, read and
 * replayed by VPX inside one frame). So past `catchUpLimitMs` (30 s) the watcher sits the turn out: it gets the
 * HELLO and nothing more until the next turn's KEYFRAME, the fork gives the watch up after 4 s
 * (`state failed timeout`) and the turn goes on as scoreboard and sound. Chunks sent this way are marked `catchUp`:
 * they are not late sends.
 *
 * **A second turn on a connection that is still open** (shoot-again: the fork was not called back) begins with its
 * KEYFRAME, no HELLO. When it is the turn that follows in the recording, and it is started within `followOnMs` of
 * the recorded end of the turn before, on the connection that got that whole turn, its clock **follows on**: it
 * starts at that recorded end, not at the call, so `positionMs()` begins at the gap and the chunks of the gap go out
 * at once. The stamps of the two turns are one clock that never stopped; sent with a gap in between, every frame of
 * the new turn would reach the watcher that much later than the offset it holds says, be shown the moment it
 * arrives for two seconds, and the picture would then stand still for the length of the gap while the offset is
 * measured again. Followed on, the watcher sees one stream without a seam. Any other second turn (a recording
 * played again, a skipped turn, a new connection) starts at the call.
 *
 * All of it is run against the real fork by `companion/scripts/ghost-replay-harness.mjs` (groups `late`, `reaim`,
 * `again`): a watch 10 s late took 1510 frames at once and said `state watching` 49 ms later with no starved frame;
 * the same turn sent again on an open connection (its stamps run back) is taken too, with a picture that stutters.
 *
 * Pure: no I/O, no timer but the `Clock`'s.
 */
import type { Clock, TimerHandle } from '../match/clock.js';
import { MSG_KEYFRAME } from './stream-wire.js';

/** How late a watcher may join a turn and still be brought up to the present: beyond it the turn goes on without 3D. */
export const DEFAULT_CATCH_UP_LIMIT_MS = 30_000;
/** The longest gap after a turn's recorded end over which the next turn's clock still follows on. */
export const DEFAULT_FOLLOW_ON_MS = 1_000;

/** What the scheduler needs of a chunk: when it was recorded and what it is. The replay's chunks also hold bytes. */
export interface ReplayChunk {
  /** Microseconds since the recording's first chunk. */
  timeUs: number;
  /** `MSG_KEYFRAME`, `MSG_FRAME` (the recording's HELLO is the scheduler's own, never part of a turn). */
  type: number;
}

/** One recorded turn, loaded: its place in the recording (`TurnRange`) and its chunks. */
export interface ReplayTurn<C extends ReplayChunk> {
  /** The ghost's own count of turns, from 0: what `onTurnEnded` reports. */
  index: number;
  /** Chunk time of the turn's KEYFRAME. */
  startUs: number;
  /** Chunk time at which the turn ended. */
  endUs: number;
  /** The KEYFRAME, then the FRAMEs, in order. */
  chunks: readonly C[];
}

/** One chunk handed to a connection. */
export interface ReplayItem<C extends ReplayChunk> {
  chunk: C;
  /** The clock time it was due; null for the HELLO. */
  dueMs: number | null;
  /** It was due before this connection could have had it (a late watcher, a turn that follows on): no late send. */
  catchUp: boolean;
}

export interface TurnStart {
  /** The clock time the turn's position counts from: the call, or the recorded end of the turn before (`followsOn`). */
  startMs: number;
  followsOn: boolean;
  /** The turn's recorded length, in milliseconds. */
  lengthMs: number;
}

export interface ReplaySchedulerOptions<C extends ReplayChunk> {
  clock: Clock;
  /** The recording's one HELLO: what every connection is sent first. */
  hello: C;
  /** Hand these to connection `conn`, in this order, now. */
  send(conn: number, items: ReplayItem<C>[]): void;
  /** Once per started turn: at its recorded end (plus `endHoldMs`), or at a skip. */
  onTurnEnded(index: number, how: 'end' | 'skip'): void;
  /** A line for the log (a watcher that sits a turn out). */
  onNote?(text: string): void;
  /**
   * How long after the last chunk's time a turn is held before it ends, so the watcher has shown the turn's last
   * moments before it is called back (design §5.4: the fork shows a frame its watch delay after it arrives). 0
   * unless said.
   */
  endHoldMs?: number;
  catchUpLimitMs?: number;
  followOnMs?: number;
}

interface Running<C extends ReplayChunk> {
  turn: ReplayTurn<C>;
  /** Which start this is: a turn played twice is two serials. */
  serial: number;
  startMs: number;
  /** When `startTurn` was called: what was due before it could not have been sent on time. */
  calledMs: number;
  lengthMs: number;
}

interface Connection {
  id: number;
  /** The start (`Running.serial`) this connection is being sent, and the next chunk of it; null: none yet. */
  serial: number | null;
  next: number;
  /** When it began that turn: what was due before is catch-up. */
  sinceMs: number;
  /** The start it came too late for. */
  satOut: number | null;
}

export class ReplayScheduler<C extends ReplayChunk> {
  private readonly clock: Clock;
  private readonly endHoldMs: number;
  private readonly catchUpLimitMs: number;
  private readonly followOnMs: number;
  private turn: Running<C> | null = null;
  private conn: Connection | null = null;
  /** The turn before ended at its recorded end: where, when that was due, and the connection that got all of it. */
  private last: { endUs: number; dueEndMs: number; conn: number | null } | null = null;
  private timer: TimerHandle | null = null;
  private armed = false;
  private serial = 0;
  private closed = false;

  constructor(private readonly o: ReplaySchedulerOptions<C>) {
    this.clock = o.clock;
    this.endHoldMs = Math.max(0, o.endHoldMs ?? 0);
    this.catchUpLimitMs = Math.max(0, o.catchUpLimitMs ?? DEFAULT_CATCH_UP_LIMIT_MS);
    this.followOnMs = Math.max(0, o.followOnMs ?? DEFAULT_FOLLOW_ON_MS);
  }

  /** The index of the turn that runs; null: none. */
  running(): number | null {
    return this.turn ? this.turn.turn.index : null;
  }

  /** Milliseconds into the turn that runs, on its clock; 0 when none runs. */
  positionMs(): number {
    return this.turn ? Math.max(0, this.clock.now() - this.turn.startMs) : 0;
  }

  /** The connection being sent to; null: none. */
  connection(): number | null {
    return this.conn ? this.conn.id : null;
  }

  /**
   * Begin a turn: its clock runs from here (or follows on from the turn before: the file's head). Throws when a
   * turn still runs, after `close`, and for a turn that does not begin with a KEYFRAME or runs backwards.
   */
  startTurn(turn: ReplayTurn<C>): TurnStart {
    if (this.closed) throw new Error('the replay is closed');
    if (this.turn) throw new Error(`turn ${this.turn.turn.index} is still running`);
    const first = turn.chunks[0];
    if (!first || first.type !== MSG_KEYFRAME) throw new Error(`turn ${turn.index} does not begin with a keyframe`);
    if (!(turn.endUs >= turn.startUs)) throw new Error(`turn ${turn.index} ends before it starts`);
    const now = this.clock.now();
    const last = this.last;
    this.last = null;
    const followsOn = last !== null && this.conn !== null && last.conn === this.conn.id && turn.startUs === last.endUs && now >= last.dueEndMs && now - last.dueEndMs <= this.followOnMs;
    const run: Running<C> = { turn, serial: ++this.serial, startMs: followsOn ? last.dueEndMs : now, calledMs: now, lengthMs: (turn.endUs - turn.startUs) / 1000 };
    this.turn = run;
    this.pump();
    return { startMs: run.startMs, followsOn, lengthMs: run.lengthMs };
  }

  /**
   * A watcher's connection is ready to be sent to (its own HELLO was read). It replaces the one before, which gets
   * nothing more; it is sent the HELLO now, and the running turn from its KEYFRAME (the file's head).
   */
  connect(conn: number): void {
    if (this.closed) return;
    this.conn = { id: conn, serial: null, next: 0, sinceMs: 0, satOut: null };
    this.o.send(conn, [{ chunk: this.o.hello, dueMs: null, catchUp: false }]);
    this.pump();
  }

  /** That connection is gone. The turn's clock runs on. */
  disconnect(conn: number): void {
    if (this.conn && this.conn.id === conn) this.conn = null;
  }

  /** End the turn that runs, now: nothing more of it is sent. */
  skip(): void {
    if (this.turn) this.finish('skip');
  }

  /** Stop: no send and no `onTurnEnded` after this. */
  close(): void {
    this.closed = true;
    this.disarm();
    this.turn = null;
    this.conn = null;
    this.last = null;
  }

  private dueMs(run: Running<C>, i: number): number {
    return run.startMs + Math.max(0, (run.turn.chunks[i] as C).timeUs - run.turn.startUs) / 1000;
  }

  /** Send what is due, end the turn when its time is up, and wake again for whichever comes next. */
  private pump(): void {
    const run = this.turn;
    if (!run || this.closed) return;
    this.disarm();
    const now = this.clock.now();
    const c = this.conn;
    const chunks = run.turn.chunks;
    if (c && c.serial !== run.serial && c.satOut !== run.serial) {
      // This connection begins the turn now: at its start, a little late, or (a new connection) anywhere in it.
      const lateMs = now - run.startMs;
      if (lateMs > this.catchUpLimitMs) {
        c.satOut = run.serial;
        this.o.onNote?.(`the watcher came ${(lateMs / 1000).toFixed(1)} s into turn ${run.turn.index}, past the ${(this.catchUpLimitMs / 1000).toFixed(0)} s it can be brought up to date over: it gets no picture until the next turn`);
      } else {
        c.serial = run.serial;
        c.next = 0;
        c.sinceMs = Math.max(now, run.calledMs);
      }
    }
    if (c && c.serial === run.serial && c.next < chunks.length) {
      const items: ReplayItem<C>[] = [];
      while (c.next < chunks.length) {
        const due = this.dueMs(run, c.next);
        if (due > now) break;
        items.push({ chunk: chunks[c.next] as C, dueMs: due, catchUp: due < c.sinceMs });
        c.next += 1;
      }
      if (items.length > 0) this.o.send(c.id, items);
      // `send` may have closed the replay or dropped the connection.
      if (this.turn !== run || this.closed) return;
    }
    const endAt = run.startMs + run.lengthMs + this.endHoldMs;
    if (now >= endAt) {
      this.finish('end');
      return;
    }
    const live = this.conn;
    const nextDue = live && live.serial === run.serial && live.next < chunks.length ? this.dueMs(run, live.next) : endAt;
    this.arm(Math.min(endAt, nextDue) - now);
  }

  private finish(how: 'end' | 'skip'): void {
    const run = this.turn;
    if (!run) return;
    this.turn = null;
    this.disarm();
    const c = this.conn;
    // Only a turn played to its end, to a connection that got every chunk of it, can be followed on.
    this.last = how === 'end' ? { endUs: run.turn.endUs, dueEndMs: run.startMs + run.lengthMs, conn: c && c.serial === run.serial && c.next >= run.turn.chunks.length ? c.id : null } : null;
    this.o.onTurnEnded(run.turn.index, how);
  }

  private arm(ms: number): void {
    this.armed = true;
    this.timer = this.clock.setTimeout(() => {
      this.armed = false;
      this.timer = null;
      this.pump();
    }, Math.max(0, ms));
  }

  private disarm(): void {
    if (!this.armed) return;
    this.clock.clearTimeout(this.timer);
    this.armed = false;
    this.timer = null;
  }
}
