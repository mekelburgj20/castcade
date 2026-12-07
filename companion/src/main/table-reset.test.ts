/** A19: the resetter's two rungs (`table-reset.ts`): the fork's `restart` first, then close and start again. */
import { describe, expect, it } from 'vitest';
import { createTableReset, type ResetAnswer, type TableResetOptions } from './table-reset.js';

type Fork = { ok: boolean; why: string; sent: boolean };
type Table = { ok: boolean; why: string; acted: boolean };

function rig(o: { fork?: Fork | null; table?: Table | null; pid?: number | null }) {
  const drops: (string | null)[] = [];
  const calls: string[] = [];
  const lines: string[] = [];
  const opts: TableResetOptions = {
    log: { info: (l) => void lines.push(l), warn: (l) => void lines.push(`WARN ${l}`) },
    dropGame: (why) => void drops.push(why),
    vpxPid: () => (o.pid === undefined ? 4242 : o.pid),
    ...(o.fork !== null && o.fork !== undefined
      ? {
          restartFork: (pid: number) => {
            calls.push(`fork ${pid}`);
            return Promise.resolve(o.fork as Fork);
          },
        }
      : {}),
    ...(o.table !== null && o.table !== undefined
      ? {
          restartTable: () => {
            calls.push('table');
            return Promise.resolve(o.table as Table);
          },
        }
      : {}),
  };
  const reset = createTableReset(opts);
  const run = (): Promise<ResetAnswer> => new Promise((res) => reset(res));
  return { drops, calls, lines, reset, run };
}

describe('A19: the reset of a table at a match start', () => {
  it('the fork rung: the Castcade VPX build restarts its table; the fallback is not touched; the game is dropped first', async () => {
    const r = rig({ fork: { ok: true, why: 'played again (1.4 s)', sent: true }, table: { ok: true, why: 'x', acted: true } });
    expect(await r.run()).toEqual({ ok: true, how: 'restart' });
    expect(r.calls).toEqual(['fork 4242']);
    expect(r.drops).toEqual(['a match start puts the table back to its start']);
  });

  it('the fallback rung: a build from before the restart line (nothing sent) → the table is closed and started again', async () => {
    const r = rig({ fork: { ok: false, why: 'the Castcade VPX build on this PC is from before the restart line', sent: false }, table: { ok: true, why: 'MM was closed and is started again', acted: true } });
    expect(await r.run()).toEqual({ ok: true, how: 'close_and_launch' });
    expect(r.calls).toEqual(['fork 4242', 'table']);
    expect(r.drops).toHaveLength(1);
  });

  it('no Castcade VPX build on this PC (plain VPX): straight to the fallback', async () => {
    const r = rig({ table: { ok: true, why: 'closed and started', acted: true } });
    expect(await r.run()).toEqual({ ok: true, how: 'close_and_launch' });
    expect(r.calls).toEqual(['table']);
  });

  it('a restart that went out and did not come back is not closed on top of: not ok, and the game stays dropped', async () => {
    const r = rig({ fork: { ok: false, why: 'the table did not come back within 20 s', sent: true }, table: { ok: true, why: 'x', acted: true } });
    expect(await r.run()).toEqual({ ok: false, why: 'the table did not come back within 20 s' });
    expect(r.calls).toEqual(['fork 4242']);
    expect(r.drops).toEqual(['a match start puts the table back to its start']);
  });

  it('neither rung could ask anything of VPX: not ok with the reason, and the drop is taken back (the game counts as before)', async () => {
    const r = rig({ fork: { ok: false, why: 'old build', sent: false }, table: { ok: false, why: 'more than one VPX is open on this PC', acted: false } });
    expect(await r.run()).toEqual({ ok: false, why: 'more than one VPX is open on this PC' });
    expect(r.drops).toEqual(['a match start puts the table back to its start', null]);
    expect(r.lines.some((l) => l.startsWith('WARN reset: the table could not be put back to its start'))).toBe(true);
  });

  it('a close that was asked and not obeyed in time: not ok, and the drop stays (the close may still land)', async () => {
    const r = rig({ table: { ok: false, why: 'it did not close (15 s after it was asked to close)', acted: true } });
    expect(await r.run()).toEqual({ ok: false, why: 'it did not close (15 s after it was asked to close)' });
    expect(r.drops).toEqual(['a match start puts the table back to its start']);
  });

  it('one reset at a time: a second ask while one runs gets the same answer', async () => {
    const r = rig({ fork: { ok: true, why: 'ok', sent: true } });
    const [a, b] = await Promise.all([r.run(), r.run()]);
    expect(a).toEqual(b);
    expect(r.calls).toEqual(['fork 4242']);
  });
});
