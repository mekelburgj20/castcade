/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §3.2): the recorder's stitcher. The recorder is a watcher of the
 * player's own fork: it reads the state stream on a loopback connection and writes it into a `.castrec`. At every
 * turn boundary it opens a second connection, whose first message after the HELLO is a KEYFRAME built at that
 * moment, and joins the two so the file reads as one stream: `HELLO, KEYFRAME, FRAMEs…, KEYFRAME, FRAMEs…`, one
 * HELLO, a KEYFRAME where every turn starts, no frame missing and none twice.
 *
 * This file is the rule for that and nothing else: messages of the connections go in, already split
 * (`MessageSplitter`), and what to do comes out as a list of actions (open or close a connection, write a chunk, a
 * turn's place in the file). No socket, no file, no timer: the caller says what time it is with every call
 * (`recorder-io.ts` is the caller; the tests are another).
 *
 * **Why the join works** (castcade-vpx `src/castcade/CastcadeStream.cpp`). One frame counter serves every connection
 * (`m_frameSeq`, 821); `EmitFrame` adds 1 and sends the FRAME to every accepted watcher (1949-1957). A watcher's
 * KEYFRAME is built in `PlayService` (1765) with the counter as it stands, before that tick's `EmitFrame`: it
 * carries the `seq` S of the last FRAME already sent, and the next FRAME, S + 1, goes to the old connection and the
 * new one alike. So the file keeps the old connection's FRAMEs up to S, then the KEYFRAME, then the new connection's
 * FRAMEs. The two sockets are read in no fixed order: the old connection may still deliver frames up to S after the
 * KEYFRAME is here, and S + 1 … of both may be here before it. So while a new connection is being opened nothing of
 * the old one is written: its frames are held, and written or dropped once S is known.
 *
 * **Chunk times** are `stamp − the first KEYFRAME's stamp` (design §3.2). Every stamp of a session comes from one
 * place, `PhysicsStamp()` (1933-1941; a KEYFRAME's at 1647, a FRAME's at 1907 and 2008), whose `PlayStamp`
 * (`CastcadeTimeline.h` 79-100) never gives a stamp before the one it gave last: one clock across connections, a
 * KEYFRAME's stamp between those of the frames around it. **That is the fork's source, not yet a build**: none of
 * the builds run on 2026-12-12 has `PlayStamp` (the testers' `castcade-df9d3bd`, `9e78aef` and the handoff build; its
 * `CASTCADE_STREAM_PAUSECLOCK` is in none of the three exes; all three send the features bit). They stamp with the
 * physics clock read through two counters, once for each message: a KEYFRAME and the FRAME after it are made in one
 * tick and carry the same stamp to within a microsecond, and at one to five joins in thirteen that FRAME's stamp is
 * the microsecond before its KEYFRAME's. It is held, below, and `timesHeld` counts it: on those builds `timesHeld`
 * above 0 says nothing is wrong. A player whose HELLO has no features bit 0
 * (`HELLO_PHYSICS_STAMPS`; a build from before 2026-11-16) stamped a frame when it was sent, and what it stamped a
 * KEYFRAME with cannot be read in today's code: for such a player the chunk times are the times the messages
 * arrived here (`usedArrivalTime`). Either way a time never goes back: one that would is written as the time before
 * it and counted (`timesHeld`), as `CastrecWriter` would do, so that a turn's `startUs` is exactly its KEYFRAME's
 * chunk time.
 *
 * **Decisions at the edges.**
 * - A boundary asked for while another is being made is **queued**, not merged: it gets a connection and a KEYFRAME
 *   of its own once the one before it is placed, so no two turns share a KEYFRAME.
 * - The new connection does not give a KEYFRAME (it is refused, closes, says it is another table, or is silent past
 *   `answerTimeoutUs`; the fork holds a new watcher for up to 10 s while it shows another player's table, 1869-1893):
 *   the old connection stays, its held frames are written, the boundary **fails** (`turn_failed`) and the recording
 *   goes on. The stream then has no KEYFRAME where that turn starts; what follows from that is the caller's
 *   (`ghost-recording.ts` fails the ghost).
 * - The old connection dies while the new one is being opened: the new one takes over when its KEYFRAME comes; the
 *   frames between the old connection's last and S are lost and counted (`lostFrames`). The KEYFRAME is still the
 *   turn's start, and whole.
 * - The old connection does not deliver its frames up to S within `tailTimeoutUs` of the KEYFRAME: it is closed and
 *   treated as dead, as above.
 * - The new connection dies after its KEYFRAME came: the KEYFRAME is still used, and the stream goes on from the old
 *   connection, which was sent every frame too.
 * - The connection dies with no boundary in the making (the fork drops a watcher that is 8 MiB behind, 1956-1961):
 *   one new connection is opened; its KEYFRAME is a **repair**, not a turn boundary (a replay takes a KEYFRAME at any
 *   time), counted in `repairs`, with the frames lost before it in `lostFrames`. A boundary asked for meanwhile takes
 *   that KEYFRAME. If the new connection fails too the recording fails; so it does at the loss after `maxRepairs`.
 *   `lostFrames` counts frame numbers, and the fork's counter moves only while a watcher is connected (1949-1950):
 *   what the table did while the recorder was its only watcher and was away was never a frame. That time is not
 *   lost from the clock: the repair KEYFRAME's stamp is later by it, and it shows in `maxGapUs`.
 * - A BYE (the player closed the table) ends the recording and is never written. So does `stop`. Frames held at that
 *   moment are written first: they are the stream.
 * - Held bytes are bounded (`maxHeldBytes`): past the bound, whichever side is waited for is given up, as at its
 *   timeout.
 * - Frame numbers are a u32 that would wrap after 345 days at 144 frames a second; a wrap is not handled.
 *
 * Pure.
 */
import {
  HELLO_PHYSICS_STAMPS,
  inflatePayload,
  MSG_BYE,
  MSG_FRAME,
  MSG_HELLO,
  MSG_KEYFRAME,
  parseHello,
  peekStampSeq,
  ROLE_PLAY,
  STREAM_PROTOCOL,
  type StreamHello,
  type WireMessage,
} from './stream-wire.js';

/** How long a new connection may take to give its KEYFRAME. Above the 10 s the fork holds a watcher (`HOLD_MAX_USEC`). */
export const DEFAULT_ANSWER_TIMEOUT_US = 15_000_000;
/** How long the old connection may take to deliver its frames up to a KEYFRAME that is already here. */
export const DEFAULT_TAIL_TIMEOUT_US = 2_000_000;
/** The most bytes held while two connections are joined. A game streams 2 to 8 MB a minute; a KEYFRAME is the large part. */
export const DEFAULT_MAX_HELD_BYTES = 64 * 1024 * 1024;
/** Losses of the connection a recording survives. */
export const DEFAULT_MAX_REPAIRS = 3;
/** The longest recording a `.castrec` reader takes (`castrec.ts`: a chunk time beyond a week is damage). */
const MAX_RECORDING_US = 7 * 24 * 3600 * 1_000_000;

export interface StitcherOptions {
  /** The table's part count and part-name hash (16 hex digits), from the fork's control `hello`: what the player's HELLO must say. */
  partCount: number;
  hash: string;
  answerTimeoutUs?: number;
  tailTimeoutUs?: number;
  maxHeldBytes?: number;
  maxRepairs?: number;
}

/** How a recording ended: the caller stopped it, the player closed the table (BYE), or it could not go on. */
export type RecorderEnd = 'stopped' | 'bye' | 'failed';

/** What the caller is to do, in order. */
export type RecorderAction =
  /** Open a watcher connection to the player and feed what it sends under this number. */
  | { do: 'open'; conn: number }
  /** Close this connection (a BYE first is polite). Nothing more of it is wanted. */
  | { do: 'close'; conn: number }
  /** The player's HELLO, once, just before the first chunk: what the file's header is made of. */
  | { do: 'hello'; hello: StreamHello; usedArrivalTime: boolean }
  /** Append one chunk to the file: `bytes` is the framed message as it arrived. */
  | { do: 'chunk'; timeUs: number; bytes: Buffer }
  /** The first KEYFRAME is written: turn 0 starts at chunk time 0. */
  | { do: 'started' }
  /** The boundary asked for as `request` is in the file: its KEYFRAME's chunk time. */
  | { do: 'turn'; request: number; startUs: number }
  /** No KEYFRAME for `request`. `cancelled`: only because the recording ended first (a stop, the table closed). */
  | { do: 'turn_failed'; request: number; reason: string; cancelled: boolean }
  /** Something a log should hold, in plain words; the recording goes on. */
  | { do: 'problem'; text: string }
  /** The recording is over; nothing follows. `reason` is for a person when `how` is `failed`. */
  | { do: 'ended'; how: RecorderEnd; reason: string | null };

/** The stitcher's counts, at any time. */
export interface StitcherStats {
  /** Chunks written, the HELLO included. */
  chunks: number;
  frames: number;
  keyframes: number;
  /** The last chunk's time. */
  durationUs: number;
  /** The chunk time of each turn's KEYFRAME, turn 0 first. */
  turns: number[];
  /** KEYFRAMEs that are not a turn's start: the connection was lost and made again. */
  repairs: number;
  /** Times the connection frames were taken from was lost. */
  connectionsLost: number;
  /** Frames the player sent that the file does not hold (each loss ends at a KEYFRAME). Frames it never made while no watcher was connected are not in this number. */
  lostFrames: number;
  /** Chunks whose own time was before the chunk ahead of them and was written as that chunk's. */
  timesHeld: number;
  /** Frames whose number was not the one before plus 1 on their connection. */
  seqBreaks: number;
  /** The longest time between two chunks that follow each other. A replay that waits 3 s for a frame loses its watcher. */
  maxGapUs: number;
  /** Bytes held right now for a join. */
  heldBytes: number;
  /** Chunk times are arrival times: the player's HELLO did not promise physics-clock stamps. */
  usedArrivalTime: boolean;
}

/** A FRAME or KEYFRAME kept until its place in the file is known. */
interface Held {
  type: number;
  bytes: Buffer;
  seq: number;
  stamp: number;
  arrivalUs: number;
}

/** The connection the file's frames come from. `lastSeq`: the last frame it delivered (its KEYFRAME's `seq` before any). */
interface Current {
  id: number;
  lastSeq: number;
  alive: boolean;
}

/** A connection opened for a KEYFRAME, not yet part of the file. */
interface Incoming {
  id: number;
  /** False once it died with its KEYFRAME in hand (the KEYFRAME is still used). */
  alive: boolean;
  hello: boolean;
  keyframe: Held | null;
  /** Its frames after the KEYFRAME, held until the KEYFRAME is placed. */
  frames: Held[];
  deadlineUs: number;
}

const seconds = (us: number): string => String(Math.round(us / 100_000) / 10);
const megabytes = (bytes: number): string => String(Math.round(bytes / (1024 * 1024)));

export class StreamStitcher {
  private readonly partCount: number;
  private readonly hash: string;
  private readonly answerTimeoutUs: number;
  private readonly tailTimeoutUs: number;
  private readonly maxHeldBytes: number;
  private readonly maxRepairs: number;

  private phase: 'new' | 'running' | 'ended' = 'new';
  private now = 0;
  private out: RecorderAction[] = [];
  private nextConn = 0;
  private cur: Current | null = null;
  private inc: Incoming | null = null;
  /** The current connection's frames since `inc` was opened, in the order they came. */
  private heldCur: Held[] = [];
  private heldBytes = 0;
  /** Set while a KEYFRAME waits for the current connection's frames up to its `seq`. */
  private tailDeadlineUs: number | null = null;
  /** Boundary requests without a KEYFRAME yet, oldest first. The first is the one `inc` is for. */
  private readonly queue: number[] = [];
  private helloMsg: { hello: StreamHello; bytes: Buffer } | null = null;
  private started = false;
  private arrivalTime = false;
  /** The stamp (or arrival time) that is chunk time 0. */
  private origin: number | null = null;
  private lastUs = 0;
  private fatal: string | null = null;
  private seqBreakSaid = false;

  private chunks = 0;
  private frames = 0;
  private keyframes = 0;
  private readonly turns: number[] = [];
  private repairs = 0;
  private connectionsLost = 0;
  private lostFrames = 0;
  private timesHeld = 0;
  private seqBreaks = 0;
  private maxGapUs = 0;

  constructor(opts: StitcherOptions) {
    this.partCount = opts.partCount;
    this.hash = opts.hash.toLowerCase();
    this.answerTimeoutUs = opts.answerTimeoutUs ?? DEFAULT_ANSWER_TIMEOUT_US;
    this.tailTimeoutUs = opts.tailTimeoutUs ?? DEFAULT_TAIL_TIMEOUT_US;
    this.maxHeldBytes = opts.maxHeldBytes ?? DEFAULT_MAX_HELD_BYTES;
    this.maxRepairs = opts.maxRepairs ?? DEFAULT_MAX_REPAIRS;
  }

  get ended(): boolean {
    return this.phase === 'ended';
  }

  stats(): StitcherStats {
    return {
      chunks: this.chunks,
      frames: this.frames,
      keyframes: this.keyframes,
      durationUs: this.lastUs,
      turns: [...this.turns],
      repairs: this.repairs,
      connectionsLost: this.connectionsLost,
      lostFrames: this.lostFrames,
      timesHeld: this.timesHeld,
      seqBreaks: this.seqBreaks,
      maxGapUs: this.maxGapUs,
      heldBytes: this.heldBytes,
      usedArrivalTime: this.arrivalTime,
    };
  }

  // Every time is whole microseconds on one clock that never goes back (the caller's; not the wall clock).

  /** Begin: opens the first connection. */
  start(nowUs: number): RecorderAction[] {
    if (this.phase !== 'new') return [];
    this.phase = 'running';
    return this.run(nowUs, () => this.openIncoming());
  }

  /** One message of connection `conn`, as the splitter gave it. A connection that is not wanted any more is ignored. */
  message(conn: number, msg: WireMessage, nowUs: number): RecorderAction[] {
    return this.run(nowUs, () => {
      if (this.inc !== null && this.inc.alive && conn === this.inc.id) this.onIncoming(this.inc, msg);
      else if (this.cur !== null && this.cur.alive && conn === this.cur.id) this.onCurrent(this.cur, msg);
    });
  }

  /** Connection `conn` is gone: it could not be made, the other end closed it, or its bytes stopped being a stream (`reason`). */
  closed(conn: number, reason: string | null, nowUs: number): RecorderAction[] {
    return this.run(nowUs, () => {
      if (this.inc !== null && this.inc.alive && conn === this.inc.id) this.incomingFailed(reason ?? 'the table closed the new connection', false);
      else if (this.cur !== null && this.cur.alive && conn === this.cur.id) this.currentLost(reason ?? 'the table closed it', false);
    });
  }

  /**
   * A turn boundary now: the next turn starts at the next KEYFRAME. `request` is the caller's own number for it and
   * comes back in `turn` or `turn_failed`. Asked before the first KEYFRAME, or while another boundary is being made,
   * it waits its turn.
   */
  turnBoundary(request: number, nowUs: number): RecorderAction[] {
    if (this.phase === 'ended') return [{ do: 'turn_failed', request, reason: 'The recording has ended.', cancelled: true }];
    this.queue.push(request);
    if (this.phase === 'new') return [];
    return this.run(nowUs, () => this.advance());
  }

  /** Time passed: the two timeouts. Call it a few times a second. */
  tick(nowUs: number): RecorderAction[] {
    return this.run(nowUs, () => {
      const inc = this.inc;
      if (inc !== null && inc.alive && inc.keyframe === null && nowUs >= inc.deadlineUs) {
        this.incomingFailed(`the table did not answer a new connection within ${seconds(this.answerTimeoutUs)} s`, true);
      }
      if (this.tailDeadlineUs !== null && nowUs >= this.tailDeadlineUs) {
        this.giveUpTail(`it did not deliver its last frames within ${seconds(this.tailTimeoutUs)} s`);
      }
    });
  }

  /** End the recording: held frames are written, every connection is closed. */
  stop(nowUs: number): RecorderAction[] {
    if (this.phase === 'ended') return [];
    this.phase = 'running';
    return this.run(nowUs, () => this.end('stopped', null));
  }

  /** End the recording because the caller cannot go on (the file cannot be written). */
  fail(reason: string, nowUs: number): RecorderAction[] {
    if (this.phase === 'ended') return [];
    this.phase = 'running';
    return this.run(nowUs, () => this.end('failed', reason));
  }

  // ------------------------------------------------------------------------------ internals --

  private run(nowUs: number, body: () => void): RecorderAction[] {
    if (this.phase !== 'running') return [];
    this.now = nowUs;
    this.out = [];
    body();
    if (this.fatal !== null && this.phase === 'running') this.end('failed', this.fatal);
    const out = this.out;
    this.out = [];
    return out;
  }

  private problem(text: string): void {
    this.out.push({ do: 'problem', text });
  }

  private openIncoming(): void {
    const id = this.nextConn++;
    this.inc = { id, alive: true, hello: false, keyframe: null, frames: [], deadlineUs: this.now + this.answerTimeoutUs };
    this.out.push({ do: 'open', conn: id });
  }

  /** Open what is needed next: a connection to take over from a dead one, or one for the oldest boundary waiting. */
  private advance(): void {
    if (this.phase !== 'running' || this.inc !== null || this.cur === null) return;
    if (!this.cur.alive || this.queue.length > 0) this.openIncoming();
  }

  /** Why a HELLO is not the player this recording is of; null when it is. */
  private helloProblem(msg: WireMessage): { hello: StreamHello } | { problem: string } {
    let hello: StreamHello | null;
    try {
      hello = parseHello(inflatePayload(msg));
    } catch {
      hello = null;
    }
    if (hello === null) return { problem: 'what the table sent first is not a greeting this version of Castcade can read' };
    if (hello.version !== STREAM_PROTOCOL) return { problem: `the table speaks version ${hello.version} of the stream and this version of Castcade records version ${STREAM_PROTOCOL}` };
    if (hello.role !== ROLE_PLAY) return { problem: 'the other end is not a table that is being played' };
    if (hello.partCount !== this.partCount || hello.hash !== this.hash) {
      return { problem: `the table that answered is another table than the one being recorded (it has ${hello.partCount} parts, the one being recorded ${this.partCount})` };
    }
    return { hello };
  }

  private held(msg: WireMessage): Held | null {
    const at = peekStampSeq(msg);
    return at === null ? null : { type: msg.type, bytes: msg.bytes, seq: at.seq, stamp: at.stamp, arrivalUs: this.now };
  }

  private noteSeq(expected: number, got: number): void {
    if (got === expected) return;
    this.seqBreaks++;
    if (this.seqBreakSaid) return;
    this.seqBreakSaid = true;
    this.problem(`A frame came out of order (number ${got} where ${expected} was due); further ones are only counted.`);
  }

  private onIncoming(inc: Incoming, msg: WireMessage): void {
    switch (msg.type) {
      case MSG_HELLO: {
        if (inc.hello) return this.incomingFailed('the table sent a second greeting on one connection', true);
        const read = this.helloProblem(msg);
        const first = this.helloMsg;
        if ('problem' in read) {
          // The first connection's HELLO decides the whole recording: another table will not become this one.
          if (first === null) {
            this.out.push({ do: 'close', conn: inc.id });
            inc.alive = false;
            this.inc = null;
            return this.end('failed', `The table's stream cannot be recorded: ${read.problem}.`);
          }
          return this.incomingFailed(read.problem, true);
        }
        const physics = ((read.hello.features ?? 0) & HELLO_PHYSICS_STAMPS) !== 0;
        if (first === null) {
          this.helloMsg = { hello: read.hello, bytes: msg.bytes };
          this.arrivalTime = !physics;
        } else if (physics === this.arrivalTime) {
          return this.incomingFailed('the table changed how it times its frames in the middle of the game', true);
        }
        inc.hello = true;
        return;
      }
      case MSG_KEYFRAME: {
        if (!inc.hello) return this.incomingFailed('the table sent a full picture before its greeting', true);
        if (inc.keyframe !== null) return this.incomingFailed('the table sent two full pictures on a new connection', true);
        const key = this.held(msg);
        if (key === null) return this.incomingFailed('the full picture the table sent cannot be read', true);
        inc.keyframe = key;
        this.heldBytes += key.bytes.length;
        this.settle();
        this.checkHeld();
        return;
      }
      case MSG_FRAME: {
        if (inc.keyframe === null) return this.incomingFailed('the table sent a frame before a full picture', true);
        const frame = this.held(msg);
        if (frame === null) return this.incomingFailed('a frame the table sent cannot be read', true);
        const before = inc.frames[inc.frames.length - 1] ?? inc.keyframe;
        this.noteSeq(before.seq + 1, frame.seq);
        inc.frames.push(frame);
        this.heldBytes += frame.bytes.length;
        this.checkHeld();
        return;
      }
      case MSG_BYE:
        return this.end('bye', null);
      default:
        return this.incomingFailed(`the table sent a message of a kind (${msg.type}) this version does not know`, true);
    }
  }

  private onCurrent(cur: Current, msg: WireMessage): void {
    switch (msg.type) {
      case MSG_FRAME: {
        const frame = this.held(msg);
        if (frame === null) return this.currentLost('a frame it sent cannot be read', true);
        this.noteSeq(cur.lastSeq + 1, frame.seq);
        cur.lastSeq = frame.seq;
        if (this.inc === null) {
          this.write(frame);
          return;
        }
        // A new connection is being opened: where this frame goes, or whether it goes at all, is known with its KEYFRAME.
        this.heldCur.push(frame);
        this.heldBytes += frame.bytes.length;
        this.settle();
        this.checkHeld();
        return;
      }
      case MSG_BYE:
        return this.end('bye', null);
      case MSG_HELLO:
        return this.currentLost('it sent a second greeting', true);
      case MSG_KEYFRAME:
        // The fork gives a connection one KEYFRAME. A second one has no place this side can be sure of.
        return this.currentLost('it sent a second full picture', true);
      default:
        return this.currentLost(`it sent a message of a kind (${msg.type}) this version does not know`, true);
    }
  }

  /** The connection frames are taken from is gone. */
  private currentLost(why: string, close: boolean): void {
    const cur = this.cur;
    if (cur === null || !cur.alive) return;
    cur.alive = false;
    if (close) this.out.push({ do: 'close', conn: cur.id });
    this.tailDeadlineUs = null;
    this.connectionsLost++;
    this.problem(`The connection the recording reads the table from was lost: ${why}.`);
    if (this.inc !== null) {
      // The connection being opened takes over; with its KEYFRAME already here, now.
      if (this.inc.keyframe !== null) this.place();
      return;
    }
    if (this.connectionsLost > this.maxRepairs) {
      this.end('failed', `The connection to the table was lost ${this.connectionsLost} times, so the recording was stopped.`);
      return;
    }
    this.openIncoming();
  }

  /** The connection opened for a KEYFRAME is gone, or is given up. */
  private incomingFailed(why: string, close: boolean): void {
    const inc = this.inc;
    if (inc === null || !inc.alive) return;
    inc.alive = false;
    if (close) this.out.push({ do: 'close', conn: inc.id });
    if (inc.keyframe !== null) {
      // Its KEYFRAME is whole and is still used: the stream goes on from the old connection, or from another new one.
      this.settle();
      return;
    }
    this.inc = null;
    this.flushHeld();
    if (!this.started) {
      this.end('failed', `The table's stream could not be opened: ${why}.`);
      return;
    }
    if (this.cur !== null && this.cur.alive) {
      const request = this.queue.shift();
      if (request !== undefined) this.out.push({ do: 'turn_failed', request, reason: `No full picture of the table could be taken where the turn starts: ${why}.`, cancelled: false });
      this.advance();
      return;
    }
    this.end('failed', `The connection to the table was lost and could not be made again: ${why}.`);
  }

  /** The old connection is not waited for any longer: what it has not delivered is lost. */
  private giveUpTail(why: string): void {
    const cur = this.cur;
    this.tailDeadlineUs = null;
    if (cur !== null && cur.alive) {
      cur.alive = false;
      this.connectionsLost++;
      this.out.push({ do: 'close', conn: cur.id });
      this.problem(`The connection the recording reads the table from was given up: ${why}.`);
    }
    if (this.inc !== null && this.inc.keyframe !== null) this.place();
  }

  /** Too much is held: give up whichever side is waited for. */
  private checkHeld(): void {
    const inc = this.inc;
    if (inc === null || this.heldBytes <= this.maxHeldBytes) return;
    if (inc.keyframe === null) this.incomingFailed(`the table did not answer a new connection before ${megabytes(this.heldBytes)} MB of the game were waiting for it`, true);
    else this.giveUpTail(`${megabytes(this.heldBytes)} MB of the game were waiting for its last frames`);
  }

  /** A KEYFRAME is in hand: place it once the old connection has delivered everything up to it (or cannot). */
  private settle(): void {
    const inc = this.inc;
    if (inc === null || inc.keyframe === null) return;
    const cur = this.cur;
    if (cur !== null && cur.alive && cur.lastSeq < inc.keyframe.seq) {
      if (this.tailDeadlineUs === null) this.tailDeadlineUs = this.now + this.tailTimeoutUs;
      return;
    }
    this.place();
  }

  /** Write the join: the old connection's frames up to S, the KEYFRAME, then the frames after S of the side that goes on. */
  private place(): void {
    const inc = this.inc;
    const key = inc?.keyframe;
    if (!inc || !key) return;
    const cur = this.cur;
    const first = !this.started;
    if (first && this.helloMsg !== null) {
      this.out.push({ do: 'hello', hello: this.helloMsg.hello, usedArrivalTime: this.arrivalTime });
      this.out.push({ do: 'chunk', timeUs: 0, bytes: this.helloMsg.bytes });
      this.chunks++;
    }
    let n = 0;
    while (n < this.heldCur.length && this.heldCur[n]!.seq <= key.seq) this.write(this.heldCur[n++]!);
    const rest = this.heldCur.slice(n);
    if (cur !== null && cur.lastSeq < key.seq) {
      const lost = key.seq - cur.lastSeq;
      this.lostFrames += lost;
      this.problem(`${lost} frame${lost === 1 ? '' : 's'} of the game are not in the recording: they were sent on a connection that was lost. The recording goes on from a full picture.`);
    }
    const startUs = this.write(key);

    if (inc.alive) {
      for (const f of inc.frames) this.write(f);
      if (cur !== null && cur.alive) this.out.push({ do: 'close', conn: cur.id });
      this.cur = { id: inc.id, lastSeq: (inc.frames[inc.frames.length - 1] ?? key).seq, alive: true };
    } else if (cur !== null && cur.alive) {
      // The new connection died after its KEYFRAME: the old one was sent every frame after it too, and stays.
      for (const f of rest) this.write(f);
    } else {
      // Both are gone: whichever got further is written, and a new connection is opened below.
      const more = inc.frames.length >= rest.length ? inc.frames : rest;
      for (const f of more) this.write(f);
      this.cur = { id: -1, lastSeq: (more[more.length - 1] ?? key).seq, alive: false };
    }
    this.inc = null;
    this.heldCur = [];
    this.heldBytes = 0;
    this.tailDeadlineUs = null;

    if (first) {
      this.started = true;
      this.turns.push(startUs);
      this.out.push({ do: 'started' });
    } else {
      const request = this.queue.shift();
      if (request !== undefined) {
        this.turns.push(startUs);
        this.out.push({ do: 'turn', request, startUs });
      } else {
        this.repairs++;
        this.problem('The connection to the table was made again; the recording goes on from a full picture in the middle of a turn.');
      }
    }
    this.advance();
  }

  /** The old connection's held frames are the stream after all: write them. */
  private flushHeld(): void {
    for (const f of this.heldCur) this.write(f);
    this.heldCur = [];
    this.heldBytes = 0;
    this.tailDeadlineUs = null;
  }

  /** One FRAME or KEYFRAME to the file; returns the chunk time it was given. */
  private write(h: Held): number {
    const at = this.arrivalTime ? h.arrivalUs : h.stamp;
    if (this.origin === null) this.origin = at;
    let t = at - this.origin;
    if (t < this.lastUs) {
      t = this.lastUs;
      this.timesHeld++;
    }
    if (t > MAX_RECORDING_US) {
      this.fatal ??= "The table's clock jumped ahead by more than a week, so the recording was stopped.";
      return this.lastUs;
    }
    if (this.frames + this.keyframes > 0) this.maxGapUs = Math.max(this.maxGapUs, t - this.lastUs);
    this.lastUs = t;
    this.out.push({ do: 'chunk', timeUs: t, bytes: h.bytes });
    this.chunks++;
    if (h.type === MSG_KEYFRAME) this.keyframes++;
    else this.frames++;
    return t;
  }

  private end(how: RecorderEnd, reason: string | null): void {
    if (this.phase === 'ended') return;
    // What was held of the old connection is the stream; a KEYFRAME that was never placed is dropped.
    if (this.started) this.flushHeld();
    const why = how === 'failed' ? (reason ?? 'The recording failed.') : how === 'bye' ? 'The table was closed.' : 'The recording was stopped.';
    for (const request of this.queue.splice(0)) this.out.push({ do: 'turn_failed', request, reason: why, cancelled: how !== 'failed' });
    if (this.inc !== null && this.inc.alive) this.out.push({ do: 'close', conn: this.inc.id });
    if (this.cur !== null && this.cur.alive) this.out.push({ do: 'close', conn: this.cur.id });
    this.inc = null;
    this.cur = null;
    this.heldCur = [];
    this.heldBytes = 0;
    this.tailDeadlineUs = null;
    this.phase = 'ended';
    this.out.push({ do: 'ended', how, reason: how === 'failed' ? why : null });
  }
}
