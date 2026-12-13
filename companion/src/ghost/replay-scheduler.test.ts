import { describe, expect, it } from 'vitest';
import { ManualClock, type Clock } from '../match/clock.js';
import { DEFAULT_CATCH_UP_LIMIT_MS, ReplayScheduler, type ReplayChunk, type ReplayItem, type ReplayTurn } from './replay-scheduler.js';
import { MSG_FRAME, MSG_HELLO, MSG_KEYFRAME } from './stream-wire.js';

interface Chunk extends ReplayChunk {
  name: string;
}

interface Sent {
  conn: number;
  name: string;
  /** The clock when it was handed over, and when it was due. */
  at: number;
  dueMs: number | null;
  catchUp: boolean;
  /** How many items came in the same call. */
  batch: number;
}

const HELLO: Chunk = { name: 'hello', timeUs: 0, type: MSG_HELLO };

/** A turn of `frames` FRAMEs, `everyUs` apart, after its KEYFRAME at `startUs`; it ends `tailUs` after the last one. */
function turn(index: number, startUs: number, frames: number, everyUs = 10_000, tailUs = 0): ReplayTurn<Chunk> {
  const chunks: Chunk[] = [{ name: `k${index}`, timeUs: startUs, type: MSG_KEYFRAME }];
  for (let i = 1; i <= frames; i++) chunks.push({ name: `f${index}.${i}`, timeUs: startUs + i * everyUs, type: MSG_FRAME });
  return { index, startUs, endUs: startUs + frames * everyUs + tailUs, chunks };
}

/** A clock whose timers fire only on a tick of `tickMs`, at or after the time asked for. */
function coarse(inner: ManualClock, tickMs: number): Clock {
  return {
    now: () => inner.now(),
    setTimeout: (fn, ms) => inner.setTimeout(fn, Math.ceil((inner.now() + ms) / tickMs) * tickMs - inner.now()),
    clearTimeout: (h) => inner.clearTimeout(h),
  };
}

function rig(opts: { endHoldMs?: number; catchUpLimitMs?: number; followOnMs?: number; tickMs?: number } = {}) {
  const clock = new ManualClock(1_000_000);
  const { tickMs, ...rest } = opts;
  const sent: Sent[] = [];
  const ended: Array<{ index: number; how: string; at: number }> = [];
  const notes: string[] = [];
  const s = new ReplayScheduler<Chunk>({
    clock: tickMs === undefined ? clock : coarse(clock, tickMs),
    hello: HELLO,
    send: (conn, items: ReplayItem<Chunk>[]) => {
      for (const it of items) sent.push({ conn, name: it.chunk.name, at: clock.now(), dueMs: it.dueMs, catchUp: it.catchUp, batch: items.length });
    },
    onTurnEnded: (index, how) => ended.push({ index, how, at: clock.now() }),
    onNote: (t) => notes.push(t),
    ...rest,
  });
  const names = (conn?: number): string[] => sent.filter((x) => conn === undefined || x.conn === conn).map((x) => x.name);
  const t0 = clock.now();
  return { clock, s, sent, ended, notes, names, t0 };
}

describe('ReplayScheduler: the pace', () => {
  it('sends the HELLO at the connection, the KEYFRAME at the start, and every frame at its due time, never before', () => {
    const r = rig();
    r.s.connect(1);
    expect(r.names()).toEqual(['hello']);
    r.clock.advance(250);
    expect(r.names()).toEqual(['hello']); // nothing before a turn starts
    const start = r.s.startTurn(turn(0, 21, 5));
    expect(start).toEqual({ startMs: r.t0 + 250, followsOn: false, lengthMs: 50 });
    expect(r.names()).toEqual(['hello', 'k0']);
    r.clock.advance(9.999);
    expect(r.names()).toEqual(['hello', 'k0']);
    r.clock.advance(0.001);
    expect(r.names()).toEqual(['hello', 'k0', 'f0.1']);
    r.clock.advance(1000);
    expect(r.names()).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3', 'f0.4', 'f0.5']);
    for (const x of r.sent.slice(1)) {
      expect(x.at).toBeGreaterThanOrEqual(x.dueMs as number);
      expect(x.at).toBe(x.dueMs); // a clock that stops at every timer: exactly on time
      expect(x.catchUp).toBe(false);
    }
    expect(r.sent.map((x) => x.dueMs).slice(1)).toEqual([0, 10, 20, 30, 40, 50].map((ms) => r.t0 + 250 + ms));
  });

  it('never sends early when timers fire late, as they do in Node on Windows: what is due goes together, in order', () => {
    // Timers that fire only on a 15.6 ms tick, whatever was asked.
    const TICK = 15.6;
    const r = rig({ tickMs: TICK });
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 100, 6_500, 0));
    r.clock.advance(2_000);
    const frames = r.sent.filter((x) => x.dueMs !== null);
    expect(frames.map((x) => x.name)).toEqual(['k0', ...Array.from({ length: 100 }, (_, i) => `f0.${i + 1}`)]);
    for (const x of frames) {
      expect(x.at).toBeGreaterThanOrEqual(x.dueMs as number);
      expect(x.at - (x.dueMs as number)).toBeLessThanOrEqual(TICK);
    }
    // Several frames a tick: 6.5 ms apart, sent every 15.6 ms.
    expect(Math.max(...frames.map((x) => x.batch))).toBeGreaterThanOrEqual(2);
    expect(r.ended.length).toBe(1);
    expect(r.ended[0]?.at).toBeGreaterThanOrEqual(r.t0 + 650);
  });

  it('chunk times that are no whole milliseconds keep their order and their pace', () => {
    const r = rig();
    r.s.connect(1);
    const t: ReplayTurn<Chunk> = {
      index: 0,
      startUs: 21,
      endUs: 3_561_408,
      chunks: [
        { name: 'k', timeUs: 21, type: MSG_KEYFRAME },
        { name: 'a', timeUs: 6_533, type: MSG_FRAME },
        { name: 'b', timeUs: 13_071, type: MSG_FRAME },
        { name: 'c', timeUs: 13_071, type: MSG_FRAME },
        { name: 'd', timeUs: 3_561_408, type: MSG_FRAME },
      ],
    };
    r.s.startTurn(t);
    r.clock.advance(6.5);
    expect(r.names()).toEqual(['hello', 'k']);
    r.clock.advance(0.1);
    expect(r.names()).toEqual(['hello', 'k', 'a']);
    r.clock.advance(10);
    expect(r.names()).toEqual(['hello', 'k', 'a', 'b', 'c']);
    r.clock.advance(3_600);
    expect(r.names()).toEqual(['hello', 'k', 'a', 'b', 'c', 'd']);
    expect(r.ended).toEqual([{ index: 0, how: 'end', at: r.t0 + 3_561.387 }]);
  });

  it('refuses a turn that does not begin with a KEYFRAME, and a second turn while one runs', () => {
    const r = rig();
    expect(() => r.s.startTurn({ index: 0, startUs: 0, endUs: 10, chunks: [{ name: 'f', timeUs: 0, type: MSG_FRAME }] })).toThrow(/keyframe/);
    expect(() => r.s.startTurn({ index: 0, startUs: 0, endUs: 10, chunks: [] })).toThrow(/keyframe/);
    r.s.startTurn(turn(3, 0, 2));
    expect(() => r.s.startTurn(turn(4, 0, 2))).toThrow('turn 3 is still running');
    expect(r.s.running()).toBe(3);
  });
});

describe('ReplayScheduler: the turn', () => {
  it('runs its clock with nobody connected, and ends once at its recorded length', () => {
    const r = rig();
    r.s.startTurn(turn(0, 500, 10, 10_000, 5_000));
    expect(r.s.positionMs()).toBe(0);
    r.clock.advance(60);
    expect(r.s.positionMs()).toBe(60);
    expect(r.ended).toEqual([]);
    r.clock.advance(44.9);
    expect(r.ended).toEqual([]);
    r.clock.advance(0.1);
    expect(r.ended).toEqual([{ index: 0, how: 'end', at: r.t0 + 105 }]);
    expect(r.sent).toEqual([]);
    expect(r.s.positionMs()).toBe(0);
    expect(r.s.running()).toBeNull();
    expect(r.clock.pending()).toBe(0);
    r.clock.advance(10_000);
    expect(r.ended.length).toBe(1);
  });

  it('holds the end for endHoldMs after the last chunk, so the watcher has shown it', () => {
    const r = rig({ endHoldMs: 100 });
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 3));
    r.clock.advance(30);
    expect(r.names()).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3']);
    expect(r.ended).toEqual([]);
    r.clock.advance(99.5);
    expect(r.ended).toEqual([]);
    expect(r.s.positionMs()).toBe(129.5);
    r.clock.advance(0.5);
    expect(r.ended).toEqual([{ index: 0, how: 'end', at: r.t0 + 130 }]);
  });

  it('skip ends the turn now, once, and nothing more of it is sent', () => {
    const r = rig();
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 10));
    r.clock.advance(35);
    r.s.skip();
    expect(r.ended).toEqual([{ index: 0, how: 'skip', at: r.t0 + 35 }]);
    const before = r.names();
    expect(before).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3']);
    r.s.skip();
    r.clock.advance(10_000);
    expect(r.ended.length).toBe(1);
    expect(r.names()).toEqual(before);
    expect(r.clock.pending()).toBe(0);
  });

  it('says one end per started turn over many turns, ended either way', () => {
    const r = rig();
    r.s.connect(1);
    for (let i = 0; i < 6; i++) {
      r.s.startTurn(turn(i, i * 1_000_000, 4));
      if (i % 2) {
        r.clock.advance(15);
        r.s.skip();
      } else r.clock.advance(500);
    }
    expect(r.ended.map((e) => [e.index, e.how])).toEqual([
      [0, 'end'],
      [1, 'skip'],
      [2, 'end'],
      [3, 'skip'],
      [4, 'end'],
      [5, 'skip'],
    ]);
  });

  it('close stops everything: no send, no end', () => {
    const r = rig();
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 10));
    r.clock.advance(25);
    const before = r.names();
    r.s.close();
    r.clock.advance(10_000);
    expect(r.names()).toEqual(before);
    expect(r.ended).toEqual([]);
    expect(r.clock.pending()).toBe(0);
    expect(() => r.s.startTurn(turn(1, 0, 1))).toThrow(/closed/);
    r.s.connect(2);
    expect(r.names()).toEqual(before);
  });
});

describe('ReplayScheduler: a late or returning watcher', () => {
  it('a watcher that connects after the turn began gets the HELLO, the KEYFRAME and what is due at once, then the pace', () => {
    const r = rig();
    r.s.startTurn(turn(0, 0, 10));
    r.clock.advance(45);
    r.s.connect(7);
    expect(r.sent.map((x) => [x.name, x.at - r.t0, x.catchUp])).toEqual([
      ['hello', 45, false],
      ['k0', 45, true],
      ['f0.1', 45, true],
      ['f0.2', 45, true],
      ['f0.3', 45, true],
      ['f0.4', 45, true],
    ]);
    // One call for the HELLO and one for the burst: the burst is a single write.
    expect(r.sent.slice(1).every((x) => x.batch === 5)).toBe(true);
    r.clock.advance(1000);
    const rest = r.sent.slice(6);
    expect(rest.map((x) => x.name)).toEqual(['f0.5', 'f0.6', 'f0.7', 'f0.8', 'f0.9', 'f0.10']);
    for (const x of rest) {
      expect(x.at).toBe(x.dueMs);
      expect(x.catchUp).toBe(false);
    }
    expect(r.ended).toEqual([{ index: 0, how: 'end', at: r.t0 + 100 }]);
  });

  it('a new connection mid-turn replaces the old one and is brought up to date; the old one gets nothing more', () => {
    const r = rig();
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 10));
    r.clock.advance(32);
    expect(r.names(1)).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3']);
    r.s.connect(2);
    expect(r.names(2)).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3']);
    r.clock.advance(1000);
    expect(r.names(1)).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3']);
    expect(r.names(2)).toEqual(['hello', 'k0', ...Array.from({ length: 10 }, (_, i) => `f0.${i + 1}`)]);
    expect(r.names(2).filter((n) => n === 'hello').length).toBe(1);
    expect(r.ended.length).toBe(1);
  });

  it('a connection lost mid-turn: the clock runs on, and one that comes back is brought up to date', () => {
    const r = rig();
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 10));
    r.clock.advance(20);
    r.s.disconnect(1);
    r.clock.advance(30);
    expect(r.names()).toEqual(['hello', 'k0', 'f0.1', 'f0.2']);
    expect(r.s.positionMs()).toBe(50);
    r.s.connect(2);
    expect(r.names(2)).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3', 'f0.4', 'f0.5']);
    r.s.disconnect(1); // the old one's close, read late: not the current connection's
    r.clock.advance(1000);
    expect(r.names(2).length).toBe(12);
    expect(r.ended).toEqual([{ index: 0, how: 'end', at: r.t0 + 100 }]);
  });

  it('past the catch-up limit the watcher sits the turn out: the HELLO only, then the next turn from its KEYFRAME', () => {
    const r = rig({ catchUpLimitMs: 40 });
    r.s.startTurn(turn(0, 0, 10));
    r.clock.advance(41);
    r.s.connect(1);
    r.clock.advance(1000);
    expect(r.names()).toEqual(['hello']);
    expect(r.notes.length).toBe(1);
    expect(r.notes[0]).toMatch(/no picture until the next turn/);
    expect(r.ended.length).toBe(1);
    r.s.startTurn(turn(1, 5_000_000, 2));
    r.clock.advance(1000);
    expect(r.names()).toEqual(['hello', 'k1', 'f1.1', 'f1.2']);
    expect(DEFAULT_CATCH_UP_LIMIT_MS).toBe(30_000);
  });

  it('exactly at the limit it is still brought up to date', () => {
    const r = rig({ catchUpLimitMs: 40 });
    r.s.startTurn(turn(0, 0, 10));
    r.clock.advance(40);
    r.s.connect(1);
    expect(r.names()).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3', 'f0.4']);
  });
});

describe('ReplayScheduler: a second turn on the same connection (shoot-again)', () => {
  it('begins with its KEYFRAME and no second HELLO', () => {
    const r = rig();
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 3));
    r.clock.advance(5_000);
    // The same recording played again: not the turn that follows in the file, so its clock starts at the call.
    const start = r.s.startTurn(turn(0, 0, 3));
    expect(start.followsOn).toBe(false);
    expect(start.startMs).toBe(r.t0 + 5_000);
    r.clock.advance(5_000);
    expect(r.names()).toEqual(['hello', 'k0', 'f0.1', 'f0.2', 'f0.3', 'k0', 'f0.1', 'f0.2', 'f0.3']);
    expect(r.sent.filter((x) => x.dueMs !== null).every((x) => x.at === x.dueMs && !x.catchUp)).toBe(true);
  });

  it('the turn that follows in the recording follows on: its clock starts at the recorded end of the one before', () => {
    const r = rig({ endHoldMs: 100 });
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 3, 10_000, 0)); // ends at 30 ms, held to 130
    r.clock.advance(130);
    expect(r.ended).toEqual([{ index: 0, how: 'end', at: r.t0 + 130 }]);
    r.clock.advance(4); // the ghost's BALL_END, the new grant
    const start = r.s.startTurn(turn(1, 30_000, 20));
    expect(start).toEqual({ startMs: r.t0 + 30, followsOn: true, lengthMs: 200 });
    expect(r.s.positionMs()).toBe(104);
    // The gap's chunks at once, marked as catch-up; no HELLO.
    const burst = r.sent.filter((x) => x.at === r.t0 + 134);
    expect(burst.map((x) => x.name)).toEqual(['k1', ...Array.from({ length: 10 }, (_, i) => `f1.${i + 1}`)]);
    expect(burst.every((x) => x.catchUp && (x.dueMs as number) <= x.at)).toBe(true);
    r.clock.advance(1000);
    const after = r.sent.filter((x) => x.at > r.t0 + 134);
    expect(after.map((x) => x.name)).toEqual(Array.from({ length: 10 }, (_, i) => `f1.${i + 11}`));
    // One clock across both turns: frame n of the second turn is due where the recording puts it after the first.
    expect(after.every((x) => x.at === x.dueMs && !x.catchUp)).toBe(true);
    expect(after[0]?.dueMs).toBe(r.t0 + 30 + 110);
    expect(r.names().filter((n) => n === 'hello').length).toBe(1);
    // And it ends that much sooner: at its recorded length on the clock it follows.
    expect(r.ended[1]).toEqual({ index: 1, how: 'end', at: r.t0 + 30 + 200 + 100 });
  });

  it('does not follow on after a skip, over too long a gap, on another connection, or with nobody connected', () => {
    // after a skip
    let r = rig();
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 3));
    r.clock.advance(10);
    r.s.skip();
    expect(r.s.startTurn(turn(1, 30_000, 3)).followsOn).toBe(false);
    // too long a gap
    r = rig({ followOnMs: 50 });
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 3));
    r.clock.advance(30 + 51);
    expect(r.s.startTurn(turn(1, 30_000, 3))).toMatchObject({ followsOn: false, startMs: r.t0 + 81 });
    // another connection than the one that got the turn before
    r = rig();
    r.s.connect(1);
    r.s.startTurn(turn(0, 0, 3));
    r.clock.advance(40);
    r.s.connect(2);
    expect(r.s.startTurn(turn(1, 30_000, 3)).followsOn).toBe(false);
    expect(r.names(2)).toEqual(['hello', 'k1']);
    // a connection that joined the turn before but was not there for it
    r = rig();
    r.s.startTurn(turn(0, 0, 3));
    r.clock.advance(40);
    r.s.connect(1);
    expect(r.s.startTurn(turn(1, 30_000, 3)).followsOn).toBe(false);
    // nobody connected
    r = rig();
    r.s.startTurn(turn(0, 0, 3));
    r.clock.advance(40);
    expect(r.s.startTurn(turn(1, 30_000, 3)).followsOn).toBe(false);
  });

  it('a watcher that connects between two turns gets the HELLO then, and the next KEYFRAME when the turn starts', () => {
    const r = rig();
    r.s.startTurn(turn(0, 0, 3));
    r.clock.advance(100);
    r.s.connect(1);
    expect(r.names()).toEqual(['hello']);
    r.clock.advance(100);
    r.s.startTurn(turn(1, 30_000, 2));
    expect(r.sent.at(-1)).toMatchObject({ name: 'k1', catchUp: false, at: r.t0 + 200 });
  });
});
