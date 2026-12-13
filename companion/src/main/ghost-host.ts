/**
 * Ghost match in the app (ADR 0016, docs/design/ghost-match.md §3, §5; WORK A19.6, without sound): the two flows of
 * the Match tab, built from the parts of `ghost/` (each of which is tested on its own; nothing is decided again here).
 *
 * **Play a ghost** (the challenger's side). A `.castghost` is picked and read (`readPackage`: its plain sentences
 * when it cannot be played); the tab shows who recorded it, on which table, when, with how many balls and whether a
 * voice track is inside, and which table of this PC fits. Start opens a lobby of this PC alone (`MatchHost.hostLocal`:
 * no listener, no room at ArcAid, no invite, two places, never in the restart record) on a `MemoryBus`, with the
 * replay server started and prepared and this PC's VPX told where the ghost is watched (`setLocalPeer`). The ghost
 * takes its place once the lobby's table is known, with that table's fingerprint, and once the preflight
 * (`checkGhost` against the Castcade VPX build's own `hello`) holds, or the player has passed its warning with one
 * press: without 3D the match is still played, the ghost's balls being scores on the scoreboard (the "radio" view,
 * `match-host.ts` `radioView`). While the ghost is up the panel and the tab say whose recorded ball it is, and Skip
 * ends that ball at its recorded score. Closing the lobby closes the ghost, the replay (its worker thread) and
 * takes back what was said to the stream and to the match host.
 *
 * **Nothing here knows a score of the ghost before it is replayed** (ADR 0016 decision 2): `GhostStatus` carries no
 * score at all (the scores a challenger sees are the lobby's, which the ghost player reports as the replay reaches
 * them), and no line this file logs or shows holds one.
 *
 * **Record a ghost.** In a lobby where this PC is alone, the next game can be armed. At the detector's `game_start`
 * (not the table's load) the recorder is started on the Castcade VPX build's stream port and a `TurnTracker` is fed
 * the witness's events; the game stays the player's own (nothing of the lobby is touched). A whole game is kept in
 * `<userData>/ghosts/pending/<id>/` (`game.castrec` and `recording.json`: the turns, the final score, the table's
 * facts) so that Save works after a restart; Save ghost writes the signed package (`writePackage`) with this PC's
 * match key. A game that cannot be a ghost is said in plain words and leaves nothing on disk.
 *
 * No Electron here: the dialogs, the folders, the table lists and the two worker threads' factories are handed in.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import type { GameFingerprint } from '@castcade/protocol';
import { GhostPlayer, ghostDisplayName, ghostLobbyOptions, ghostPlayerId, type GhostProblem } from '../ghost/ghost-player.js';
import { GhostRecording, type GhostRecorderLike, type GhostRecordingOutcome } from '../ghost/ghost-recording.js';
import { fileMember, GAME_NAME, GHOST_FORMAT, GhostPackageError, readPackage, writePackage, type GhostManifest, type GhostManifestDraft, type MemberSource, type PackageMember } from '../ghost/package.js';
import { checkGhost } from '../ghost/preflight.js';
import { startGhostRecorder, type GhostRecorderOptions } from '../ghost/recorder-host.js';
import { startGhostReplay, type GhostReplayHost, type GhostReplayOptions } from '../ghost/replay.js';
import { STREAM_PROTOCOL } from '../ghost/stream-wire.js';
import { TurnTracker } from '../ghost/turn-tracker.js';
import type { GhostTurn } from '../ghost/types.js';
import { findLocalTable, HASH_CANDIDATES_MAX, unhashedCandidates, type TableMatchKind } from '../launch/find-table.js';
import type { KnownTable } from '../launch/known-tables.js';
import { realClock, type Clock } from '../match/clock.js';
import type { KeyPair } from '../match/keys.js';
import { MemoryBus } from '../match/transport.js';
import type { GameEvent } from '../witness/journal-detector.js';
import { describeError } from './log.js';
import type { MatchHost, MatchStatus } from './match-host.js';
import { isTableOpen, ZERO_SHA256 } from './match-setup.js';
import type { Stream3dHost } from './stream3d-host.js';
import type { WitnessHost } from './witness-host.js';

/** How many recorded games wait for Save ghost at most; the oldest goes first. */
export const PENDING_MAX = 3;
/** The pending folder's own file beside `game.castrec`. */
export const RECORDING_FILE = 'recording.json';
/** How long a closing replay's worker thread is waited for before the lobby's end goes on without it. */
const REPLAY_CLOSE_WAIT_MS = 3000;
/** The link inside the process keeps every frame it carried (`MemoryBus.trace`, for tests): emptied past this. */
const BUS_TRACE_MAX = 2000;

// ------------------------------------------------------------------------------------- sentences --

export const NOT_ALONE = 'A ghost is recorded from a game you play alone, and somebody else is in this lobby.';
export const NO_BUILD_TO_RECORD =
  'This game is not recorded as a ghost: the table is not running in the Castcade VPX build with 3D watch on. Start the table from Castcade with 3D watch set to on, then press Record a ghost again.';
export const NO_BALL_ENDS = 'This game is not recorded as a ghost: Castcade cannot read when a ball ends on this table, and a ghost is made of balls.';
export const WATCH_OFF = '3D watch is off in Castcade, so the ghost\'s table cannot be shown on yours.';
export const RADIO_WORDS = 'You can still play: the ghost\'s balls are then shown as scores on the scoreboard, without its table.';
export const LOADING_WORDS = 'The table is still loading in the Castcade VPX build.';

/** "Krobs' recorded ball 2": whose turn it is while the ghost is up. */
export function recordedBallLine(name: string, ball: number | null): string {
  const who = name.trim() || 'The ghost';
  const whose = /s$/i.test(who) ? `${who}'` : `${who}'s`;
  return ball === null ? `${whose} recorded ball` : `${whose} recorded ball ${ball}`;
}

/** The save dialog's default: `<player> - <table> - <date>.castghost`, with nothing a file name cannot hold. */
export function ghostFileName(player: string, table: string, recordedAt: string): string {
  // (A control character is white space to `\s` only in part: the rest are taken out by their code.)
  const clean = (s: string): string =>
    [...s]
      .map((c) => (c.charCodeAt(0) < 0x20 || '<>:"/\\|?*'.includes(c) ? ' ' : c))
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '');
  const date = /^\d{4}-\d{2}-\d{2}/.exec(recordedAt)?.[0] ?? 'undated';
  return `${clean(player).slice(0, 40) || 'Player'} - ${clean(table).slice(0, 80) || 'Table'} - ${date}.castghost`;
}

// ---------------------------------------------------------------------------------------- status --

/** The table of this PC that fits a ghost. */
export interface GhostLocalTable {
  path: string;
  name: string;
  /** `same_file`: the very file the ghost was recorded on. */
  how: TableMatchKind;
}

/** What the Match tab shows of ghosts. No score of a ghost is in it, in any state (ADR 0016 decision 2). */
export interface GhostStatus {
  /** Why the file that was picked cannot be played, each a sentence; null: nothing to say. */
  openErrors: string[] | null;
  play: {
    /** `opened`: read, waiting for Start. `starting`: the lobby is being opened. `lobby`: the ghost lobby is open. */
    state: 'opened' | 'starting' | 'lobby';
    /** The package's file name. */
    file: string;
    player: string;
    table: string;
    /** ISO 8601. */
    recordedAt: string;
    ballsPerGame: number;
    /** A voice track of the recorded player is inside (it is not played yet). */
    voice: boolean;
    /** This PC's table for it, by name; null: none was found. */
    localTable: string | null;
    /** One sentence about this PC's table. */
    tableLine: string;
    /** The ghost has its place in the lobby. */
    joined: boolean;
    /** What the ghost waits for before it takes its place; null: nothing, or it has joined. */
    waiting: string | null;
    /** The 3D view of the ghost's balls is not possible here, and why; `passed`: the player said to play anyway. Null: it is. */
    warning: { message: string; passed: boolean } | null;
    /** The ghost is up: the line, and Skip is on. */
    turn: { line: string } | null;
    /** Something went wrong that the player should know of. */
    problem: string | null;
  } | null;
  record: {
    /** Record a ghost can be pressed (this PC is alone in its own lobby). */
    offered: boolean;
    state: 'idle' | 'armed' | 'recording';
    /** The last game that could not be a ghost, or could not be saved: why. */
    failed: string | null;
    /** The last ghost that was saved: its file name. */
    saved: string | null;
    /** Recorded games that wait for Save ghost, newest first. */
    ready: Array<{ id: string; table: string; recordedAt: string; ballsPerGame: number }>;
  };
}

export interface GhostHost {
  status(): GhostStatus;
  onStatus(cb: (s: GhostStatus) => void): () => void;
  /** Play a ghost: the file picker, then `openFile`. Nothing picked: nothing changes. */
  open(): Promise<GhostStatus>;
  /** Read a package: its summary, or the sentences that say why it cannot be played (`status().openErrors`). */
  openFile(path: string): Promise<GhostStatus>;
  /** Put the opened ghost away (not while its lobby is open: close the lobby). */
  dismiss(): GhostStatus;
  /** Open the ghost lobby. Throws the sentence the tab shows. */
  start(): Promise<GhostStatus>;
  /** The one press that passes the 3D warning: the ghost joins and its balls are scores only. */
  playAnyway(): GhostStatus;
  /** End the ghost's ball that is being replayed, at its recorded score. Nothing while the ghost is not up. */
  skip(): GhostStatus;
  /** Record a ghost: the next game on this table, or not after all. Throws the sentence when it cannot be. */
  arm(on: boolean): GhostStatus;
  /** Save ghost: the save dialog, then the signed package. Throws the sentence the tab shows. */
  save(id: string): Promise<GhostStatus>;
  /** Delete a recorded game that waits for Save ghost. */
  discard(id: string): Promise<GhostStatus>;
  /** Castcade quits: the ghost, the replay and a recording that runs are closed. */
  stop(): Promise<void>;
}

/** The replay as this file uses it (`GhostReplayHost`; a fake in tests). */
export type GhostReplayLike = Pick<GhostReplayHost, 'prepare' | 'startTurn' | 'positionMs' | 'onTurnEnded' | 'skip' | 'close' | 'closed'>;

export interface GhostHostOptions {
  match: Pick<MatchHost, 'hostLocal' | 'isLocalLobby' | 'setLocalMembers' | 'setLocalLine' | 'status' | 'onStatus' | 'lobbyTable'>;
  /** The state stream's shell; null: this build has none (every ghost ball is then scores only). */
  stream3d: Pick<Stream3dHost, 'forkFacts' | 'setLocalPeer'> | null;
  witness: Pick<WitnessHost, 'status' | 'onEvent'>;
  /** This PC's name in a lobby and its match keys (`match-keys.json`); null: no keys yet. */
  identity(): { displayName: string; keys: KeyPair } | null;
  /** `<userData>/ghosts/pending`. */
  pendingDir: string;
  dialogs: {
    /** The file picker for a `.castghost`; null: cancelled. */
    openGhost(): Promise<string | null>;
    /** The save dialog with `defaultName`; null: cancelled. */
    saveGhost(defaultName: string): Promise<string | null>;
  };
  /** This PC's tables (the imported ones and the files in the tables folder). Absent: none is looked for. */
  tables?(): Promise<KnownTable[]>;
  /** A table file's SHA-256 (`launch/table-hash.ts`). */
  hashTable?(vpxPath: string): Promise<string | null>;
  /**
   * Open the lobby and start `tablePath` in VPX the way Host does (one step); `open` is the lobby's opening itself.
   * Absent: `open()` alone, and the player opens the table.
   */
  openLobby?(o: { tablePath: string | null; displayName: string; open(): Promise<MatchStatus> }): Promise<MatchStatus>;
  /** The replay server's worker; default `startGhostReplay`. */
  replay?(o: GhostReplayOptions): GhostReplayLike;
  /** The recorder's worker; default `startGhostRecorder`. */
  recorder?(o: GhostRecorderOptions): GhostRecorderLike;
  /** The ghost player's and the turn tracker's clock; default the wall clock (a recording needs it: `ghost-recording.ts`). */
  clock?: Clock;
  /** Test seams: the link inside the process (a test joins a stranger over it), and the turn tracker's wait for a ball's bonus. */
  bus?(): MemoryBus;
  settleMs?: number;
  appVersion: string;
  log: { info(line: string): void; warn(line: string): void };
}

// --------------------------------------------------------------------------- this PC's table --

/**
 * The table of this PC a ghost is played on: the recorded file when it is here (files nothing has hashed yet are
 * hashed, a few at most), else a copy of the same game by `find-table.ts`'s rules (ROM, name, title), also by the
 * recorded file's own name. Null: none.
 */
export async function findGhostTable(table: GhostManifest['table'], deps: { tables(): Promise<KnownTable[]>; hashTable?(vpxPath: string): Promise<string | null> }): Promise<GhostLocalTable | null> {
  const want: Pick<GameFingerprint, 'tableName' | 'tableHash' | 'romName'> = { tableName: table.title, tableHash: table.fileHash, romName: table.rom };
  const byFile = { ...want, tableName: table.fileName.replace(/\.vpx$/i, '') };
  let all = await deps.tables();
  if (deps.hashTable) {
    const unread = [...new Set([...unhashedCandidates(want, all), ...unhashedCandidates(byFile, all)])].slice(0, HASH_CANDIDATES_MAX);
    for (const t of unread) {
      const sha = await deps.hashTable(t.vpxPath).catch(() => null);
      if (sha) all = all.map((x) => (x === t ? { ...x, sha256: sha } : x));
    }
  }
  const m = findLocalTable(want, all) ?? findLocalTable(byFile, all);
  if (!m) return null;
  // The recorded file itself comes before an imported copy of the game: only on it can the ghost's table be shown.
  const pick = m.identical ?? m.table;
  return { path: pick.vpxPath, name: pick.infoName?.trim() || pick.tableId, how: m.identical ? 'same_file' : m.how };
}

function tableLine(table: GhostManifest['table'], local: GhostLocalTable | null, looked: boolean): string {
  if (local?.how === 'same_file') return `The table file this ghost was recorded on is on this PC: ${local.name}.`;
  if (local) return `Castcade found ${local.name} on this PC. It is not the file this ghost was recorded on, so the ghost's balls may be shown as scores only.`;
  const what = `${table.title} (${table.fileName})`;
  return looked
    ? `Castcade found no table for this ghost on this PC: ${what}. Put that table file in your tables folder and open the ghost again, or open the table in VPX yourself after Start.`
    : `This ghost is played on ${what}: open that table in VPX after Start.`;
}

// ----------------------------------------------------------------------------- pending games --

/** `recording.json`: what Save ghost needs of a recorded game, beside its `game.castrec`. */
interface PendingRecord {
  v: 1;
  ghostId: string;
  recordedAt: string;
  table: { title: string; fileName: string; filePath: string | null; fileHash: string | null; vpsGame: string | null; rom: string | null; stream: GhostManifest['table']['stream'] };
  ballsPerGame: number;
  turns: GhostTurn[];
  finalScore: number;
}

function parsePending(text: string, id: string): PendingRecord | null {
  try {
    const j = JSON.parse(text) as Partial<PendingRecord> | null;
    if (!j || j.v !== 1 || j.ghostId !== id || typeof j.recordedAt !== 'string' || !Array.isArray(j.turns) || typeof j.finalScore !== 'number' || typeof j.ballsPerGame !== 'number') return null;
    const t = j.table;
    if (!t || typeof t.title !== 'string' || typeof t.fileName !== 'string' || !t.stream || typeof t.stream.hash !== 'string') return null;
    return j as PendingRecord;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------- the host --

interface Play {
  path: string;
  file: string;
  manifest: GhostManifest;
  game: PackageMember;
  local: GhostLocalTable | null;
  looked: boolean;
  phase: 'opened' | 'starting' | 'lobby';
  ghostId: string;
  bus: MemoryBus | null;
  hostId: string | null;
  code: string | null;
  replay: GhostReplayLike | null;
  replayPort: number | null;
  ghost: GhostPlayer | null;
  passed: boolean;
  problem: string | null;
}

interface Rec {
  id: string;
  dir: string;
  tracker: TurnTracker;
  recording: GhostRecording;
  /** The recording is over and what it left is on disk, or gone. */
  settled: Promise<void>;
  facts: Omit<PendingRecord, 'turns' | 'finalScore' | 'recordedAt' | 'v'>;
}

export function createGhostHost(o: GhostHostOptions): GhostHost {
  const { match, witness, log } = o;
  const stream3d = o.stream3d;
  const clock = o.clock ?? realClock;
  const listeners = new Set<(s: GhostStatus) => void>();
  let stopped = false;

  let openErrors: string[] | null = null;
  let play: Play | null = null;

  let armed = false;
  let rec: Rec | null = null;
  let failed: string | null = null;
  let saved: string | null = null;
  let pending: PendingRecord[] = [];

  // ---- status ----

  /** The preflight as it stands: null when the ghost's table can be shown on this PC's. */
  const warningOf = (p: Play): { message: string; loading: boolean } | null => {
    const view = match.status().stream3d;
    if (view && view.setting !== 'auto') return { message: WATCH_OFF, loading: false };
    const facts = stream3d?.forkFacts() ?? null;
    const check = checkGhost(
      { manifestTable: p.manifest.table.stream, ballsPerGame: p.manifest.ballsPerGame },
      { fork: facts, speaksProtocols: [STREAM_PROTOCOL], lobbyBallsPerGame: p.manifest.ballsPerGame },
    );
    if (check.ok) return null;
    // The build was started for this lobby and has not said hello yet, or dropped off for a moment: not a verdict.
    const loading = facts === null && view !== null && (view.expecting || view.reconnecting);
    return { message: check.message, loading };
  };

  const lobbyTable = (): GameFingerprint | null => {
    const t = match.lobbyTable()?.game ?? null;
    return t && t.tableName.trim() !== '' && isTableOpen(t) ? t : null;
  };

  const ghostUp = (p: Play, st: MatchStatus): { ball: number | null } | null => {
    const panel = st.panel;
    return p.ghost && panel && panel.phase === 'playing' && panel.playerUp === p.ghostId ? { ball: panel.ball } : null;
  };

  const alone = (st: MatchStatus): boolean => st.role === 'host' && st.lobby !== null && st.lobby.members.length === 1 && !match.isLocalLobby();

  const status = (): GhostStatus => {
    const st = match.status();
    const p = play;
    let shown: GhostStatus['play'] = null;
    if (p) {
      const m = p.manifest;
      const inLobby = p.phase === 'lobby';
      const joined = p.ghost?.isJoined ?? false;
      const w = inLobby ? warningOf(p) : null;
      const table = inLobby ? lobbyTable() : null;
      const up = inLobby ? ghostUp(p, st) : null;
      shown = {
        state: p.phase,
        file: p.file,
        player: m.player.displayName,
        table: m.table.title,
        recordedAt: m.recordedAt,
        ballsPerGame: m.ballsPerGame,
        voice: m.audio.voice !== undefined,
        localTable: p.local?.name ?? null,
        tableLine: tableLine(m.table, p.local, p.looked),
        joined,
        waiting: !inLobby || p.ghost ? null : table === null ? `The ghost takes its place once ${p.local?.name ?? m.table.title} is open on this PC.` : w?.loading ? LOADING_WORDS : null,
        warning: w && !w.loading && table !== null ? { message: `${w.message} ${RADIO_WORDS}`, passed: p.passed } : null,
        turn: up ? { line: recordedBallLine(m.player.displayName, up.ball) } : null,
        problem: p.problem,
      };
    }
    return {
      openErrors,
      play: shown,
      record: {
        offered: !rec && alone(st),
        state: rec ? 'recording' : armed ? 'armed' : 'idle',
        failed,
        saved,
        ready: pending.map((r) => ({ id: r.ghostId, table: r.table.title, recordedAt: r.recordedAt, ballsPerGame: r.ballsPerGame })),
      },
    };
  };

  let lastSaid = '';
  const emit = (): void => {
    if (stopped) return;
    const s = status();
    const text = JSON.stringify(s);
    if (text === lastSaid) return;
    lastSaid = text;
    for (const l of [...listeners]) l(s);
  };

  // ---- play a ghost ----

  /** What a problem of the ghost player means for the person, when it means anything to them. */
  const problemWords = (p: GhostProblem): string | null => {
    switch (p.kind) {
      case 'refused':
        return 'The ghost could not take its place in the lobby. Close the lobby and start the ghost again.';
      case 'recording':
        return 'This recording and this match do not fit together: the ghost may end its balls at once. Close the lobby and open the ghost again.';
      case 'replay':
        return 'A recorded ball could not be replayed: it was ended at once, with its recorded score.';
      default:
        return null;
    }
  };

  const seat = (p: Play): void => {
    if (p.ghost || p.phase !== 'lobby' || !p.bus || !p.replay || p.code === null || p.hostId === null) return;
    const table = lobbyTable();
    if (!table) return;
    const w = warningOf(p);
    if (w && (w.loading || !p.passed)) return;
    const m = p.manifest;
    const ghost = new GhostPlayer({
      transport: p.bus.transport(p.ghostId),
      lobbyCode: p.code,
      hostId: p.hostId,
      displayName: ghostDisplayName(m.player.displayName),
      // The lobby's own table, as its PC picked it: the ghost is a recording of that table, not a second copy of it.
      game: table,
      turns: m.turns,
      ballsPerGame: m.ballsPerGame,
      replay: p.replay,
      clock,
      companionVersion: o.appVersion.slice(0, 32),
      onProblem: (problem) => {
        log.warn(`ghost: ${problem.kind}: ${problem.message}`);
        const words = problemWords(problem);
        if (words && play === p) {
          p.problem = words;
          emit();
        }
      },
    });
    p.ghost = ghost;
    log.info(`ghost: the ghost takes its place in the lobby ${p.code}${w ? ' (its table cannot be shown here: its balls are scores only)' : ''}`);
    ghost.join();
  };

  /** Everything a ghost lobby held, given back. Safe to call twice. */
  const endPlay = async (why: string): Promise<void> => {
    const p = play;
    if (!p || p.phase === 'opened') return;
    play = null;
    log.info(`ghost: the ghost lobby is over (${why})`);
    try {
      p.ghost?.close();
    } catch (e) {
      log.warn(`ghost: closing the ghost: ${describeError(e)}`);
    }
    stream3d?.setLocalPeer(p.ghostId, null);
    match.setLocalLine(null);
    match.setLocalMembers([]);
    const replay = p.replay;
    if (replay) {
      // The worker thread must end: waited for, but never for ever.
      let timer: ReturnType<typeof setTimeout> | null = null;
      const gone = await Promise.race([replay.closed().then(() => true, () => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), REPLAY_CLOSE_WAIT_MS)))]);
      if (timer !== null) clearTimeout(timer);
      if (!gone) log.warn('ghost: the replay did not close in time');
    }
    emit();
  };

  /** The ghost lobby follows the match host: its table, the preflight, whose turn it is, its end. */
  const follow = (): void => {
    const p = play;
    if (p && p.phase === 'lobby') {
      const st = match.status();
      if (st.role === 'none' || st.code !== p.code || !match.isLocalLobby()) {
        void endPlay('the lobby was closed');
        return;
      }
      seat(p);
      const up = ghostUp(p, st);
      match.setLocalLine(up ? recordedBallLine(p.manifest.player.displayName, up.ball) : null);
      if (p.bus && p.bus.trace.length > BUS_TRACE_MAX) p.bus.trace.length = 0;
    }
    if (rec && match.status().phase !== 'lobby') rec.recording.cancel(match.status().role === 'none' ? 'The lobby was closed before the game ended, so it was not saved as a ghost.' : 'A match began before the game ended, so it was not saved as a ghost.');
    if (armed && !alone(match.status())) armed = false;
    emit();
  };
  const offMatch = match.onStatus(() => follow());

  const openFile = async (path: string): Promise<GhostStatus> => {
    if (play && play.phase !== 'opened') throw new Error('Close the ghost lobby first.');
    openErrors = null;
    const file = win32.basename(path);
    let r: Awaited<ReturnType<typeof readPackage>>;
    try {
      r = await readPackage(path);
    } catch (e) {
      r = { ok: false, errors: [`Castcade could not read this file: ${describeError(e)}`] };
    }
    if (r.ok && !r.members[GAME_NAME]) r = { ok: false, errors: ['This ghost holds no recorded game.'] };
    if (r.ok) {
      // A recording of a stream this app cannot replay is said now, not at the first ball.
      const v = checkGhost({ manifestTable: r.manifest.table.stream, ballsPerGame: r.manifest.ballsPerGame }, { fork: null, speaksProtocols: [STREAM_PROTOCOL], lobbyBallsPerGame: r.manifest.ballsPerGame });
      if (!v.ok && v.reason === 'stream_version') r = { ok: false, errors: [v.message] };
    }
    if (!r.ok) {
      play = null;
      openErrors = r.errors;
      log.info(`ghost: ${file} cannot be played: ${r.errors.join(' ')}`);
      emit();
      return status();
    }
    const m = r.manifest;
    let local: GhostLocalTable | null = null;
    const tables = o.tables;
    if (tables) {
      local = await findGhostTable(m.table, { tables, hashTable: o.hashTable }).catch((e: unknown) => {
        log.warn(`ghost: this PC's tables could not be looked through: ${describeError(e)}`);
        return null;
      });
    }
    play = { path, file, manifest: m, game: r.members[GAME_NAME] as PackageMember, local, looked: tables !== undefined, phase: 'opened', ghostId: ghostPlayerId(m.ghostId), bus: null, hostId: null, code: null, replay: null, replayPort: null, ghost: null, passed: false, problem: null };
    log.info(`ghost: ${file} opened: recorded on ${m.table.fileName}, ${m.ballsPerGame} balls, ${m.turns.length} turns; this PC's table: ${local ? `${local.name} (${local.how === 'same_file' ? 'the recorded file' : 'another file of the game'})` : 'none found'}`);
    emit();
    return status();
  };

  const start = async (): Promise<GhostStatus> => {
    const p = play;
    if (!p || p.phase !== 'opened') throw new Error('Open a ghost first.');
    if (match.status().role !== 'none') throw new Error('Leave the lobby you are in first.');
    const m = p.manifest;
    p.phase = 'starting';
    p.problem = null;
    emit();
    const bus = o.bus ? o.bus() : new MemoryBus();
    const makeReplay = o.replay ?? startGhostReplay;
    const replay = makeReplay({ source: { path: p.path, offset: p.game.offset, bytes: p.game.bytes }, turns: m.turns, log: { info: (l) => log.info(`ghost: replay: ${l}`), warn: (l) => log.warn(`ghost: replay: ${l}`) } });
    p.bus = bus;
    p.replay = replay;
    const undo = async (): Promise<void> => {
      stream3d?.setLocalPeer(p.ghostId, null);
      match.setLocalMembers([]);
      replay.close();
      await replay.closed().catch(() => undefined);
      p.bus = null;
      p.replay = null;
      p.code = null;
      p.phase = 'opened';
      emit();
    };
    try {
      // Before any match, and before the ghost joins: the recording is indexed, its first turn read, the port open.
      const ready = await replay.prepare();
      p.replayPort = ready.port;
      if (ready.problem) log.warn(`ghost: the recording is not whole: ${ready.problem}`);
      // Before the ghost joins: nothing is ever opened towards it (the voice, the video, a tunnel).
      match.setLocalMembers([p.ghostId]);
      stream3d?.setLocalPeer(p.ghostId, { port: ready.port, caps: { build: m.table.stream.build, partCount: m.table.stream.partCount, hash: m.table.stream.hash }, name: ghostDisplayName(m.player.displayName) });
      // This PC's name as its lobbies have it (the keys may not exist before the first lobby; the name does).
      const me = match.status();
      const displayName = me.settings.displayName ?? me.defaultName;
      const open = (): Promise<MatchStatus> =>
        match.hostLocal({
          displayName,
          ballsPerGame: m.ballsPerGame,
          ballEndTimeoutMs: ghostLobbyOptions(m.turns).ballEndTimeoutMs,
          link: (localId) => {
            p.hostId = localId;
            return bus.transport(localId);
          },
        });
      const st = await (o.openLobby ? o.openLobby({ tablePath: p.local?.path ?? null, displayName, open }) : open());
      if (!st.code || !match.isLocalLobby()) throw new Error('The lobby could not be opened.');
      p.code = st.code;
      p.phase = 'lobby';
      log.info(`ghost: the ghost lobby ${st.code} is open; the replay listens on loopback port ${ready.port}`);
    } catch (e) {
      await undo();
      throw new Error(describeError(e), { cause: e });
    }
    follow();
    return status();
  };

  // ---- record a ghost ----

  const refuseRecording = (sentence: string): void => {
    failed = sentence;
    log.info(`ghost: ${sentence}`);
    emit();
  };

  const prune = async (): Promise<void> => {
    pending.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
    for (const old of pending.splice(PENDING_MAX)) {
      log.info(`ghost: the recorded game of ${old.recordedAt} is deleted: ${PENDING_MAX} wait for Save ghost at most`);
      await rm(join(o.pendingDir, old.ghostId), { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const finish = async (r: Rec, outcome: GhostRecordingOutcome): Promise<void> => {
    if (rec === r) rec = null;
    r.tracker.close();
    for (const line of outcome.problems) log.warn(`ghost: recording: ${line}`);
    if (!outcome.ok) {
      await rm(r.dir, { recursive: true, force: true }).catch(() => undefined);
      refuseRecording(outcome.reason);
      return;
    }
    const record: PendingRecord = {
      v: 1,
      ...r.facts,
      table: { ...r.facts.table, stream: { ...r.facts.table.stream, build: outcome.build } },
      recordedAt: new Date(outcome.firstChunkWallMs).toISOString(),
      turns: outcome.turns,
      finalScore: outcome.finalScore,
    };
    try {
      await mkdir(r.dir, { recursive: true });
      await writeFile(join(r.dir, RECORDING_FILE), `${JSON.stringify(record, null, 2)}\n`);
    } catch (e) {
      await rm(r.dir, { recursive: true, force: true }).catch(() => undefined);
      refuseRecording(`The recorded game could not be kept on this PC: ${describeError(e)}`);
      return;
    }
    pending.unshift(record);
    await prune();
    failed = null;
    log.info(`ghost: a game on ${record.table.fileName} was recorded as a ghost (${record.turns.length} turns, ${outcome.recorder.bytes} bytes); it waits for Save ghost`);
    emit();
  };

  const begin = (ev: Extract<GameEvent, { kind: 'game_start' }>): void => {
    armed = false;
    saved = null;
    const st = match.status();
    if (!alone(st)) return refuseRecording(`This game is not recorded as a ghost. ${NOT_ALONE}`);
    const fork = stream3d?.forkFacts() ?? null;
    const port = fork?.streamPort ?? null;
    if (!fork || port === null || st.stream3d?.setting === 'off') return refuseRecording(NO_BUILD_TO_RECORD);
    const ws = witness.status();
    if (ws.ballEnds === false) return refuseRecording(NO_BALL_ENDS);
    const id = randomUUID();
    const dir = join(o.pendingDir, id);
    const filePath = ws.currentIdentity?.filePath ?? null;
    const title = ws.currentIdentity?.tableInfo?.tableName?.trim() || ws.currentTable?.trim() || 'Table';
    const fileName = filePath ? win32.basename(filePath) : `${ws.currentTable?.trim() || 'table'}.vpx`;
    const sha = ws.currentIdentity?.sha256?.toLowerCase() ?? null;
    const ballsPerGame = st.panel?.ballsPerGame || st.settings.ballsPerGame;
    const makeRecorder = o.recorder ?? startGhostRecorder;
    const recorder = makeRecorder({ port, partCount: fork.partCount, hash: fork.hash, tableFile: fileName, companionBuild: `castcade ${o.appVersion}`.slice(0, 60), file: join(dir, GAME_NAME) });
    recorder.onProblem((text) => log.warn(`ghost: recorder: ${text}`));
    const tracker = new TurnTracker({ clock, ballsPerGame, ...(o.settleMs !== undefined ? { settleMs: o.settleMs } : {}) });
    const recording = new GhostRecording({ source: tracker, recorder, castrecPath: join(dir, GAME_NAME) });
    const r: Rec = {
      id,
      dir,
      tracker,
      recording,
      settled: Promise.resolve(),
      facts: {
        ghostId: id,
        table: { title, fileName, filePath, fileHash: sha && /^[0-9a-f]{64}$/.test(sha) ? sha : null, vpsGame: ws.currentIdentity?.vpsGame?.id ?? null, rom: null, stream: { protocol: STREAM_PROTOCOL, partCount: fork.partCount, hash: fork.hash, build: fork.build } },
        ballsPerGame,
      },
    };
    rec = r;
    failed = null;
    log.info(`ghost: recording this game on ${fileName} as a ghost (${ballsPerGame} balls), from the stream on loopback port ${port}`);
    r.settled = recording.done.then((outcome) => finish(r, outcome)).catch((e: unknown) => log.warn(`ghost: the recording's end: ${describeError(e)}`));
    tracker.feed(ev);
    // The ROM, for the challenger's search of their own tables: from this PC's table list, when the file is in it.
    if (filePath && o.tables) {
      void o.tables().then(
        (all) => {
          const t = all.find((k) => k.vpxPath.toLowerCase() === filePath.toLowerCase());
          if (t?.rom) r.facts.table.rom = t.rom;
        },
        () => undefined,
      );
    }
    emit();
  };

  const offWitness = witness.onEvent((ev, meta) => {
    if (stopped) return;
    if (rec) {
      rec.tracker.feed(ev);
      return;
    }
    // A game that began before Castcade was looking (the journal's backlog) is not one to record from its start.
    if (!armed || ev.kind !== 'game_start' || meta?.backlog === true) return;
    begin(ev);
  });

  const loadPending = async (): Promise<void> => {
    const names = await readdir(o.pendingDir).catch(() => [] as string[]);
    const found: PendingRecord[] = [];
    for (const id of names) {
      if (rec?.id === id) continue;
      const r = parsePending(await readFile(join(o.pendingDir, id, RECORDING_FILE), 'utf8').catch(() => ''), id);
      // A folder with no whole record is what a crash left of a recording: nothing can be made of it.
      if (r) found.push(r);
      else await rm(join(o.pendingDir, id), { recursive: true, force: true }).catch(() => undefined);
    }
    pending = [...pending, ...found.filter((r) => !pending.some((x) => x.ghostId === r.ghostId))];
    await prune();
    emit();
  };
  const loaded = loadPending().catch((e: unknown) => log.warn(`ghost: the recorded games could not be listed: ${describeError(e)}`));

  /** The package's members beside the manifest: the game, and later the two sound tracks (WORK A19.7). */
  const membersOf = (dir: string): { members: MemberSource[]; audio: GhostManifest['audio'] } => ({ members: [fileMember(GAME_NAME, join(dir, GAME_NAME))], audio: {} });

  const save = async (id: string): Promise<GhostStatus> => {
    await loaded;
    const r = pending.find((x) => x.ghostId === id);
    if (!r) throw new Error('That recorded game is not on this PC any more.');
    const who = o.identity();
    if (!who) throw new Error('Castcade has no match keys on this PC yet: open a lobby once, then save the ghost.');
    const path = await o.dialogs.saveGhost(ghostFileName(who.displayName, r.table.title, r.recordedAt));
    if (!path) return status();
    const dir = join(o.pendingDir, id);
    const fileHash = r.table.fileHash ?? (r.table.filePath && o.hashTable ? await o.hashTable(r.table.filePath).catch(() => null) : null) ?? ZERO_SHA256;
    const parts = membersOf(dir);
    const draft: GhostManifestDraft = {
      format: GHOST_FORMAT,
      ghostId: r.ghostId,
      recordedAt: r.recordedAt,
      player: { displayName: who.displayName, publicKey: who.keys.publicKeyB64 },
      table: { title: r.table.title, fileName: r.table.fileName, fileHash, vpsGame: r.table.vpsGame, rom: r.table.rom, stream: r.table.stream },
      ballsPerGame: r.ballsPerGame,
      turns: r.turns,
      finalScore: r.finalScore,
      audio: parts.audio,
      witness: { scoreRef: null },
    };
    try {
      await writePackage(path, { manifest: draft, members: parts.members, privateKey: who.keys.privateKey });
    } catch (e) {
      const why = e instanceof GhostPackageError ? e.errors.join(' ') : describeError(e);
      log.warn(`ghost: the ghost could not be saved: ${why}`);
      throw new Error(`The ghost could not be saved: ${why}`, { cause: e });
    }
    pending = pending.filter((x) => x !== r);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    saved = win32.basename(path);
    failed = null;
    log.info(`ghost: the ghost was saved as ${saved}`);
    emit();
    return status();
  };

  return {
    status,
    onStatus(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    async open() {
      const path = await o.dialogs.openGhost();
      return path ? openFile(path) : status();
    },
    openFile,
    dismiss() {
      openErrors = null;
      if (play?.phase === 'opened') play = null;
      emit();
      return status();
    },
    start,
    playAnyway() {
      const p = play;
      if (p && p.phase === 'lobby' && !p.ghost) {
        p.passed = true;
        log.info('ghost: the player plays without the 3D view of the ghost\'s table');
        follow();
      }
      return status();
    },
    skip() {
      const p = play;
      if (p && p.phase === 'lobby' && p.replay && ghostUp(p, match.status())) {
        log.info('ghost: the recorded ball is skipped');
        p.replay.skip();
      }
      return status();
    },
    arm(on) {
      if (!on) armed = false;
      else if (!rec) {
        if (!alone(match.status())) throw new Error(match.status().role === 'none' || match.isLocalLobby() ? 'Open a lobby of your own first: a ghost is recorded from a game you play alone in it.' : NOT_ALONE);
        armed = true;
        failed = null;
        saved = null;
        log.info('ghost: the next game on this PC\'s table is recorded as a ghost');
      }
      emit();
      return status();
    },
    save,
    async discard(id) {
      await loaded;
      const r = pending.find((x) => x.ghostId === id);
      if (r) {
        pending = pending.filter((x) => x !== r);
        await rm(join(o.pendingDir, id), { recursive: true, force: true }).catch(() => undefined);
        log.info(`ghost: the recorded game of ${r.recordedAt} was deleted`);
      }
      emit();
      return status();
    },
    async stop() {
      offMatch();
      offWitness();
      const r = rec;
      if (r) {
        r.recording.cancel('Castcade was closed before the game ended, so it was not saved as a ghost.');
        await r.settled;
      }
      const p = play;
      if (p && p.phase !== 'opened') await endPlay('Castcade quits');
      else if (p?.replay) p.replay.close();
      stopped = true;
      listeners.clear();
    },
  };
}
