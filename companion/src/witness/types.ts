/**
 * Public contract of the `witness` module (Arcaid Witness desktop producer, basic mode).
 *
 * The Electron shell depends only on this file and on `createWitness` from `./index.js`;
 * everything else in this folder is implementation. Keep this file additive: the shell and the
 * module are built by different agents against it.
 */
import type { Attestation } from './attestation-types.js';
import type { TableIdentity, VpsIndexInfo } from './identity-types.js';
import type { AttemptAction, PracticeCount, ScoreTournament } from './arcaid-client.js';
import type { GameEvent, HighScoreEvent, MidnightEvent } from './journal-detector.js';
import type { MidnightSettingReport } from './midnight.js';
import type { VrObservation } from './vr-detect.js';

export type { TableIdentity, VpsGameRef, VpsTableRef, MatchConfidence, VpxTableInfo, VpxTablePhysics } from './identity-types.js';
export type {
  Attestation,
  IniAttestation,
  PhysicsSetValues,
  NudgeSettings,
  AdjustmentReading,
  AdjustmentsReport,
  BuildAttestation,
  BinaryAttestation,
  PeVersion,
  KnownBuild,
  KnownBuildKind,
} from './attestation-types.js';

/** Persisted settings. The shell owns persistence; the module reads and patches through the store. */
export interface WitnessSettings {
  /** ArcAid origin without a trailing slash, e.g. `https://arcaid.app` or `http://localhost:3001`. */
  arcaidBaseUrl: string;
  /** Stable per-install device id (UUID v4, generated once by the shell). Sent as `device=`. */
  deviceId: string;
  /** Human label sent as `username=` at pairing; defaults to the machine name. */
  deviceLabel: string;
  /** Witness device token from `/api/witness/pair`; null until paired. The shell encrypts it at rest. */
  token: string | null;
  /** Root of the bundled `pinmame-nvram-maps` corpus (contains `index.json`, `maps/`). */
  mapsDir: string;
  /** VPinMAME nvram directory override; null = auto-detect from the registry. */
  nvramDir: string | null;
  /** Directory for the module's own files (offline queue, shadow state). */
  dataDir: string;
  /** Root of the bundled compact VPS index (`index.json`, `VERSION`), built by `scripts/fetch-vps.ts`; the daily refresh (B24) lives under `dataDir/vps`. */
  vpsDir: string;
  /** Extra folder to search for `<table>.vpx` when a table was opened from the editor; null = only `<exe dir>\tables`. */
  tablesDir: string | null;
  /** The VPX exe most recently seen running, remembered across restarts (0.2.12) so the import can find `scripts\` before any table is launched. */
  vpxExe?: string | null;
}

export interface WitnessSettingsStore {
  get(): WitnessSettings;
  set(patch: Partial<WitnessSettings>): Promise<void>;
}

export type CaptureOutcome =
  | 'ingested' // ArcAid accepted the score
  | 'duplicate' // ArcAid already had it (or the player deleted it)
  | 'queued' // offline or 5xx; will retry
  | 'rejected' // ArcAid refused (401 bad token, 4xx)
  | 'skipped'; // nothing to post (no map, multi-player game, no game played, unknown table)

export interface LastCapture {
  table: string;
  rom: string | null;
  players: number;
  score: number | null;
  launchedAt: string; // ISO
  exitedAt: string; // ISO
  outcome: CaptureOutcome;
  detail?: string; // human-readable reason for skipped/rejected
  /** What the companion established about the table file (VPS ids, hash, save revision); null when unknown. */
  identity?: TableIdentity | null;
  /** The conditions the game was played under (settings, machine adjustments, builds); null when not measured. */
  attestation?: Attestation | null;
  /** `live`: one game, from the hook's journal (0.2.11); `basic`: the `.nv` read when the player closed. */
  mode?: 'live' | 'basic';
  /** On a limited-attempts board (ArcAid 2.167.0): which attempt this score used; null when the board has no limit. */
  attempt?: { n: number; of: number; remaining: number } | null;
  /** ArcAid §18 (D1.7): the tournament that took this score (ingested / duplicate); the recording's retention reads it. */
  tournament?: ScoreTournament | null;
}

/**
 * The game in progress on a limited-attempts board (ADR 0029; 0.2.11). Set when the detector sees a
 * game start in live mode and ArcAid answers the attempt call; cleared when that game is captured.
 */
export interface AttemptStatus {
  /** The opaque key sent on the attempt call; the score call repeats it. */
  key: string;
  /**
   * `counted` (attempt n of N) · `over_limit` (no slot left; the score will not count) · `unlimited`
   * (the board has no limit) · `no_match` (nothing matched) · `queued` (offline: the start will be
   * reported late and the score will not count) · `rejected` (ArcAid refused the call).
   */
  state: 'counted' | 'over_limit' | 'unlimited' | 'no_match' | 'queued' | 'rejected';
  n: number | null;
  of: number | null;
  remaining: number | null;
  /** The server received the start more than 120 s after it happened: the slot is used, the score will be refused. */
  late: boolean;
  /** ArcAid's name for the matched game, when any. */
  game: string | null;
  /** One line for the player, e.g. "Attempt 3 of 5" or "No attempts left: this score will not count". */
  text: string;
  /**
   * B21: ArcAid refused the start because the tournament requires Start attempts and the player has not pressed it
   * for this table (W38: `no_match` with `ATTEMPT_REFUSAL_TEXT.not_started`). `state` stays `no_match`.
   */
  needsStart: boolean;
  /**
   * B31: the game is a practice game (the player pressed Pause to practice on ArcAid for this table, ADR 0043): no
   * attempt used, the score goes to the Global Scoreboard. `state` stays `no_match`; `text` says so for the whole
   * game. Absent when ArcAid sent no `practice`.
   */
  practice?: PracticeCount | null;
}

export type { AttemptAction, PracticeCount };

/**
 * B37: one open limited-attempts table this device's plays land on (ArcAid's tile read, `open<N>*`), with what the
 * player may press on it from Status: Start attempts, Pause to practice, Resume attempts (ArcAid W126.3).
 */
export interface AttemptTableStatus {
  /** ArcAid's game id; the press names it. */
  gameId: string;
  /** `<room> / <tournament>`. */
  board: string | null;
  /** The table's name as ArcAid prints it. */
  table: string | null;
  /** Epoch seconds the table closes, or null. */
  closes: number | null;
  /** `not_started` (Start attempts not pressed), `counting` (`left` of `of`), `practice` (paused), `unknown` (`text` is ArcAid's words). */
  state: 'not_started' | 'counting' | 'practice' | 'unknown';
  left: number | null;
  of: number | null;
  /** Practice games left on a paused table, from the answer to this PC's own pause (the tile does not say); null = not known or unlimited. */
  practiceLeft: number | null;
  /** The state as one line for the player. */
  text: string;
  /** What may be pressed here now, in ArcAid's order. */
  actions: AttemptAction[];
  /** The last press on this table from this PC in this run and ArcAid's answer as one line; null until one. */
  press: { at: string; action: AttemptAction; ok: boolean; text: string } | null;
}

/** B24: the loaded VPS index for Status, plus when vps-db was last checked (a 200 or a 304), ISO or null. */
export interface VpsIndexStatus extends VpsIndexInfo {
  checkedAt: string | null;
}

export interface WitnessStatus {
  paired: boolean;
  running: boolean;
  /** Exe path of the VPX build most recently seen running, or null. */
  vpxExe: string | null;
  /** Resolved nvram directory (override or auto-detected), or null if not found. */
  nvramDir: string | null;
  /** Corpus identity from the bundled maps (e.g. its git commit), or null. */
  mapsVersion: string | null;
  /** Table currently running (from `-Play "<path>.vpx"`), or null. */
  currentTable: string | null;
  /** Identity of the current table as far as it is resolved (file facts at launch, game by ROM at capture). */
  currentIdentity: TableIdentity | null;
  /** Settings and builds in force for the current table (adjustments and the cheat flag fill in at capture). */
  currentAttestation: Attestation | null;
  /** The compact VPS index's version (vps-db commit, or the content ETag once refreshed), or null when the index is missing. */
  vpsVersion: string | null;
  /** B24: which VPS index is loaded and when it was built / last checked against vps-db; null until start. */
  vpsIndex: VpsIndexStatus | null;
  lastCapture: LastCapture | null;
  /** Posts waiting in the offline queue. */
  queued: number;
  lastHeartbeatAt: string | null;
  /** Last successful check-in ("no table open here right now"); sent only while VPX is not running. */
  lastCheckinAt: string | null;
  /** ArcAid's routing line from the last check-in, e.g. `Room / Tournament · CHECKED IN · READY`. */
  sendingTo: string | null;
  lastError: string | null;
  /** Informational, not an error: e.g. "VPX is open; no table known yet". */
  note?: string | null;
  /** How the open table's games are captured: `live` (hook journal, every game) or `basic` (`.nv` at close); null with no table. */
  captureMode: 'live' | 'basic' | null;
  /**
   * C18: whether the open table's ball ends reach the companion, which is what a match's turns need. `captureMode`
   * does not say it: a Stern SAM or a Bally / Stern M100 machine is `live` (its scores and its game end are read from
   * the journal) and gives no ball end (`liveSupport().ballEnds`). False in basic mode and on such a machine; true
   * when the journal carries them; null with no table open, and in live mode until the recipe and the ROM are known.
   */
  ballEnds?: boolean | null;
  /**
   * C18: with `captureMode: 'live'` and `ballEnds: false`, why, worded to follow "Your table cannot report ball
   * ends: " in a match lobby (`noBallEndsReason`). Null otherwise; basic mode says why in `note`.
   */
  ballEndsNote?: string | null;
  /**
   * A17 step 3: whether a game on the open table would be seen by the companion: true only with evidence for it.
   * `captureMode: 'live'` does not say it. True when the table is followed, the journal's `table_loaded` of this
   * VPX process was read, and its game start and end are known to be journaled: a ROM machine whose map gives the
   * ball (`ballEnds`), or an original whose import manifest says the patch is whole. False for anything else that is
   * open: basic mode, a machine followed without its ball ends (Stern SAM names a game start late), a patch that is
   * partial or whose manifest is missing, a journal session of an earlier process. Null with no table open.
   * Whoever would close a table by itself asks this first, and asks the person when it is not true.
   */
  gamesSeen?: boolean | null;
  /**
   * A17.14: the open table has gone back to VPX's editor: the hook's journal said `table_exit` (the player, the game
   * window, ended) after this VPX process's last `table_loaded`, and the process is still open. No game can be played
   * on it there, no player window shows, no headset view. False while the table is followed live and its player is
   * up; null when it is not known (no table, basic mode, this process's `table_loaded` not read yet, watching paused).
   * Read from the journal only: on a VR rig the player window has no title (C14), so titles cannot tell play from the
   * editor. `currentTable` still names the table.
   */
  tableInEditor?: boolean | null;
  /**
   * A17 step 3: the VPX process `currentTable` is named from (the session it belongs to), its exe, and how many VPX
   * processes the witness holds. With more than one, nothing here says which of them a person is playing on.
   */
  currentPid?: number | null;
  currentVpxExe?: string | null;
  vpxOpen?: number;
  /**
   * A17 step 10 (review of PR 139): the witness is watching: it runs, and it has looked at this PC's processes at
   * least once since it was started. Only then is "no table, no VPX" something it knows, and only then can
   * `gamesSeen` be true. False while watching is paused (what the status names is then what was open at the pause),
   * and in the moment a witness that was just made, or made again after a settings change, has not looked yet.
   * Whoever would close or start a table by itself asks this first, and asks the person when it is false.
   */
  watching?: boolean;
  /** The game in progress on a limited-attempts board (live mode only); null otherwise. */
  attempt: AttemptStatus | null;
  /**
   * B21: the last "Start attempts" press from Status: when, ArcAid's `status`, and one line for the player
   * ("Start attempts pressed for …", else ArcAid's reason). Null until pressed in this run.
   */
  attemptStart: { at: string; status: string; text: string } | null;
  /**
   * B37: the open limited-attempts tables, each with its state and presses (ArcAid's tile read, at every heartbeat and
   * after every press). Null when ArcAid cannot name its tables one by one (before 2.296.0, or the read failed before
   * any answer): Status then offers the one Start attempts of B21. An empty list: no open table limits attempts.
   */
  attemptTables?: AttemptTableStatus[] | null;
  /** C11: the open table is in basic mode and the import would patch it; Status offers Patch now for this file. */
  patchNow?: { table: string; vpxPath: string } | null;
  /**
   * C11: why the last score of a closed table was read only at close (the rung of `exit-rung.ts`): `text` is the
   * player's sentence, `vpxPath` is set when Patch now would fix it. Null until a close-time capture in this run.
   */
  lastClose?: { table: string; at: string; rung: string; kind: string; text: string; vpxPath: string | null } | null;
  /**
   * A6.3: VPX will not reach the headset on this PC (`[PlayerVR] AskToTurnOn = 1` with OpenComposite: `ask-to-turn-on.ts`),
   * as the one sentence that says what to set and where. Null when there is nothing to say. Checked at the witness's
   * start and at every VPX start.
   */
  vrSetupWarning?: string | null;
}

export interface WitnessEvents {
  status: (status: WitnessStatus) => void;
  /**
   * Every VPX process; `table` is null until the command line or the editor title names one. `startedAt` (D7.3.3): the
   * process's own start, epoch ms, when the lister knows it (`at` is when the watch first saw it).
   */
  launch: (info: { table: string | null; exe: string; pid: number; at: string; startedAt: number | null }) => void;
  /** `pid` (A17 step 3): the process that ended; said as soon as it is seen gone, before the close-time capture. */
  exit: (info: { table: string | null; at: string; durationSec: number; pid?: number }) => void;
  capture: (capture: LastCapture) => void;
  error: (message: string) => void;
  /** Something the player should hear once (a desktop notification in the shell), e.g. a table opened without a Castcade patch. */
  notice: (notice: WitnessNotice) => void;
  /** D1.1: the game on screen changed (live mode): a start, a score, the end. Null when no live table is open. */
  game: (game: LiveGame | null) => void;
  /**
   * A6 (2026-10-30): every detector game event of the live session, as it is read (a replayed game an earlier run
   * posted is not re-emitted). The match controller turns these into BALL_END / GAME_OVER / STATE.
   */
  event: (event: GameEvent) => void;
  /**
   * A16.2: the open table's machine wrote its high-score list (a byte of the map's `high_scores` block changed in the
   * journal). Only from a table whose patch journals those bytes (recipe A 0.3.2). The match controller ends its
   * initials hold on it.
   */
  highScores: (event: HighScoreEvent) => void;
  /**
   * B26.4: the ROM on the open table counted a Midnight Madness while a game was in play (its audit of the mode went
   * up in the journal). Only from a ROM that has such an audit and a table whose patch journals its bytes. Not for a
   * journal line read again after a restart. The match controller flags the ball on it.
   */
  midnightMadness: (event: MidnightEvent) => void;
}

/**
 * D1.1: the game on screen as live mode reads it from the hook's journal, for the OBS overlay. Kept apart from
 * `WitnessStatus` because scores change several times a second and a status update also rebuilds the tray.
 */
export interface LiveGame {
  /** The table file's name (as the journal names it). */
  table: string;
  /** A game is being played; false after its end (the final scores stay on screen until the next start). */
  inGame: boolean;
  /** Per-player scores in map order, player 1 first; empty before the first score of a game. */
  scores: (number | null)[];
  /** Player up (1-based), or null where the machine does not say (Stern SAM). */
  player: number | null;
  /** Ball in play, or null where the machine does not say (Stern SAM). */
  ball: number | null;
}

export type WitnessNotice =
  | {
      kind: 'unpatched';
      table: string;
      /** True when the import would patch this table (recipe A); false when its script type has no recipe yet. */
      patchable: boolean;
      /** C11: the table file; when `patchable`, the balloon's Patch now patches it. */
      vpxPath: string;
      title: string;
      message: string;
    }
  /** B15: the table loaded a Castcade patch older than this build renders; reopening it loads the current one. */
  | { kind: 'old_patch'; table: string; title: string; message: string }
  /** C10: the table's own script is Castcade's patch (the VPX editor saved a sidecar into the `.vpx`); the shell renders a fresh sidecar over it. */
  | { kind: 'embedded_patch'; table: string; vpxPath: string; title: string; message: string };

/**
 * A15: how far into a hook journal the game events were delivered (the `event` listeners, i.e. the match). A witness
 * built with this as `WitnessDeps.resume` still reads the journal from its first byte (the detector needs every line),
 * but delivers no event of that same table load at or before `offset` a second time.
 */
export interface JournalMark {
  /** The journal file. */
  path: string;
  /** The hook's session stamp of the table load the events belong to (`table_loaded.session`); null on a hook without one. */
  session: string | null;
  /** File position just past that `table_loaded` line: with `session`, which load of the table this is. */
  loaded: number;
  /** File position just past the line of the last event delivered. */
  offset: number;
}

/** E8.3: what "Send logs to Arcaid support" came to, as the sentence Settings shows. */
export interface SendLogsResult {
  ok: boolean;
  text: string;
}

export interface Witness {
  start(): Promise<void>;
  /** Stops watching, the journal tails included; `start()` on the same instance continues where they stopped. */
  stop(): Promise<void>;
  /** A15: the last game event delivered from a journal (see `JournalMark`); null when none was. */
  journalMark(): JournalMark | null;
  /**
   * A15: the game event being delivered was in the journal before this witness began to read it (Castcade started,
   * or the witness was rebuilt, while the table was open). Read it inside an `event` listener.
   */
  deliveringBacklog(): boolean;
  /** Redeem a pairing code minted at ArcAid Account Settings; stores the token through the settings store. */
  pair(code: string): Promise<void>;
  /** Forget the token locally (ArcAid-side revoke happens in Account Settings). */
  unpair(): Promise<void>;
  /**
   * The player's answer to "which VPS table is this file?" (or a correction): remembered for the
   * file path, applied to the current session and the last capture's display at once. `null` forgets.
   */
  confirmTable(filePath: string, vpsTableId: string | null): Promise<void>;
  /**
   * B21: press "Start attempts" on ArcAid (W45) for the loaded table's games, or for every start-required table this
   * device routes to when none is loaded. Throws when unpaired or when ArcAid cannot be reached.
   */
  startAttempts(): Promise<WitnessStatus>;
  /**
   * B37: press Start attempts, Pause to practice or Resume attempts on one table (`AttemptTableStatus.gameId`) on
   * ArcAid, then read the tables again. ArcAid's answer, a refusal included, lands on that table's `press`. Throws when
   * unpaired or when ArcAid cannot be reached.
   */
  pressAttempts(gameId: string, action: AttemptAction): Promise<WitnessStatus>;
  /**
   * E8.3: "Send logs to Arcaid support": this PC's log bundle (the one ArcAid's log pull gets), asked for by this
   * device and uploaded at once; ArcAid shows it to the Super Admin on arrival (W105). One send at a time: a second
   * call while one runs gets the same answer. Never throws; a failure is `ok: false` with the reason as a sentence.
   */
  sendLogsToSupport(): Promise<SendLogsResult>;
  status(): WitnessStatus;
  /** D1.1: the game on screen right now (live mode), or null. */
  liveGame(): LiveGame | null;
  /**
   * A16.2: does `score`, a game just finished on the open table, have a place on the machine's high-score list (the
   * ROM's map `high_scores` over the journal's NVRAM, this sitting's earlier games counted in)? False when there is
   * no way to tell: no live table, not a ROM table, no map, no `high_scores` in it.
   */
  highScoreQualifies(score: number): boolean;
  /**
   * A17 step 3: the same question with its third answer: true or false when the machine's list could be compared,
   * null when there is no way to tell (the cases `highScoreQualifies` answers false for want of a list). Logs nothing.
   */
  highScoreKnown(score: number): boolean | null;
  /**
   * A19: Castcade is about to end the game on the open table to put it back to its start for a match (owner ruling
   * 2026-12-07: a game ended by that reset never posts a score). The next game of that VPX that ends by a shutdown
   * within two minutes is dropped (no capture, no post, not counted as abandoned), and so is a close-time post of that
   * process in the window. Said in the log. `why`: the reason, for the log; null takes it back (the reset was never
   * carried out: nothing was asked of VPX, so the game on the table is the player's as before).
   */
  dropGameForReset(why: string | null): void;
  /**
   * A17 step 3: whether the VPX process `pid` is one the witness holds. False from the moment the process watch sees
   * it gone, which is seconds before `status()` lets go of its table (the close-time capture comes between).
   */
  holdsVpx(pid: number): boolean;
  /** The witness is watching (`WitnessStatus.watching`): only then does `holdsVpx` answering false mean the process has ended. */
  watching(): boolean;
  /**
   * B26.4: how the adjustment that enables Midnight Madness reads on the open table (the journal's NVRAM, which
   * starts as the hook's snapshot at table load and follows the bytes after): ON or OFF, and which adjustment. Null
   * when it cannot be told: no live table, not a ROM table, a ROM with no known setting, or bytes that are neither.
   * A `status` update follows every change of it.
   */
  midnightSetting(): MidnightSettingReport | null;
  /**
   * A6 (2026-10-31): probe the running VPX process for VR now (the match host decides the rig at host / join with
   * it). Null when no VPX process is open or the probe did not answer. Does not change the attestation.
   */
  sampleVr(): Promise<VrObservation | null>;
  on<K extends keyof WitnessEvents>(event: K, listener: WitnessEvents[K]): () => void;
}
