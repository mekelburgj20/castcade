import { useEffect, useState } from 'react';
import { Note } from '../parts/Bits.js';
import { Button } from '../parts/Button.js';
import { Panel } from '../parts/Panel.js';
import { describe } from '../useCastcade.js';

/**
 * Ghost match (ADR 0016, 2026-12-12; `main/ghost-host.ts`): the two cards of the Match page.
 *
 * `GhostPlayCard`, while no lobby is open: Play a ghost (a file dialog for a `.castghost`), what the file holds (who
 * recorded it, on which table, when, how many balls, a voice track or not, and this PC's table for it) and Start; and
 * the recorded games of this PC that wait for Save ghost.
 *
 * `GhostLobbyCard`, in a lobby. In a ghost's lobby: what the ghost waits for, the one press that passes the warning
 * that its table cannot be shown, whose recorded ball is being replayed, and Skip. In a lobby where this PC is alone:
 * Record a ghost, "Recording this game as a ghost", and "Your ghost is ready" with Save ghost.
 *
 * Sound (WORK A19.5): the table's sound is recorded with every ghost. The player's voice only when they tick "Record
 * my voice too" (off until they do; kept), with "Recording your voice" on the card while it runs, and Save ghost
 * offers "Save without my voice" for a game that holds it. What a recorded game lacks of its sound is said in the
 * main process's own sentence under it.
 *
 * No score of a ghost is on either card: the scores a challenger sees are the lobby's own rows, which hold a ghost's
 * score only as far as it has been replayed.
 */

export function useGhost(bridge: CastcadeBridge | null): GhostStatus | null {
  const [st, setSt] = useState<GhostStatus | null>(null);
  useEffect(() => {
    if (!bridge?.ghost) return;
    let alive = true;
    void bridge.ghost.status().then(
      (s) => alive && setSt(s),
      () => undefined,
    );
    const off = bridge.ghost.onStatus((s) => setSt(s));
    return () => {
      alive = false;
      off();
    };
  }, [bridge]);
  return st;
}

/** This PC is in the lobby of a ghost: a lobby of its own that nobody else can join (no code or invite is shown for it). */
export const inGhostLobby = (g: GhostStatus | null): boolean => g?.play?.state === 'lobby';

/**
 * What the Match page shows of ghosts, by where this PC is:
 * - `play`: the Play a ghost card (no lobby open and none being joined);
 * - `lobby`: the ghost's own card in its lobby;
 * - `record`: the Record a ghost card (a lobby where this PC is alone, a recording that runs, or something to say of the last one);
 * - `ready`: recorded games wait for Save ghost;
 * - `skip`: the ghost is up, so its ball can be skipped.
 */
export function ghostShows(st: Pick<MatchStatus, 'role' | 'phase'>, g: GhostStatus | null): { play: boolean; lobby: boolean; record: boolean; ready: boolean; skip: boolean } {
  if (!g) return { play: false, lobby: false, record: false, ready: false, skip: false };
  const none = st.role === 'none' && st.phase !== 'connecting';
  const lobby = st.role !== 'none' && inGhostLobby(g);
  const r = g.record;
  return {
    play: none,
    lobby,
    record: st.role !== 'none' && !lobby && (r.offered || r.state !== 'idle' || r.failed !== null || r.saved !== null),
    ready: r.ready.length > 0,
    skip: lobby && g.play?.turn != null,
  };
}

/** "2026-12-10T20:00:00.000Z" as a day: the same on every PC, whatever its language. */
export const ghostDay = (iso: string): string => /^\d{4}-\d{2}-\d{2}/.exec(iso)?.[0] ?? iso;

const balls = (n: number): string => `${n} ${n === 1 ? 'ball' : 'balls'} a game`;

function useRun(): { busy: boolean; error: string | null; run: (fn: () => Promise<unknown>) => void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<unknown>): void => {
    setBusy(true);
    setError(null);
    void fn()
      .catch((e: unknown) => setError(describe(e)))
      .finally(() => setBusy(false));
  };
  return { busy, error, run };
}

/** "Record my voice too": the player's choice for the games recorded from now on. */
function VoiceChoice({ bridge, g, busy, run }: { bridge: CastcadeBridge; g: GhostStatus; busy: boolean; run: (fn: () => Promise<unknown>) => void }) {
  return (
    <>
      <label className="cc-check">
        <input type="checkbox" checked={g.record.voice} disabled={busy} onChange={(e) => run(() => bridge.ghost.recordVoice(e.target.checked))} />
        <span>Record my voice too</span>
      </label>
      <small className="cc-help">
        {g.record.voice
          ? 'Your microphone is recorded with the game, and whoever plays against the ghost hears you. Nothing is recorded while your microphone is muted. You can still save the ghost without your voice.'
          : "The table's sound is recorded with the game. Your microphone is not."}
      </small>
    </>
  );
}

/** Recorded games that wait for Save ghost. */
export function GhostReady({ bridge, g, busy, run }: { bridge: CastcadeBridge; g: GhostStatus; busy: boolean; run: (fn: () => Promise<unknown>) => void }) {
  if (g.record.ready.length === 0) return null;
  return (
    <div className="cc-stack">
      <p className="cc-text">{g.record.ready.length === 1 ? 'Your ghost is ready.' : 'Your ghosts are ready.'} Save it as a file to send to somebody: they play a match against it in their own Castcade.</p>
      {g.record.ready.map((r) => (
        <div key={r.id} className="cc-stack">
          <div className="cc-row">
            <span className="cc-grow">
              {r.table} · {ghostDay(r.recordedAt)} · {balls(r.ballsPerGame)} · {r.voice ? 'with your voice' : 'without your voice'}
            </span>
            <Button size="sm" disabled={busy} onClick={() => run(() => bridge.ghost.save(r.id))}>
              Save ghost…
            </Button>
            {r.voice && (
              <Button size="sm" variant="secondary" disabled={busy} title="Save the ghost with the table's sound only: your voice is left out of the file" onClick={() => run(() => bridge.ghost.save(r.id, { voice: false }))}>
                Save without my voice…
              </Button>
            )}
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(() => bridge.ghost.discard(r.id))}>
              Delete
            </Button>
          </div>
          {r.sound && <small className="cc-help">{r.sound}</small>}
        </div>
      ))}
    </div>
  );
}

export function GhostPlayCard({ bridge, g, blocked }: { bridge: CastcadeBridge; g: GhostStatus | null; blocked?: string | null }) {
  const { busy, error, run } = useRun();
  if (!g) return null;
  const p = g.play;
  return (
    <Panel title="Play a ghost">
      <p className="cc-help">
        A ghost is a game somebody recorded and saved as a file. You play a match against it alone: you play first, its balls are replayed on your own table, and its
        score is shown only as far as it has been replayed.
      </p>
      {!p && (
        <div className="cc-row">
          <Button disabled={busy || !!blocked} title={blocked ?? undefined} onClick={() => run(() => bridge.ghost.open())}>
            Play a ghost…
          </Button>
        </div>
      )}
      {g.openErrors && (
        <Note state="problem" lead="This file cannot be played">
          {g.openErrors.join(' ')}
        </Note>
      )}
      {p && (
        <div className="cc-stack">
          <p className="cc-text">
            <span className="cc-display">{p.player}</span> on {p.table}
          </p>
          <p className="cc-help">
            Recorded {ghostDay(p.recordedAt)} · {balls(p.ballsPerGame)} · {p.voice ? 'with a voice track' : 'no voice track'} · {p.file}
          </p>
          <Note state={p.localTable ? 'ok' : 'attention'}>{p.tableLine}</Note>
          {p.state === 'starting' ? (
            <p className="cc-text" aria-busy="true">
              Opening the lobby…
            </p>
          ) : (
            <div className="cc-row">
              <Button disabled={busy || !!blocked} title={blocked ?? undefined} onClick={() => run(() => bridge.ghost.start())}>
                Start
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => run(() => bridge.ghost.dismiss())}>
                Put it away
              </Button>
            </div>
          )}
        </div>
      )}
      {blocked && <p className="cc-help">{blocked}</p>}
      {g.record.saved && <Note state="ok">Your ghost is saved as {g.record.saved}.</Note>}
      <GhostReady bridge={bridge} g={g} busy={busy} run={run} />
      {error && <Note state="attention">{error}</Note>}
    </Panel>
  );
}

export function GhostLobbyCard({ bridge, g, st }: { bridge: CastcadeBridge; g: GhostStatus | null; st: MatchStatus }) {
  const { busy, error, run } = useRun();
  const shows = ghostShows(st, g);
  if (!g || (!shows.lobby && !shows.record && !(shows.ready && st.role !== 'none'))) return null;
  const p = g.play;
  const r = g.record;
  if (shows.lobby && p) {
    return (
      <Panel wide title="Ghost">
        <p className="cc-text">
          You play against the recorded game of <span className="cc-display">{p.player}</span> on {p.table}, {balls(p.ballsPerGame)}. You play first. Nobody else can join this lobby.
        </p>
        {p.waiting && <p className="cc-help">{p.waiting}</p>}
        {p.warning &&
          (p.warning.passed ? (
            <p className="cc-help">{p.warning.message}</p>
          ) : (
            <>
              <Note state="attention">{p.warning.message}</Note>
              <div className="cc-row">
                <Button disabled={busy} onClick={() => run(() => bridge.ghost.playAnyway())}>
                  Play anyway
                </Button>
              </div>
            </>
          ))}
        {p.joined && !p.turn && !p.warning && <p className="cc-help">The ghost is in the lobby. Its balls are replayed on your own table while it is up.</p>}
        {p.turn && (
          <div className="cc-row">
            <span className="cc-grow cc-text">{p.turn.line}</span>
            <Button size="sm" variant="secondary" disabled={busy} title="End this recorded ball now, at its recorded score" onClick={() => run(() => bridge.ghost.skip())}>
              Skip
            </Button>
          </div>
        )}
        {p.problem && <Note state="attention">{p.problem}</Note>}
        {error && <Note state="attention">{error}</Note>}
      </Panel>
    );
  }
  return (
    <Panel wide title="Record a ghost">
      {r.state === 'idle' && r.offered && (
        <>
          <p className="cc-help">
            Record your next game on this table as a ghost: a file somebody else plays a match against in their own Castcade. The game is your own, and it counts as any game
            you play alone. The table has to run in the Castcade VPX build, started from Castcade with 3D watch on.
          </p>
          <VoiceChoice bridge={bridge} g={g} busy={busy} run={run} />
          <div className="cc-row">
            <Button variant="secondary" disabled={busy} onClick={() => run(() => bridge.ghost.arm(true))}>
              Record a ghost
            </Button>
          </div>
        </>
      )}
      {r.state === 'armed' && (
        <>
          <Note state="ok">The next game you start on the table is recorded as a ghost.</Note>
          <VoiceChoice bridge={bridge} g={g} busy={busy} run={run} />
          <div className="cc-row">
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(() => bridge.ghost.arm(false))}>
              Do not record
            </Button>
          </div>
        </>
      )}
      {r.state === 'recording' && (
        <Note state="ok" role="status">
          Recording this game as a ghost. Play it to its end.
        </Note>
      )}
      {r.state === 'recording' && r.recordingVoice && (
        <Note state="attention" role="status" lead="Recording your voice">
          Whoever plays against this ghost hears what your microphone picks up. Mute your microphone for anything that should not be in it; you can also save the ghost
          without your voice.
        </Note>
      )}
      {r.failed && <Note state="attention">{r.failed}</Note>}
      {r.saved && <Note state="ok">Your ghost is saved as {r.saved}.</Note>}
      <GhostReady bridge={bridge} g={g} busy={busy} run={run} />
      {error && <Note state="attention">{error}</Note>}
    </Panel>
  );
}
