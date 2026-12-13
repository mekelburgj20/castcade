/**
 * Ghost match in the app (ADR 0016, docs/design/ghost-match.md §3, §5; WORK A19.6, and its sound, A19.5): the two flows of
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
 * **Sound** (§3.4, §5.5; `media/ghost-sound.ts`). The state stream carries none, so the panel page records the
 * table's sound and, when the player turned it on ("Record my voice too"), their voice, **one file per turn and
 * track**: a take is started with the recording and again at every turn boundary (the recorder that is handed to
 * `GhostRecording` is wrapped for that), the page says when each of its recorders started on the wall clock, and its
 * pieces are written here as they come (`table-NN.webm`, `voice-NN.webm` in the pending folder). At the game's end
 * each turn's entry gets its `offsetMs` (the recorder's start minus the turn's KEYFRAME); the files of a turn that
 * was never finished are deleted. Sound never fails a ghost: a track that could not be recorded is left out and the
 * tab says so. The voice exists only in the pending folder and in a package the player saved with it ("Save without
 * my voice" leaves it out). On the challenger's side each recorded turn's files are read out of the package where
 * they lie and handed to the page when the replay has started the turn, with where the turn's clock stands; the
 * turn's end, Skip and the lobby's end stop them.
 *
 * No Electron here: the dialogs, the folders, the table lists and the two worker threads' factories are handed in.
 */
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, type WriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import type { GameFingerprint } from '@castcade/protocol';
import { GhostPlayer, ghostDisplayName, ghostLobbyOptions, ghostPlayerId, type GhostProblem } from '../ghost/ghost-player.js';
import { GhostRecording, type GhostRecorderLike, type GhostRecordingOutcome } from '../ghost/ghost-recording.js';
import { fileMember, GAME_NAME, GHOST_FORMAT, GhostPackageError, readPackage, soundMemberName, writePackage, type GhostAudioKind, type GhostAudioTurns, type GhostManifest, type GhostManifestDraft, type MemberSource, type PackageMember } from '../ghost/package.js';
import { checkGhost } from '../ghost/preflight.js';
import { startGhostRecorder, type GhostRecorderOptions } from '../ghost/recorder-host.js';
import { startGhostReplay, type GhostReplayHost, type GhostReplayOptions } from '../ghost/replay.js';
import { STREAM_PROTOCOL } from '../ghost/stream-wire.js';
import { TurnTracker } from '../ghost/turn-tracker.js';
import type { GhostReplay, GhostTurn } from '../ghost/types.js';
import { findLocalTable, HASH_CANDIDATES_MAX, unhashedCandidates, type TableMatchKind } from '../launch/find-table.js';
import type { KnownTable } from '../launch/known-tables.js';
import { realClock, type Clock } from '../match/clock.js';
import type { KeyPair } from '../match/keys.js';
import { MemoryBus } from '../match/transport.js';
import { ghostOffsetMs, type GhostPlayTrack, type GhostRecordEvent, type GhostSoundPort, type GhostTakeStarted } from '../media/ghost-sound.js';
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
/** How long the last pieces of a recording's sound files are waited for once the page's recorders were told to stop. */
const SOUND_END_WAIT_MS = 3000;
/** A turn's sound file larger than this is not played (the table's sound of a ball of ten hours). */
const SOUND_PLAY_MAX_BYTES = 256 * 1024 * 1024;
const SOUND_KINDS: readonly GhostAudioKind[] = ['table', 'voice'];

// ------------------------------------------------------------------------------------- sentences --

export const NOT_ALONE = 'A ghost is recorded from a game you play alone, and somebody else is in this lobby.';
export const NO_BUILD_TO_RECORD =
  'This game is not recorded as a ghost: the table is not running in the Castcade VPX build with 3D watch on. Start the table from Castcade with 3D watch set to on, then press Record a ghost again.';
export const NO_BALL_ENDS = 'This game is not recorded as a ghost: Castcade cannot read when a ball ends on this table, and a ghost is made of balls.';
export const WATCH_OFF = '3D watch is off in Castcade, so the ghost\'s table cannot be shown on yours.';
export const RADIO_WORDS = 'You can still play: the ghost\'s balls are then shown as scores on the scoreboard, without its table.';
export const LOADING_WORDS = 'The table is still loading in the Castcade VPX build.';
export const NO_SOUND_HERE = 'This ghost was recorded without sound: Castcade cannot record sound on this PC.';
export const NO_TABLE_SOUND = "This ghost was recorded without the table's sound: Castcade could not record it on this PC.";
export const NO_VOICE_RECORDED = 'Your voice was not recorded: Castcade could not record your microphone.';

/** What a recorded game lacks of its sound, in sentences for the tab; null: nothing. `voice`: the player asked for it. */
export function soundNote(turns: number, missing: { table: number; voice: number }, voice: boolean, canRecord: boolean): string | null {
  if (!canRecord) return NO_SOUND_HERE;
  const of = (n: number): string => `${n} of its ${turns} turns`;
  const lines: string[] = [];
  if (missing.table >= turns) lines.push(NO_TABLE_SOUND);
  else if (missing.table > 0) lines.push(`The table's sound of ${of(missing.table)} is missing from this ghost.`);
  if (voice && missing.voice >= turns) lines.push(NO_VOICE_RECORDED);
  else if (voice && missing.voice > 0) lines.push(`Your voice is missing from ${of(missing.voice)}.`);
  return lines.length > 0 ? lines.join(' ') : null;
}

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
    /** A voice track of the recorded player is inside: it plays with the ghost's balls. */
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
    /** "Record my voice too": the player's choice for the games recorded from now on (off until they turn it on). */
    voice: boolean;
    /** The game being recorded is recorded with the player's voice: the tab's mark. */
    recordingVoice: boolean;
    /**
     * Recorded games that wait for Save ghost, newest first. `voice`: the player's voice is in it (Save ghost then
     * offers to leave it out). `sound`: what it lacks of its sound, in sentences; null: nothing.
     */
    ready: Array<{ id: string; table: string; recordedAt: string; ballsPerGame: number; voice: boolean; sound: string | null }>;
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
  /** "Record my voice too": kept for the games recorded from now on; a recording that runs is not changed. */
  setRecordVoice(on: boolean): GhostStatus;
  /**
   * Save ghost: the save dialog, then the signed package. `voice: false` ("Save without my voice"): the voice track
   * is left out of the package, and goes with the pending folder. Throws the sentence the tab shows.
   */
  save(id: string, opts?: { voice?: boolean }): Promise<GhostStatus>;
  /** Delete a recorded game that waits for Save ghost. */
  discard(id: string): Promise<GhostStatus>;
  /** Castcade quits: the ghost, the replay and a recording that runs are closed. */
  stop(): Promise<void>;
}

/** The replay as this file uses it (`GhostReplayHost`; a fake in tests). */
export type GhostReplayLike = Pick<GhostReplayHost, 'prepare' | 'startTurn' | 'positionMs' | 'onTurnEnded' | 'skip' | 'close' | 'closed'>;

export interface GhostHostOptions {
  match: Pick<MatchHost, 'hostLocal' | 'isLocalLobby' | 'setLocalMembers' | 'setLocalLine' | 'setLocalSkip' | 'setGhostRecording' | 'setLobbyPanelQuiet' | 'status' | 'onStatus' | 'lobbyTable'>;
  /** A ghost's sound on the panel page (`RtcHost.ghostSound`); absent or null: ghosts are recorded and played without sound. */
  sound?: GhostSoundPort | null;
  /** "Record my voice too", kept in this PC's media settings; absent: the voice is never recorded. */
  recordVoice?: { get(): boolean; set(on: boolean): void };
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
  /** The sound files beside the game, as the manifest will name them (absent: a game recorded without sound). */
  audio?: GhostManifest['audio'];
  /** What the game lacks of its sound, in sentences. */
  soundNote?: string | null;
}

function parsePending(text: string, id: string): PendingRecord | null {
  try {
    const j = JSON.parse(text) as Partial<PendingRecord> | null;
    if (!j || j.v !== 1 || j.ghostId !== id || typeof j.recordedAt !== 'string' || !Array.isArray(j.turns) || typeof j.finalScore !== 'number' || typeof j.ballsPerGame !== 'number') return null;
    const t = j.table;
    if (!t || typeof t.title !== 'string' || typeof t.fileName !== 'string' || !t.stream || typeof t.stream.hash !== 'string') return null;
    if (j.audio !== undefined && (typeof j.audio !== 'object' || j.audio === null)) return null;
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
  /** Every member of the package, where it lies in the file: the turns' sound files are read from there. */
  members: Record<string, PackageMember>;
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
  /** Counts the turns whose sound was started and stopped: a file read for a turn that is over by then is not played. */
  soundSerial: number;
  offSound: (() => void) | null;
}

/** One sound file of a recording as it is written: a turn's take of a track. */
interface SoundFile {
  kind: GhostAudioKind;
  /** The turn, from 0. */
  turn: number;
  path: string;
  stream: WriteStream;
  bytes: number;
  failed: string | null;
  ended: boolean;
  /** The page said the file is whole, or the recording's end closed it. */
  whole: Promise<void>;
  markWhole(): void;
  /** The file is closed on disk. */
  closed: Promise<void>;
}

/** The sound of a recording that runs. */
interface RecSound {
  port: GhostSoundPort;
  /** The player asked for their voice. */
  voice: boolean;
  /** Whether the voice is in fact being recorded; null until the first take has answered. */
  voiceLive: boolean | null;
  /** The page's number of this recording's first take: takes are numbered through a run, so that a late word of another recording is never taken for this one's. */
  base: number;
  /** `takes[i]`: turn `i`'s take, as the page answered it (never rejects). */
  takes: Array<Promise<GhostTakeStarted>>;
  files: Map<string, SoundFile>;
  off: () => void;
}

interface Rec {
  id: string;
  dir: string;
  tracker: TurnTracker;
  recording: GhostRecording;
  /** The recording is over and what it left is on disk, or gone. */
  settled: Promise<void>;
  facts: Omit<PendingRecord, 'turns' | 'finalScore' | 'recordedAt' | 'v' | 'audio' | 'soundNote'>;
  /** Null: this game is recorded without sound (no page to record it, or this PC cannot). */
  sound: RecSound | null;
  /** This PC said it cannot record sound at all. */
  soundRefused: boolean;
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
  /** The next take's number on the page (`RecSound.base`). */
  let nextTake = 0;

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
        voice: m.audio.voice?.some((t) => t !== null) ?? false,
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
        voice: o.recordVoice?.get() ?? false,
        recordingVoice: rec?.sound ? rec.sound.voice && rec.sound.voiceLive !== false : false,
        ready: pending.map((r) => ({ id: r.ghostId, table: r.table.title, recordedAt: r.recordedAt, ballsPerGame: r.ballsPerGame, voice: r.audio?.voice?.some((t) => t !== null) ?? false, sound: r.soundNote ?? null })),
      },
    };
  };

  let lastSaid = '';
  const emit = (): void => {
    if (stopped) return;
    // A19.17: from Record a ghost to the recorded game's end the lobby's panel stays out of the headset (the game's
    // start, the lobby's own lines), as it does in a ghost lobby: the menu key opens it.
    match.setLobbyPanelQuiet(armed || rec !== null);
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

  // ---- a recorded turn's sound ----

  const readMember = async (path: string, m: PackageMember): Promise<Uint8Array> => {
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(m.bytes);
      const { bytesRead } = await fh.read(buf, 0, m.bytes, m.offset);
      if (bytesRead !== m.bytes) throw new Error('the ghost file is shorter than it was when it was opened');
      return buf;
    } finally {
      await fh.close();
    }
  };

  /** Turn `index`'s sound files, read out of the package where they lie; a turn without one plays silently. */
  const turnTracks = async (p: Play, index: number): Promise<{ table: GhostPlayTrack | null; voice: GhostPlayTrack | null }> => {
    const out: { table: GhostPlayTrack | null; voice: GhostPlayTrack | null } = { table: null, voice: null };
    for (const kind of SOUND_KINDS) {
      const t = p.manifest.audio[kind]?.[index] ?? null;
      const m = t ? p.members[t.file] : undefined;
      if (!t || !m || m.bytes === 0) continue;
      if (m.bytes > SOUND_PLAY_MAX_BYTES) {
        log.warn(`ghost: sound: ${t.file} is too large to play (${m.bytes} bytes)`);
        continue;
      }
      out[kind] = { bytes: await readMember(p.path, m), offsetMs: t.offsetMs };
    }
    return out;
  };

  /**
   * The replay has started turn `index`: its sound starts with it. Where the turn's clock stands is read now, with
   * this PC's wall clock (a turn that follows on from the one before starts a little way in); the page works out
   * from the two where each file has to be (`media/ghost-sound.ts`).
   */
  const startSound = (p: Play, replay: GhostReplayLike, index: number, serial: number): void => {
    const sound = o.sound;
    // (The serial is the one taken when the turn was asked for: a turn that ended meanwhile has moved it on.)
    if (!sound || play !== p || p.soundSerial !== serial) return;
    const at = Date.now();
    const positionMs = replay.positionMs();
    void turnTracks(p, index).then(
      (f) => {
        // Skipped, ended or closed while the files were read: nothing of this turn plays any more.
        if (play !== p || p.soundSerial !== serial || (!f.table && !f.voice)) return;
        log.info(`ghost: sound: recorded turn ${index + 1}: ${[f.table ? 'the table\'s sound' : null, f.voice ? 'the voice' : null].filter((x) => x !== null).join(' and ')}`);
        sound.play({ turn: index, at, positionMs, table: f.table, voice: f.voice });
      },
      (e: unknown) => log.warn(`ghost: sound: recorded turn ${index + 1} plays without sound: ${describeError(e)}`),
    );
  };

  /** The turn is over (its recorded end, Skip, the lobby's end): what plays fades out. */
  const stopSound = (p: Play): void => {
    p.soundSerial++;
    o.sound?.stopPlay();
  };

  /** The replay as the ghost player drives it, with each turn's sound started behind the turn. */
  const withSound = (p: Play, replay: GhostReplayLike): GhostReplay => ({
    startTurn: (index) => {
      const serial = ++p.soundSerial;
      return replay.startTurn(index).then(() => startSound(p, replay, index, serial));
    },
    positionMs: () => replay.positionMs(),
    onTurnEnded: (cb) => replay.onTurnEnded(cb),
    skip: () => replay.skip(),
    close: () => replay.close(),
  });

  /** Skip, from the Match tab and from the in-game menu: the recorded ball that is being replayed ends now. */
  const skipNow = (): void => {
    const p = play;
    if (p && p.phase === 'lobby' && p.replay && ghostUp(p, match.status())) {
      log.info('ghost: the recorded ball is skipped');
      p.replay.skip();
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
      replay: withSound(p, p.replay),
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
    stopSound(p);
    p.offSound?.();
    p.offSound = null;
    stream3d?.setLocalPeer(p.ghostId, null);
    match.setLocalSkip(null);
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
      // After the line: the menu's Skip names the recorded ball by it.
      match.setLocalSkip(up ? skipNow : null);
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
    play = { path, file, manifest: m, game: r.members[GAME_NAME] as PackageMember, members: r.members, soundSerial: 0, offSound: null, local, looked: tables !== undefined, phase: 'opened', ghostId: ghostPlayerId(m.ghostId), bus: null, hostId: null, code: null, replay: null, replayPort: null, ghost: null, passed: false, problem: null };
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
    // Before the ghost player listens (it joins later): a turn's sound stops before the ball's end is said.
    p.offSound = replay.onTurnEnded(() => stopSound(p));
    const undo = async (): Promise<void> => {
      p.offSound?.();
      p.offSound = null;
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

  // ---- a recording's sound ----

  const soundFile = (r: Rec, s: RecSound, kind: GhostAudioKind, turn: number): SoundFile => {
    const key = `${kind}-${turn}`;
    const have = s.files.get(key);
    if (have) return have;
    const path = join(r.dir, soundMemberName(kind, turn));
    mkdirSync(r.dir, { recursive: true });
    const stream = createWriteStream(path);
    let markWhole = (): void => undefined;
    const whole = new Promise<void>((resolve) => (markWhole = resolve));
    const f: SoundFile = { kind, turn, path, stream, bytes: 0, failed: null, ended: false, whole, markWhole, closed: new Promise<void>((resolve) => stream.once('close', () => resolve())) };
    stream.on('error', (e) => {
      if (f.failed === null) log.warn(`ghost: sound: ${soundMemberName(kind, turn)} could not be written: ${describeError(e)}`);
      f.failed ??= describeError(e);
    });
    s.files.set(key, f);
    return f;
  };

  const endSoundFile = (f: SoundFile): void => {
    if (f.ended) return;
    f.ended = true;
    f.stream.end();
    f.markWhole();
  };

  /** What the page's recorders hand over: a piece of a turn's file is written as it comes; the file's end closes it. */
  const onSound = (r: Rec, s: RecSound, e: GhostRecordEvent): void => {
    const turn = e.take - s.base;
    // A take of this recording: numbered from its first, and asked for by now (its number is taken before the page is told).
    if (turn < 0 || e.take >= nextTake) return;
    const f = soundFile(r, s, e.kind, turn);
    if (f.ended) return;
    if (e.type === 'data') {
      if (f.failed !== null) return;
      f.bytes += e.bytes.byteLength;
      f.stream.write(e.bytes);
      return;
    }
    if (e.error !== null) {
      log.warn(`ghost: sound: ${soundMemberName(e.kind, turn)}: ${e.error}`);
      f.failed ??= e.error;
    }
    endSoundFile(f);
  };

  /** A turn's own files: its take is started (the take before it ends in the same step on the page). */
  const startTake = (r: Rec): void => {
    const s = r.sound;
    if (!s) return;
    const turn = s.takes.length;
    const take = nextTake++;
    const none = (error: string): GhostTakeStarted => ({ take, table: null, voice: null, error });
    let started: Promise<GhostTakeStarted>;
    try {
      started = s.port.recordStart({ take, voice: s.voice }).catch((e: unknown) => none(describeError(e)));
    } catch (e) {
      started = Promise.resolve(none(describeError(e)));
    }
    s.takes.push(started);
    void started.then((st) => {
      if (st.error !== null) log.warn(`ghost: sound: turn ${turn + 1}: ${st.error}`);
      const live = st.voice !== null;
      if (s.voice && s.voiceLive !== live) {
        s.voiceLive = live;
        emit();
      }
    });
  };

  /** The end of a recording's sound: the page's recorders stop, the last pieces are waited for, every file is closed. */
  const closeSound = async (r: Rec): Promise<GhostTakeStarted[]> => {
    const s = r.sound;
    if (!s) return [];
    try {
      s.port.recordStop();
    } catch (e) {
      log.warn(`ghost: sound: stopping the recorders: ${describeError(e)}`);
    }
    const takes = await Promise.all(s.takes);
    // Every track that was started has a file, though its first piece may still be on its way.
    takes.forEach((st, turn) => {
      for (const kind of SOUND_KINDS) if (st[kind] !== null) soundFile(r, s, kind, turn);
    });
    const files = [...s.files.values()];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const all = await Promise.race([Promise.all(files.map((f) => f.whole)).then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), SOUND_END_WAIT_MS)))]);
    if (timer !== null) clearTimeout(timer);
    if (!all) log.warn('ghost: sound: the last pieces of the sound did not come in time; the files are closed as they are');
    s.off();
    for (const f of files) endSoundFile(f);
    await Promise.all(files.map((f) => f.closed));
    return takes;
  };

  /**
   * What each turn of a recorded game has of its sound: the manifest's entries, each with its `offsetMs` (the
   * recorder's start minus the turn's KEYFRAME on the wall clock). What no turn plays is deleted: a file that failed
   * or is empty, and the files of a turn that began and was never finished.
   */
  const soundOf = async (r: Rec, takes: GhostTakeStarted[], turns: GhostTurn[], firstChunkWallMs: number): Promise<{ audio: GhostManifest['audio']; note: string | null }> => {
    const s = r.sound;
    if (!s) return { audio: {}, note: r.soundRefused ? NO_SOUND_HERE : null };
    const audio: GhostManifest['audio'] = {};
    const missing = { table: 0, voice: 0 };
    for (const kind of SOUND_KINDS) {
      if (kind === 'voice' && !s.voice) continue;
      const list: GhostAudioTurns = turns.map((t, i) => {
        const at = takes[i]?.[kind] ?? null;
        const f = s.files.get(`${kind}-${i}`);
        return at !== null && f && f.bytes > 0 && f.failed === null ? { file: soundMemberName(kind, i), offsetMs: ghostOffsetMs(at, firstChunkWallMs, t.startUs) } : null;
      });
      missing[kind] = list.filter((x) => x === null).length;
      if (missing[kind] < list.length) audio[kind] = list;
    }
    for (const f of s.files.values()) {
      if (!audio[f.kind]?.[f.turn]) await rm(f.path, { force: true }).catch(() => undefined);
    }
    return { audio, note: soundNote(turns.length, missing, s.voice, s.port.canRecord() !== false) };
  };

  const finish = async (r: Rec, outcome: GhostRecordingOutcome): Promise<void> => {
    if (rec === r) rec = null;
    r.tracker.close();
    // The sound's files are closed before anything is made of the folder, or the folder is deleted.
    const takes = await closeSound(r);
    match.setGhostRecording(false);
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
      // Sound never fails a ghost: whatever went wrong with it, the game is kept without it.
      const sound = await soundOf(r, takes, outcome.turns, outcome.firstChunkWallMs).catch((e: unknown): { audio: GhostManifest['audio']; note: string | null } => {
        log.warn(`ghost: sound: ${describeError(e)}`);
        return { audio: {}, note: NO_TABLE_SOUND };
      });
      if (sound.audio.table || sound.audio.voice) record.audio = sound.audio;
      if (sound.note !== null) {
        record.soundNote = sound.note;
        log.info(`ghost: sound: ${sound.note}`);
      }
      await writeFile(join(r.dir, RECORDING_FILE), `${JSON.stringify(record, null, 2)}\n`);
    } catch (e) {
      await rm(r.dir, { recursive: true, force: true }).catch(() => undefined);
      refuseRecording(`The recorded game could not be kept on this PC: ${describeError(e)}`);
      return;
    }
    pending.unshift(record);
    await prune();
    failed = null;
    const tracks = [record.audio?.table ? "the table's sound" : null, record.audio?.voice ? "the player's voice" : null].filter((x) => x !== null);
    log.info(`ghost: a game on ${record.table.fileName} was recorded as a ghost (${record.turns.length} turns, ${outcome.recorder.bytes} bytes, ${tracks.length > 0 ? `with ${tracks.join(' and ')}` : 'without sound'}); it waits for Save ghost`);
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
    // Sound: a turn boundary of the recording is also the boundary of its sound files (one take per turn).
    let mine: Rec | null = null;
    const withTakes: GhostRecorderLike = {
      started: recorder.started,
      turnBoundary: () => {
        if (mine) startTake(mine);
        return recorder.turnBoundary();
      },
      stop: () => recorder.stop(),
      onProblem: (cb) => recorder.onProblem(cb),
      onEnded: (cb) => recorder.onEnded(cb),
    };
    const recording = new GhostRecording({ source: tracker, recorder: withTakes, castrecPath: join(dir, GAME_NAME) });
    const page = o.sound ?? null;
    const cannot = page !== null && page.canRecord() === false;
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
      sound: null,
      soundRefused: cannot,
    };
    mine = r;
    rec = r;
    failed = null;
    log.info(`ghost: recording this game on ${fileName} as a ghost (${ballsPerGame} balls), from the stream on loopback port ${port}`);
    if (cannot) log.warn(`ghost: sound: ${NO_SOUND_HERE}`);
    else if (page) {
      const sound: RecSound = { port: page, voice: o.recordVoice?.get() ?? false, voiceLive: null, base: nextTake, takes: [], files: new Map(), off: () => undefined };
      sound.off = page.onRecord((e) => onSound(r, sound, e));
      r.sound = sound;
      // The tap first (the page is fed this table's sound for the whole recording), then turn 1's take.
      match.setGhostRecording(true);
      startTake(r);
      log.info(`ghost: sound: the table's sound is recorded${sound.voice ? ", and the player's voice" : ''}, a file per turn`);
    }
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

  /**
   * The package's members beside the manifest: the game, and each turn's sound files that are still in the folder.
   * `withVoice` false: the voice track is left out, the manifest's entries and the files alike.
   */
  const membersOf = (dir: string, r: PendingRecord, withVoice: boolean): { members: MemberSource[]; audio: GhostManifest['audio'] } => {
    const members: MemberSource[] = [fileMember(GAME_NAME, join(dir, GAME_NAME))];
    const audio: GhostManifest['audio'] = {};
    for (const kind of SOUND_KINDS) {
      const track = r.audio?.[kind];
      if (!Array.isArray(track) || track.length !== r.turns.length || (kind === 'voice' && !withVoice)) continue;
      const list: GhostAudioTurns = track.map((t, i) => {
        const file = soundMemberName(kind, i);
        return t && t.file === file && Number.isFinite(t.offsetMs) && existsSync(join(dir, file)) ? { file, offsetMs: t.offsetMs } : null;
      });
      if (!list.some((t) => t !== null)) continue;
      audio[kind] = list;
      for (const t of list) if (t) members.push(fileMember(t.file, join(dir, t.file)));
    }
    return { members, audio };
  };

  const save = async (id: string, opts: { voice?: boolean } = {}): Promise<GhostStatus> => {
    await loaded;
    const r = pending.find((x) => x.ghostId === id);
    if (!r) throw new Error('That recorded game is not on this PC any more.');
    const who = o.identity();
    if (!who) throw new Error('Castcade has no match keys on this PC yet: open a lobby once, then save the ghost.');
    const path = await o.dialogs.saveGhost(ghostFileName(who.displayName, r.table.title, r.recordedAt));
    if (!path) return status();
    const dir = join(o.pendingDir, id);
    const fileHash = r.table.fileHash ?? (r.table.filePath && o.hashTable ? await o.hashTable(r.table.filePath).catch(() => null) : null) ?? ZERO_SHA256;
    const parts = membersOf(dir, r, opts.voice !== false);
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
    log.info(`ghost: the ghost was saved as ${saved}${parts.audio.voice ? ", with the player's voice" : r.audio?.voice ? ", without the player's voice" : ''}`);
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
      skipNow();
      return status();
    },
    setRecordVoice(on) {
      o.recordVoice?.set(on);
      log.info(`ghost: the player's voice is ${on ? 'recorded' : 'not recorded'} with the games recorded from now on`);
      emit();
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
