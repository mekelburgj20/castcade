/**
 * A19 (owner ruling 2026-12-07): at a match start, the table of a player with a warm-up game on it goes back to its
 * start (before ball 1), and that game never posts a score. "What happens in the lobby stays in the lobby until a
 * match begins."
 *
 * Two rungs, in order:
 * 1. the Castcade VPX build's `restart` control line (A19.1, the fork's `castcade/restart-line`): the same process
 *    stops its table and plays it again, 1.4 to 2.8 s on the owner's rig. Only for the build Castcade started for this
 *    table, and only when that build said `caps restart` after its hello (`Stream3dHost.restartFork`).
 * 2. the fallback: the closer closes the table (`quit` to the build, then VPX's own front-end close request) and the
 *    same file is started again (`OneStep.restartTable`), about 6 s on the same rig.
 *
 * The witness is told before either rung acts, so the game the reset ends posts nothing; when neither rung asked
 * anything of VPX, that is taken back. Castcade inserts no coin and presses no Start: the player does at their turn.
 */

export type ResetAnswer = { ok: true; how: string } | { ok: false; why: string };

export interface TableResetOptions {
  log: { info(line: string): void; warn(line: string): void };
  /** The witness: the game the reset ends posts no score (`Witness.dropGameForReset`); null takes it back. */
  dropGame(why: string | null): void;
  /** The VPX process that holds the open table, as the witness has it; null when none or not known. */
  vpxPid(): number | null;
  /** Rung 1 (`Stream3dHost.restartFork`); absent when the shell has no 3D host. */
  restartFork?(pid: number): Promise<{ ok: boolean; why: string; sent: boolean }>;
  /** Rung 2 (`OneStep.restartTable`). */
  restartTable?(): Promise<{ ok: boolean; why: string; acted: boolean }>;
}

const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The resetter the match controller is given (`ControllerOptions.resetTable`). One reset at a time: a second ask while
 * one runs gets the answer of the one that runs. Never throws; `done` is called exactly once.
 */
export function createTableReset(o: TableResetOptions): (done: (r: ResetAnswer) => void) => void {
  let running: Promise<ResetAnswer> | null = null;
  const run = async (): Promise<ResetAnswer> => {
    const why = 'a match start puts the table back to its start';
    o.dropGame(why);
    let acted = false;
    const tried: string[] = [];
    const pid = o.vpxPid();
    if (o.restartFork && pid !== null) {
      const r = await o.restartFork(pid).catch((e: unknown) => ({ ok: false, why: describe(e), sent: false }));
      acted ||= r.sent;
      if (r.ok) {
        o.log.info(`reset: the table is back at its start (the Castcade VPX build's restart: ${r.why})`);
        return { ok: true, how: 'restart' };
      }
      tried.push(`restart: ${r.why}`);
      o.log.info(`reset: the Castcade VPX build's restart did not serve (${r.why})${r.sent ? '' : '; the table is closed and started again instead'}`);
      // A restart that went out and did not come back may still be under way: the table is not closed on top of it.
      if (r.sent) return { ok: false, why: r.why };
    } else if (o.restartFork) {
      tried.push('restart: no VPX process is known to hold the table');
    }
    if (o.restartTable) {
      const r = await o.restartTable().catch((e: unknown) => ({ ok: false, why: describe(e), acted: false }));
      acted ||= r.acted;
      if (r.ok) {
        o.log.info(`reset: the table is back at its start (closed and started again: ${r.why})`);
        return { ok: true, how: 'close_and_launch' };
      }
      tried.push(`close and start again: ${r.why}`);
    }
    if (!acted) o.dropGame(null);
    const line = tried.length > 0 ? tried.join('; ') : 'Castcade has no way to reset a table on this PC';
    o.log.warn(`reset: the table could not be put back to its start (${line})`);
    return { ok: false, why: tried.length > 0 ? tried[tried.length - 1]!.replace(/^[^:]+: /, '') : line };
  };
  return (done) => {
    if (!running) {
      running = run().finally(() => {
        running = null;
      });
    }
    void running.then(done, (e: unknown) => done({ ok: false, why: describe(e) }));
  };
}
