/**
 * Ghost match: a `GhostReplay` for the tests, on a `ManualClock`. A turn is as long as the recording says
 * (`endUs - startUs`), its clock starts the moment `startTurn` is called, and it runs whether or not anything
 * watches: what the real replay server promises the ghost player (docs/design/ghost-match.md §5.4, "never a stuck
 * turn"). `skip()` ends the turn that runs, now.
 */
import type { ManualClock } from '../match/clock.js';
import type { TimerHandle } from '../match/clock.js';
import type { GhostReplay, GhostTurn } from './types.js';

export class FakeReplay implements GhostReplay {
  /** Every `startTurn(index)`, in order. */
  readonly started: number[] = [];
  /** Every turn that ended: which, how far into it (ms), and whether by a skip. */
  readonly ended: Array<{ index: number; atMs: number; skipped: boolean }> = [];
  closed = false;
  private current: { index: number; since: number; timer: TimerHandle } | null = null;
  private readonly listeners = new Set<(index: number) => void>();
  private readonly failing = new Set<number>();

  constructor(
    private readonly clock: ManualClock,
    private readonly turns: readonly GhostTurn[],
  ) {}

  /** The recorded length of a turn, in milliseconds. */
  lengthMs(index: number): number {
    const t = this.turns[index];
    return t ? Math.max(0, Math.round((t.endUs - t.startUs) / 1000)) : 0;
  }

  /** The turn that runs now; null: none. */
  get running(): number | null {
    return this.current ? this.current.index : null;
  }

  /** From here on `startTurn(index)` fails (the recording's bytes could not be read). */
  failStart(index: number): void {
    this.failing.add(index);
  }

  startTurn(index: number): Promise<void> {
    this.started.push(index);
    if (this.closed) return Promise.reject(new Error('the replay is closed'));
    if (this.failing.has(index)) return Promise.reject(new Error(`turn ${index} could not be read`));
    if (!this.turns[index]) return Promise.reject(new Error(`the recording has no turn ${index}`));
    if (this.current) return Promise.reject(new Error(`turn ${this.current.index} is still running`));
    const mine = { index, since: this.clock.now(), timer: null as TimerHandle };
    mine.timer = this.clock.setTimeout(() => {
      if (this.current === mine) this.finish(false);
    }, this.lengthMs(index));
    this.current = mine;
    return Promise.resolve();
  }

  positionMs(): number {
    return this.current ? this.clock.now() - this.current.since : 0;
  }

  onTurnEnded(cb: (index: number) => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  skip(): void {
    if (this.current) this.finish(true);
  }

  close(): void {
    this.closed = true;
    if (this.current) this.clock.clearTimeout(this.current.timer);
    this.current = null;
    this.listeners.clear();
  }

  private finish(skipped: boolean): void {
    const c = this.current;
    if (!c) return;
    this.clock.clearTimeout(c.timer);
    this.current = null;
    this.ended.push({ index: c.index, atMs: this.clock.now() - c.since, skipped });
    for (const cb of [...this.listeners]) cb(c.index);
  }
}
