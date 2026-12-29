/**
 * The witness orchestrator (basic mode): process watch → nvram baseline while VPX is open → when a
 * `.nv` changes and settles (the in-process player closed), or when VPX exits with a changed `.nv`,
 * decode it with the maps corpus, decide, post through the offline queue. Heartbeats keep the
 * device "online" in ArcAid's event lobby (stale after 300 s server-side, so one every 120 s).
 * Everything Windows-specific or networked arrives through `WitnessDeps`, with production
 * defaults, so the whole thing runs under vitest on Linux with fakes.
 *
 * ## What ArcAid's event lobby sees
 *
 * A **launch report** (no `exit`) goes out as soon as a session has a table name, so the lobby
 * shows `table_open` during the game; the capture's report (same device/table/launch key, with
 * `exit`) closes it. A **check-in** ("no table is open on this machine right now") goes out
 * only while no VPX process is running: at start, after every exit, and on each heartbeat tick
 * while idle. That is what turns a desktop player `ready` once an event's check-in window
 * opens, and the reply's `sendingTo` line is shown in Status so a stale routing gets noticed
 * before the round, not after it.
 *
 * ## One capture per player session
 *
 * VPX is a long-lived process on the desktop: a table opened from the editor, a recent-files entry
 * or a file association keeps the process alive between games, so "capture at process exit" would
 * miss every game but the last. The unit of capture is therefore the PLAYER SESSION: VPinMAME
 * rewrites the ROM's `.nv` when the in-process player closes, and that write (once it has been
 * stable for the settle window) triggers decode → decide → post, after which the nvram baseline is
 * refreshed so the next player session is compared against the state this one left behind.
 * Process exit is the final chance for a `.nv` that changed without a capture yet; a `.nv` that is
 * unchanged since the last capture produces nothing (no duplicate), and `sameGame` guards the rest.
 *
 * ## Table identity
 *
 * `-Play <path>.vpx` → a positional `<path>.vpx` (file association) → the editor's window title
 * `Visual Pinball - [<table>]` → the ROM's name from `romnames.json` → the ROM id. A capture is
 * never refused for want of a name; how the name was derived rides in `LastCapture.detail`.
 *
 * On top of the name, F1 of `docs/design/fairness-and-table-identity.md`: once a session has a
 * table file (named on the command line, or found under the tables folder from the editor title)
 * the identity resolver reads its TableInfo and physics, matches the VPS game and table, and hashes
 * the file in the background; at capture the ROM pins the game. The ids ride on the score as
 * `vps_game` / `vps_table` / `table_sha256` / `table_save_rev` and in `LastCapture.identity`.
 */
import { realClock, type Clock, type TimerHandle } from '../match/clock.js';
import { readVpxScript } from './vpx-file.js';
import type { EngineAttestation } from './attestation-types.js';
import { Emitter } from '../match/events.js';
import { ArcaidClient, ArcaidError, type AttemptStartAnswer, type AttemptStartParams, type FetchLike, type TileAnswer } from './arcaid-client.js';
import { attemptTablesFrom, practiceGameText, practicePressText } from './attempt-tables.js';
import { decideCapture } from './capture.js';
import { JournalDetector, START_SETTLE_SEC, type GameEvent, type JournalEvent, type EngineSample } from './journal-detector.js';
import { JournalTail, journalDir, journalFileName } from './journal-tail.js';
import { journalLoadedSince, newestJournalSince, parseSessionStamp, type JournalCandidate } from './journal-scan.js';
import { RECIPE_VERSION, disableSidecar, manifestPathFor, readManifest, type Manifest, classifyScript, decodeScript, isOurSidecar, recipeFor, sidecarPathFor, stalePathFor, unpatchRecipeA } from '../patcher/index.js';
import { describeScriptDiff, scriptDiffReport, scriptDiffWire, type ScriptDiffReport } from './script-diff.js';
import { exitRungFor, type ExitRung, type LiveFacts, type UnpatchedFacts } from './exit-rung.js';
import { isNotFound, nodeFs, type WitnessFs } from './fs.js';
import { createMapCorpus, decodeGameState, liveSupport, noBallEndsReason, romFromNvName, type CompiledMap, type GameState, type MapCorpus } from './maps.js';
import { MIDNIGHT_GAME_NOTE, MIDNIGHT_SPAN_NOTE, midnightEnabled, midnightEvidence, midnightSpan, midnightWire, utcOffsetMinutes } from './midnight.js';
import { createRegQueryReader, resolveNvramDir, type RegistryReader } from './nvram-dir.js';
import { changedNvFiles, snapshotNvFiles, waitForNvChange, DEFAULT_NV_POLL_MS, DEFAULT_NV_SETTLE_MS, type NvSnapshot } from './nvram-snapshot.js';
import {
  createPowershellLister,
  ProcessWatch,
  DEFAULT_POLL_INTERVAL_MS,
  isForkExe,
  parseWindowTitle,
  type ProcessInfo,
  type ProcessLister,
  type TableSource,
  type VpxExit,
  type VpxLaunch,
  type VpxTitle,
} from './process-watch.js';
import { adjustmentsReport, decodeAdjustments, describeAdjustments } from './adjustments.js';
import { adjustmentsWire, buildWire, iniWire, type Attestation, describeEngine, engineWire } from './attestation-types.js';
import { describeNudge, nudgeNotMeasured, nudgeSupport, NudgeTrack, nudgeWire, readNudgeSettings, type NudgeEvidence } from './nudge.js';
import type { PadReader, StartPadReader } from './pad-reader.js';
import { describeScorePlausibility, ROM_SCORE_STEP, ScoreTrack, scorePlausibilityWire, type ScorePlausibility } from './score-plausibility.js';
import { createBuildAttester, describeBuild, vpmCheatFlag } from './build-attestation.js';
import { NO_VR_PROBE, createPowershellVrProbe, describeVr, describeVrEvidence, playDeviceFor, vrRuntimeOf, type VrObservation, type VrProbe } from './vr-detect.js';
import { askToTurnOnWarning, describeAskToTurnOn, readAskToTurnOn, type OpenVrDllCache } from './ask-to-turn-on.js';
import { createIdentityResolver } from './identity-resolver.js';
import { createIdentityStore } from './identity-store.js';
import { attemptKey, createPostedGames, postedGameKey } from './posted-games.js';
import { defaultTableIni, describeIni, locateMainIni, readIniAttestation } from './ini-attestation.js';
import type { TableIdentity, VpsIndex } from './identity-types.js';
import { PostQueue, type PostResult, type QueuedPost } from './queue.js';
import { findTableFile, tableBaseName, tableRootsFor } from './table-locator.js';
import { postedTableName } from './table-name.js';
import { createVpsIndex } from './vps-index.js';
import { createVpsRefresh, shortVersion, vpsRefreshDir, type VpsRefresh } from './vps-refresh.js';
import { createRomMapStore, fetchRomMap, withServedRoms, type CachedRomMap, type RomMap } from './rom-map.js';
import type { AttemptStatus, AttemptTableStatus, CaptureOutcome, JournalMark, LastCapture, LiveGame, SendLogsResult, Witness, WitnessEvents, WitnessSettingsStore, WitnessStatus } from './types.js';

export interface WitnessDeps {
  clock?: Clock;
  lister?: ProcessLister;
  /**
   * I11.4.1: a VPX process the witness must not see at all (a 3D watch watcher Castcade started: `hidden-vpx.ts`),
   * asked by the process watch the first time a pid appears. Omitted: every VPX process is witnessed.
   */
  hideProcess?: (p: ProcessInfo) => boolean;
  /** Headset-or-monitor probe (0.2.10). Omitted = the PowerShell probe; `null` = never sample (tests). */
  vrProbe?: VrProbe | null;
  /** B7.3: reads the controller while a live table runs (`startPadReader`). Omitted = held tilts are not checked. */
  padReader?: StartPadReader;
  registry?: RegistryReader;
  fs?: WitnessFs;
  fetch?: FetchLike;
  /** Overrides `settings.mapsDir`. */
  corpus?: MapCorpus;
  /** Overrides `settings.vpsDir`. */
  vpsIndex?: VpsIndex;
  /** How long a capture waits for a still-running file hash before posting without it. */
  hashWaitMs?: number;
  /** Environment for `%APPDATA%` (the per-user `VPinballX.ini` location); default `process.env`. */
  env?: NodeJS.ProcessEnv;
  pollIntervalMs?: number;
  /**
   * Where the in-VPX hook writes its journals (`%LOCALAPPDATA%\\Castcade\\journal`). Omitted = from the
   * environment; `null` = live mode off (basic mode only).
   */
  journalDir?: string | null;
  /** Poll step of the journal tail while a table with a sidecar is open. */
  journalPollMs?: number;
  /**
   * C16.2 (hook 0.6.0): resolves once every line the companion's journal pipe received for this journal file is in it
   * (bounded by the pipe; `journal-pipe.ts`). Asked before the witness acts on a VPX exit or stops following a table:
   * through the pipe, VPX can be gone while its last lines are still on their way to the disk. Omitted: nothing to wait for.
   */
  journalDrain?: (journalPath: string) => Promise<unknown>;
  /**
   * B36: subscribe to the journal pipe's opened connections (`JournalPipe.onOpened`): a hook opens one as its table
   * loads, so a VPX whose window title names no table is named from it before the first ball. Returns the
   * unsubscribe. Omitted: tables are named from the command line, the window title and B18's journal look only.
   */
  journalOpened?: (listener: (journalPath: string) => void) => () => void;
  /** How long a changed `.nv` must stay unchanged before it is read (VPinMAME's write is done). */
  nvSettleMs?: number;
  /** Poll step while waiting for the rewrite after a process exit. */
  nvPollMs?: number;
  /** Poll step of the nvram directory while a VPX process is open. */
  nvAlivePollMs?: number;
  heartbeatIntervalMs?: number;
  /**
   * E8: this rig's logs as one ustar archive, built when a heartbeat answer carries a log request (ArcAid W99) and
   * when the player presses Send logs to Arcaid support (E8.3).
   * Omitted = requests are ignored (tests; the shell passes `collectLogBundle` over its log folders).
   */
  logBundle?: () => Promise<LogBundleOut>;
  /**
   * B8: how often the ROM → VPS game map ArcAid serves is re-fetched (once at start, then this often). Omitted or
   * null = never, and the shipped seed alone maps ROMs: the shell passes `DEFAULT_ROM_MAP_REFRESH_MS`, so tests that
   * do not exercise B8 keep their exact call lists.
   */
  romMapRefreshMs?: number | null;
  /**
   * B24: how often the VPS index is rebuilt from vps-db `main` into `<dataDir>/vps` (a first check `vpsRefreshDelayMs`
   * after start when the cached copy is missing or a day old, then this often). Omitted or null = never, and the bundled
   * index alone serves: the shell passes `DEFAULT_VPS_REFRESH_MS`, so tests keep their exact fetch lists.
   */
  vpsRefreshMs?: number | null;
  vpsRefreshDelayMs?: number;
  requestTimeoutMs?: number;
  queueBaseDelayMs?: number;
  /** Diagnostic log line sink (default: none). */
  log?: (line: string) => void;
  /**
   * A15: where the witness this one replaces had got to (`Witness.journalMark()`), when a setting rebuilt it while a
   * table was open. The journal is read again from the top, but the game events up to the mark were already delivered
   * (to a match, most of all) and are not delivered again.
   */
  resume?: JournalMark | null;
}

/** ArcAid's `HEARTBEAT_STALE_SEC` is 300; two beats per window keeps a desktop "online" through one miss. */
/** E8: what `WitnessDeps.logBundle` builds (`collectLogBundle`). */
type LogBundleOut = { tar: Uint8Array; files: Array<{ name: string; bytes: number }> };
/** E8: how one upload of a bundle ended. */
type LogUpload = { ok: true; files: number; bytes: number } | { ok: false; reason: 'collect_failed' | 'upload_failed'; err: unknown };

/**
 * E8.3: why Send logs to Arcaid support did not send, in the player's words. ArcAid's refusals carry a `code`:
 * `LIMITED` (429: one device-started request in 10 minutes), `LOGS_UNSUPPORTED` (400: the device row is not a
 * desktop, a pairing from before ArcAid had them), `NO_REQUEST` (404 on the upload: the request ended meanwhile).
 */
export function logsNotSentText(err: unknown): string {
  if (!(err instanceof ArcaidError)) return `Logs not sent: ${err instanceof Error ? err.message : String(err)}.`;
  const code = typeof err.body === 'object' && err.body !== null ? (err.body as Record<string, unknown>)['code'] : undefined;
  if (err.kind === 'auth') return 'Logs not sent: ArcAid no longer knows this PC. Pair it again (Pairing tab), then press again.';
  if (code === 'LIMITED') {
    return 'Logs not sent: ArcAid takes one set of logs from a PC in 10 minutes, and this PC asked less than 10 minutes ago. If that one went through, Arcaid support has it; otherwise press again in a few minutes.';
  }
  if (code === 'LOGS_UNSUPPORTED') {
    return 'Logs not sent: ArcAid has this PC down as a device that cannot send logs (a pairing from before it knew Castcade PCs). Unpair and pair it again (Pairing tab), then press again.';
  }
  if (code === 'NO_REQUEST') return 'Logs not sent: ArcAid stopped waiting for them. Press again.';
  if (err.retryable) return `Logs not sent: ${err.message}. Press again when the connection is back.`;
  return `Logs not sent: ArcAid refused them (${typeof code === 'string' ? code : err.message}).`;
}

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 120_000;
export const DEFAULT_NV_ALIVE_POLL_MS = 3_000;
export const DEFAULT_HASH_WAIT_MS = 3_000;
export const UNKNOWN_TABLE = '(unknown table)';

type EventPayloads = {
  [K in keyof WitnessEvents]: Parameters<WitnessEvents[K]>[0];
};

interface OpenSession {
  launch: VpxLaunch;
  /** Process creation time when the lister knew it, else when the watch first saw the pid. */
  startedAt: number;
  lastCaptureAt: number | null;
  captures: number;
  playerUp: boolean;
  lastActivityAt: number;
  /** The (table, launch) key of the launch report sent for the current player session, if any. */
  reported: { table: string; launch: number } | null;
  /** Identity of the session's table file as far as it is resolved; null until a table is known. */
  identity: TableIdentity | null;
  /** What `identity` was resolved for (file path, or the bare name when no file was found). */
  identityFor: string | null;
  /** B19: the ROM `identity` was last pinned with (`pinIdentityByRom`), so a journal replay pins once. */
  identityRom: string | null;
  /** The background hash of the table file, when one is running. */
  hashing: Promise<void> | null;
  /** Settings and builds measured when the table became known; completed (adjustments, cheat flag) at capture. */
  attestation: Attestation | null;
  /** Live mode (journal tail + detector) when the table has a Castcade sidecar; null in basic mode. */
  live: LiveSession | null;
  /**
   * Journal sessions (`<tableId>@<stamp>`) this VPX process already read. One process can load several
   * tables from the editor; going back to a table re-tails its journal from the top, and its earlier
   * games in this process must not post twice. Across Castcade runs the guard is `posted-games.json` (B17).
   */
  liveRead: Set<string>;
  /** Basic mode on a table the import could patch (or not): the sentence Status shows under "Capture". */
  unpatchedNote: string | null;
  /** C11: what `noticeUnpatched` learned (class, ROM, readability), kept so the close-time capture can name its rung. */
  unpatched: UnpatchedFacts | null;
  /** C11: the table file `noticeUnpatched` looked at, when the import would patch it (Patch now). */
  patchablePath: string | null;
  /** F5 (B5.2): the script that ran against the table's embedded one, read at launch; null when not inspected. */
  scriptDiff: ScriptDiffReport | null;
  /** B18: the journals were searched for this player-up's table (once per player-up, reset when it goes down). */
  journalLooked: boolean;
  /** B18: the table file the journal's manifest named, while `launch.tablePath` still holds it. */
  journalPath: string | null;
  /**
   * B36: the end of the latest close-time (basic) read that sent a score for this VPX process. A journal game that
   * started before it was over when that read was made, and the read stood for it: live mode armed later never posts
   * it again or reports its start.
   */
  closePostedUntil: number | null;
}

type CaptureTrigger = 'player' | 'exit';

type PublishDecision =
  | { kind: 'skip'; players: number; score: number | null; detail: string }
  /** `gameOver` false = the player quit mid-game (B16), sent as `quit=1` with `quit_ball` when `ball` is known. */
  | { kind: 'score'; players: number; score: number; reason: string; gameOver: boolean | null; ball?: number | null; detail?: string };

/** B16: whether the game was quit before game over, and on which ball; nothing when unknown. */
export function quitWire(decision: { gameOver: boolean | null; ball?: number | null }): { quit?: boolean; quit_ball?: number } {
  if (decision.gameOver === null) return {};
  if (decision.gameOver) return { quit: false };
  const ball = decision.ball ?? null;
  return ball !== null && Number.isInteger(ball) && ball >= 1 && ball <= 10 ? { quit: true, quit_ball: ball } : { quit: true };
}

/** The sidecar's block 0 calls this; its presence in the first bytes of `<Table>.vbs` marks the file as ours. */
const SIDECAR_MARKER = 'Castcade_Init';
/** A `table_loaded` whose session stamp predates the VPX process by more than this is an earlier session's residue. */
const SESSION_STAMP_SLACK_MS = 15 * 60_000;
/** B36: a journal the pipe just opened is read for its `table_loaded` this many times, this far apart (10 s in all). */
const PIPE_LOOKS = 20;
const PIPE_LOOK_STEP_MS = 500;
/** B28: from reading a start to believing it with no further line: `START_SETTLE_SEC` and room for the journal's lag. */
const START_SETTLE_WAIT_MS = START_SETTLE_SEC * 1000 + 1500;

export { parseSessionStamp };

/** `a` is an older dotted version than `b` ("0.3.0" before "0.3.1"); false when either does not parse. */
/** C18.2: the recipe-A version whose Stern SAM patches watch the balls-played audit. */
export const SAM_BALLS_RECIPE = '0.3.3';
/** C18.4: the recipe-A version whose Stern SAM patches also watch the extra-balls audit after it. */
export const SAM_EXTRA_BALLS_RECIPE = '0.3.4';

/**
 * C18.2: does this Stern SAM table's patch journal its balls-played audit? Its manifest names the audit, and the patch
 * that ran (`ran`, the `table_loaded` recipe version; the manifest's own before the table loads) is 0.3.3 or later, so a
 * table opened on an older patch is never promised ball ends.
 */
export function samBallsJournaled(manifest: Manifest | null, ran: string | null): boolean {
  if (!manifest || manifest.recipe !== 'A' || manifest.samBallCounter === undefined || manifest.samBallCounter === null) return false;
  return !versionOlder(ran ?? manifest.recipeVersion, SAM_BALLS_RECIPE);
}

export function versionOlder(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  if (pa.some((n) => !Number.isInteger(n)) || pb.some((n) => !Number.isInteger(n))) return false;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** B15: what Status and the balloon say when a table started on an older Castcade patch than this build makes. */
/** C10: what the player is told when the VPX editor saved Castcade's patch into the table's own script. */
export function embeddedPatchNote(table: string): string {
  return `${table}'s own script carries Castcade's patch: the VPX editor saved it into the table. Games still post. Castcade is putting a fresh patch beside the table now; it loads the next time you open the table.`;
}

export function oldPatchNote(table: string, ran: string): string {
  return `${table} started with an older Castcade patch (recipe ${ran}; this build makes ${RECIPE_VERSION}), made before Castcade updated. Close the table and open it again so every game posts live.`;
}

/** B12: what Status says on a machine whose live score the hook cannot see (patched or not). */
export function unreadableNote(table: string, reason: string): string {
  return `${table}: this machine's live score can't be read yet (${reason}). At most the last game of this session posts, when the table closes.`;
}

/** Live mode for one session: the hook's journal followed and decoded while the table is open. */
interface LiveSession {
  tail: JournalTail;
  detector: JournalDetector;
  tableId: string;
  path: string;
  /** Lines waiting for the pump (fed to the detector inside the serial chain), each with the file position just past it. */
  lines: { text: string; end: number; backlog: boolean }[];
  pumpScheduled: boolean;
  /** A15: the file position just past the line being pumped, and past the accepted `table_loaded` line. */
  lineEnd: number;
  loadedEnd: number;
  /** A15: the line being pumped was in the file before this witness read it (`JournalTail.backlog`). */
  lineBacklog: boolean;
  /** B28: the detector's `pendingStart` after the last line, and the end of the line that start is on. */
  pendingStart: number | null;
  pendingStartEnd: number | null;
  /** B28: running while a start waits to be believed. */
  settleTimer: TimerHandle | null;
  /** B28: the table closed (or the witness stopped): a start still waiting is not believed any more. */
  stopped: boolean;
  /** A15: game events of lines ending at or before this were delivered by the witness this one replaced (`WitnessDeps.resume`). */
  quietUntil: number | null;
  /** The current `table_loaded` belongs to this VPX process (not an earlier session in the same file). */
  accepted: boolean;
  /**
   * A17.14: the journal said `table_exit` after the accepted `table_loaded`: the player (the game window) ended and,
   * while this VPX process stays open, the table sits in VPX's editor, where no game can be played. False again at
   * the next accepted `table_loaded` (Play pressed in the editor).
   */
  exited: boolean;
  recipe: string | null;
  rom: string | null;
  /** When the hook initialised, from its session stamp; journal `t` values are seconds after this. */
  loadedAtMs: number | null;
  lastGameStartMs: number | null;
  games: number;
  /** Games posted from the journal; when > 0 the `.nv` capture at close is suppressed (it would repeat the last one). */
  captures: number;
  /** The import manifest for this table (pins the `.vpx` hash the sidecar was rendered for), when found. */
  manifest: Manifest | null;
  /** The hook's session stamp from `table_loaded` (half of every attempt key). */
  sessionStamp: string | null;
  /** The game in progress on a limited-attempts board (ADR 0029): set at game start, cleared at capture. */
  attempt: AttemptStatus | null;
  /** B17: the game in progress as `posted-games.json` keys it; set at game start, recorded and cleared at capture. */
  gameKey: string | null;
  /** B17: the game in progress was posted by an earlier Castcade run (a restart replayed it); its events are ignored to its end. */
  skipGame: boolean;
  /** The last `engine` sample the hook wrote (hook 0.4.0), whatever the game state. */
  engineLast: EngineSample | null;
  /** The samples that belong to the game in progress: the one in force at its start, then every change. */
  engineGame: EngineSample[];
  /** B6.1: player 1's score moves in the game in progress (flag only, never a gate). */
  scoreTrack: ScoreTrack;
  /** B7.3: the controller since this table loaded; null when it is not followed, and then `tiltNot` says why. */
  tilt: NudgeTrack | null;
  tiltNot: NudgeEvidence | null;
  pad: PadReader | null;
  padFails: number;
  padTimer: unknown;
  /**
   * B26.4: the ROM counted a Midnight Madness during the game in progress (the detector's `midnight_madness`): set
   * when its audit goes up, cleared at the next game start. The capture of that game says so.
   */
  midnightRan: boolean;
  /**
   * B12: why live mode cannot read this ROM's machine (`liveSupport`), set when the hook names the ROM; null
   * when it can. The journal is still followed, but Status says what really happens: at most one score at close.
   */
  unreadable: string | null;
  /**
   * C18: whether this table's ball ends reach the companion. Following the journal does not say it: a Stern SAM or a
   * Bally / Stern M100 machine is followed for its scores and its game end and gives no ball end (`liveSupport`'s
   * `ballEnds`). True for a machine whose map has the ball in NVRAM and for an original's script recipe (it journals
   * `ball_end` itself); false with `noBallEnds`, the reason, for a machine followed without them; null until the
   * recipe and the ROM are known (from the import manifest when live mode arms, then from the hook's `table_loaded`).
   */
  ballEnds: boolean | null;
  noBallEnds: string | null;
  /**
   * B15: the Status line when the table loaded a patch older than this build renders (`recipe_version` in
   * `table_loaded`), e.g. one opened while the sidecar watch was still re-making patches after an update. Null when current.
   */
  oldPatchNote: string | null;
  /** C11: the patch is the table's own script (C10), not a sidecar beside it. */
  embedded: boolean;
  /** C11: the hook's `lib` and `recipe_version` from `table_loaded`, for the close-time rung. */
  lib: string | null;
  recipeVersion: string | null;
  /** C11: the map attached to the detector (recipe A), so the close can decode where the game stood. */
  map: CompiledMap | null;
}

/** Where the patcher keeps import manifests: beside the witness module's own files. The shell uses the same rule. */
export function manifestDirFor(dataDir: string): string {
  return joinPath(dataDir, 'tables');
}

const iso = (ms: number) => new Date(ms).toISOString();
const sec = (ms: number) => Math.floor(ms / 1000);

function joinPath(dir: string, name: string): string {
  const sepChar = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir.replace(/[\\/]+$/, '') + sepChar + name;
}

/** Map ArcAid's wire `status` for a score to the module's outcome vocabulary. */
export function outcomeForWire(
  status: string | null,
  wire: { reasons?: string[]; fallback?: string | null; notCounted?: string | null } = {},
): { outcome: CaptureOutcome; detail?: string } {
  // B20: ArcAid says why a play counted in no tournament ("no open game matched …", "played before … went
  // up in …", "your device is set to send to …"); shown so the player need not ask.
  const why = wire.notCounted?.trim() ? `: ${wire.notCounted.trim()}` : '';
  switch (status) {
    case null:
    case 'ingested':
    case 'global':
      return { outcome: 'ingested', ...(status === 'global' ? { detail: `recorded on the Global Scoreboard${why ? `; not counted for a board${why}` : ''}` } : {}) };
    case 'duplicate':
    case 'global_duplicate':
      return { outcome: 'duplicate' };
    case 'no_match':
      return { outcome: 'skipped', detail: `ArcAid: no open game or catalogue entry matched this table${why}` };
    case 'invalid':
      return { outcome: 'rejected', detail: 'ArcAid: invalid score' };
    case 'not_sanctioned': {
      // ArcAid 2.165.0 (item 11): the tournament held the score out. A Sanctioned rule failed, or (the
      // same wire status, ADR 0029) the attempt was refused: "no game start was reported for this score",
      // "reported late". The reasons are the server's own words; the play still reached the Global
      // Scoreboard when `fallback` says so. Shown on the Status page so the player knows what to change.
      const reasons = (wire.reasons ?? []).filter((r) => r.trim().length > 0);
      const held = reasons.length > 0 ? `: ${reasons.join('; ')}` : '';
      const went = wire.fallback === 'global' ? '; recorded on the Global Scoreboard instead'
        : wire.fallback === 'global_duplicate' ? '; already on the Global Scoreboard' : '';
      return { outcome: 'rejected', detail: `ArcAid: not counted for the tournament${held}${went}` };
    }
    default:
      return { outcome: 'rejected', detail: `ArcAid: ${status}` };
  }
}

/**
 * B21: ArcAid's `ATTEMPT_REFUSAL_TEXT.not_started` ("you have not pressed Start attempts for this table on Arcaid yet —
 * this play used no attempt"), answered as `no_match` on the attempt call (W38). Matched on its opening words so a
 * change of punctuation after the dash does not lose the state.
 */
export function isNotStartedReason(reason: string | null | undefined): boolean {
  return !!reason && reason.trim().toLowerCase().startsWith('you have not pressed start attempts');
}

/** B21: what Status says on a game start that used no attempt because Start attempts was not pressed. */
export const NEEDS_START_TEXT = 'This table needs Start attempts: press the button on Status, then start a new game.';

/** B21: the one line Status shows under the Start attempts button for ArcAid's answer to a press. */
export function attemptStartText(answer: AttemptStartAnswer): string {
  if (answer.status === 'started') {
    const names = answer.started.map((r) => r.game).filter((g) => g.trim() !== '');
    const again = answer.started.length > 0 && answer.started.every((r) => r.alreadyStarted) ? ' (already started)' : '';
    return `Start attempts pressed for ${names.length > 0 ? names.join(', ') : 'this device'}${again}`;
  }
  return answer.reason ?? `ArcAid answered "${answer.status ?? 'nothing'}" to Start attempts`;
}

/** What the player is told about a game start on a limited-attempts board (ADR 0029, "Castcade's half", item 2). */
export function attemptStatusFor(key: string, posted: PostResult): AttemptStatus {
  const base = { key, n: null, of: null, remaining: null, late: false, game: null, needsStart: false };
  if (posted.state === 'queued') return { ...base, state: 'queued', text: 'offline: this attempt will not count' };
  if (posted.state === 'rejected') return { ...base, state: 'rejected', text: `ArcAid refused the attempt: ${posted.error.message}` };
  const a = posted.attempt ?? null;
  const late = a?.late ?? false;
  const lateText = late ? ' (reported late: this score will not count)' : '';
  switch (a?.status) {
    case 'counted':
      return { ...base, state: 'counted', n: a.attempt, of: a.of, remaining: a.remaining, late, game: a.game, text: `Attempt ${a.attempt ?? '?'} of ${a.of ?? '?'}${lateText}` };
    case 'over_limit':
      return { ...base, state: 'over_limit', n: a.attempt, of: a.of, remaining: 0, late, game: a.game, text: 'No attempts left: this score will not count' };
    case 'unlimited':
      return { ...base, state: 'unlimited', game: a.game, text: '' };
    case 'no_match':
      if (isNotStartedReason(a.reason)) return { ...base, state: 'no_match', game: a.game, needsStart: true, text: NEEDS_START_TEXT };
      // B31: a game started while the player's attempts are paused (ArcAid ADR 0043): said for the whole game.
      if (a.practice) return { ...base, state: 'no_match', game: a.game, practice: a.practice, text: practiceGameText(a.practice) };
      return { ...base, state: 'no_match', text: '' };
    default:
      return { ...base, state: 'rejected', text: `ArcAid answered "${a?.status ?? 'nothing'}" to the attempt` };
  }
}

export function outcomeForPost(result: PostResult): { outcome: CaptureOutcome; detail?: string } {
  if (result.state === 'done') return outcomeForWire(result.wire?.status ?? null, result.wire ?? {});
  if (result.state === 'queued') return { outcome: 'queued', detail: result.error.message };
  return { outcome: 'rejected', detail: result.error.message };
}

export interface ResolvedTable {
  table: string;
  source: TableSource;
}

/**
 * Table name priority: command line (`-Play`, positional) or editor title as recorded on the
 * launch, then the ROM's descriptive name, then the ROM id itself.
 */
export function resolveTableName(launch: Pick<VpxLaunch, 'table' | 'tableSource'>, romName: string | null, rom: string | null): ResolvedTable | null {
  if (launch.table && launch.tableSource) return { table: launch.table, source: launch.tableSource };
  if (romName) return { table: romName, source: 'romname' };
  if (rom) return { table: rom, source: 'rom' };
  return null;
}

/** The table name and second name key a game start sends; the B21 press sends the same so it lands on the same games. */
function wireTableNames(launch: Pick<VpxLaunch, 'table' | 'tableSource'>, romName: string | null, rom: string | null): { table: string; slug: string | null } | null {
  const resolved = resolveTableName(launch, romName, rom);
  if (!resolved) return null;
  const table = postedTableName(resolved.table);
  return { table, slug: romName && postedTableName(romName) !== table ? postedTableName(romName) : null };
}

const SOURCE_TEXT: Record<TableSource, string> = {
  play: 'table from -Play',
  arg: 'table from the command line',
  title: 'table from the editor window title',
  romname: 'table name derived from the ROM (romnames.json)',
  rom: 'table name is the ROM id (no better name known)',
  journal: "table from the hook's journal",
};

/** B7.3: how often a controller reader that stopped is started again for one table, and how long after. */
const PAD_TRIES = 3;
const PAD_RETRY_MS = 5000;

export function createWitness(store: WitnessSettingsStore, deps: WitnessDeps = {}): Witness {
  const clock = deps.clock ?? realClock;
  const fs = deps.fs ?? nodeFs;
  const registry = deps.registry ?? createRegQueryReader();
  const lister = deps.lister ?? createPowershellLister();
  const vrProbe: VrProbe = deps.vrProbe === undefined ? createPowershellVrProbe() : (deps.vrProbe ?? NO_VR_PROBE);
  const log = deps.log ?? (() => {});
  const corpus = deps.corpus ?? createMapCorpus(store.get().mapsDir, fs);
  const emitter = new Emitter<EventPayloads>();
  const settleMs = deps.nvSettleMs ?? DEFAULT_NV_SETTLE_MS;
  const alivePollMs = deps.nvAlivePollMs ?? DEFAULT_NV_ALIVE_POLL_MS;

  const status: WitnessStatus = {
    paired: store.get().token !== null,
    running: false,
    vpxExe: null,
    nvramDir: null,
    mapsVersion: null,
    currentTable: null,
    currentIdentity: null,
    currentAttestation: null,
    vpsVersion: null,
    vpsIndex: null,
    lastCapture: null,
    queued: 0,
    lastHeartbeatAt: null,
    lastCheckinAt: null,
    sendingTo: null,
    lastError: null,
    note: null,
    captureMode: null,
    ballEnds: null,
    ballEndsNote: null,
    gamesSeen: null,
    tableInEditor: null,
    currentPid: null,
    currentVpxExe: null,
    vpxOpen: 0,
    watching: false,
    attempt: null,
    attemptStart: null,
    attemptTables: null,
    patchNow: null,
    lastClose: null,
    vrSetupWarning: null,
  };

  const sessions = new Map<number, OpenSession>();
  const identityStore = createIdentityStore(fs, store.get().dataDir, () => clock.now());
  const postedGames = createPostedGames(fs, store.get().dataDir, () => clock.now());
  /** B8: the served ROM map in use (fetched, or the cached copy); null = the seed alone. */
  let servedRoms: RomMap | null = null;
  /** B24: the refreshed copy under userData is read first; the bundled index is the fallback. */
  const vpsCacheDir = vpsRefreshDir(store.get().dataDir);
  const seedIndex: VpsIndex & { reload?: () => void } = deps.vpsIndex ?? createVpsIndex({ bundled: store.get().vpsDir, refreshed: vpsCacheDir }, fs);
  const vpsIndex = withServedRoms(seedIndex, () => servedRoms);
  const resolver = createIdentityResolver({ fs, index: vpsIndex, store: identityStore, now: () => clock.now(), log });
  let vpsRefresh: VpsRefresh | null = null;
  const updateVpsStatus = async (): Promise<void> => {
    const info = await vpsIndex.info().catch(() => null);
    status.vpsVersion = info?.version ?? null;
    status.vpsIndex = info ? { ...info, checkedAt: vpsRefresh?.state()?.checkedAt ?? null } : null;
  };
  const logVpsIndex = (): void => {
    const v = status.vpsIndex;
    if (v) log(`witness: VPS index ${v.source} ${shortVersion(v.version)} (${v.games} games, ${v.tables} table files, built ${v.builtAt ?? 'unknown'})`);
  };
  if (deps.vpsRefreshMs != null) {
    vpsRefresh = createVpsRefresh({
      dir: vpsCacheDir,
      fs,
      fetch: deps.fetch ?? ((input, init) => globalThis.fetch(input, init)),
      clock,
      log,
      intervalMs: deps.vpsRefreshMs,
      startDelayMs: deps.vpsRefreshDelayMs,
      onRefreshed: async () => {
        seedIndex.reload?.();
        await updateVpsStatus();
        logVpsIndex();
        emitStatus();
      },
    });
  }
  const hashWaitMs = deps.hashWaitMs ?? DEFAULT_HASH_WAIT_MS;
  const builds = createBuildAttester({ fs, registry, log });
  const env = deps.env ?? process.env;
  /** The nvram directory as of the last capture (or the first launch), with bytes for `sameGame`. */
  let baseline: NvSnapshot | null = null;
  /** A `.nv` change seen while VPX is open, waiting to settle. */
  let pending: { snapshot: NvSnapshot; lastChangeAt: number } | null = null;
  let nvTimer: TimerHandle | null = null;
  /** Capture waiting on a queued score post, by post id, so a late delivery updates the outcome. */
  const queuedCaptures = new Map<string, LastCapture>();
  let heartbeatTimer: TimerHandle | null = null;
  let chain: Promise<void> = Promise.resolve();
  let client: ArcaidClient | null = null;
  let clientBase: string | null = null;

  const emitStatus = () => {
    status.paired = store.get().token !== null;
    status.queued = queue.size();
    emitter.emit('status', { ...status });
  };
  const fail = (message: string) => {
    status.lastError = message;
    log(`witness: ${message}`);
    emitter.emit('error', message);
  };

  const arcaid = (): ArcaidClient => {
    const base = store.get().arcaidBaseUrl;
    if (!client || clientBase !== base) {
      client = new ArcaidClient({ baseUrl: base, fetch: deps.fetch, timeoutMs: deps.requestTimeoutMs, log });
      clientBase = base;
    }
    return client;
  };

  const queue = new PostQueue({
    dataDir: store.get().dataDir,
    client: arcaid,
    token: () => store.get().token,
    fs,
    clock,
    baseDelayMs: deps.queueBaseDelayMs,
    onSettled: (post: QueuedPost, result: PostResult) => {
      const capture = queuedCaptures.get(post.id);
      queuedCaptures.delete(post.id);
      if (result.state === 'rejected' && result.error.kind === 'auth') fail(result.error.message);
      if (capture && status.lastCapture && status.lastCapture.launchedAt === capture.launchedAt && status.lastCapture.table === capture.table) {
        const mapped = outcomeForPost(result);
        status.lastCapture = { ...status.lastCapture, outcome: mapped.outcome, ...(mapped.detail ? { detail: mapped.detail } : {}) };
        emitter.emit('capture', status.lastCapture);
      }
      emitStatus();
    },
    onError: fail,
  });

  // ------------------------------------------------------------------ heartbeat + check-in --

  const clearArcaidError = () => {
    if (status.lastError?.startsWith('ArcAid') || status.lastError === 'unpaired by ArcAid') status.lastError = null;
  };

  /**
   * Check in with ArcAid: an attestation that no table is open on this machine at this instant,
   * so it is never sent while a VPX process is running. Repeats are expected server-side.
   */
  const checkin = async (): Promise<void> => {
    const { token, deviceId } = store.get();
    if (!token || sessions.size > 0) return;
    try {
      const result = await arcaid().checkin(token, deviceId);
      status.lastCheckinAt = iso(clock.now());
      status.sendingTo = result.sendingTo;
      clearArcaidError();
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    emitStatus();
  };

  /**
   * E8: a player asked ArcAid for this device's logs (the id came on a heartbeat answer): build the bundle and send
   * it, once per id. Never touches the Witness status: a failed upload is a log line and a `fail` to ArcAid.
   */
  const logRequestsSeen = new Set<string>();
  /** The upload running for a request id: the heartbeat's answer and the app's own button (E8.3) never send one id twice at once. */
  const logUploads = new Map<string, Promise<LogUpload>>();
  const uploadLogBundle = (request: string, token: string, deviceId: string, ready?: LogBundleOut): Promise<LogUpload> => {
    const running = logUploads.get(request);
    if (running) return running;
    const run = (async (): Promise<LogUpload> => {
      let reason: 'collect_failed' | 'upload_failed' = 'collect_failed';
      try {
        const bundle = ready ?? (await deps.logBundle!());
        reason = 'upload_failed';
        await arcaid().uploadLogs(token, deviceId, request, bundle.tar);
        log(`witness: logs sent to ArcAid: ${bundle.files.length} file(s), ${Math.round(bundle.tar.length / 1024)} KB (${bundle.files.map((f) => f.name).join(', ')})`);
        return { ok: true, files: bundle.files.length, bytes: bundle.tar.length };
      } catch (err) {
        log(`witness: logs not sent (${reason}): ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, reason, err };
      }
    })().finally(() => logUploads.delete(request));
    logUploads.set(request, run);
    return run;
  };
  const sendLogs = async (request: string, token: string, deviceId: string): Promise<void> => {
    if (!deps.logBundle || logRequestsSeen.has(request)) return;
    logRequestsSeen.add(request);
    log(`witness: ArcAid asked for this device's logs (request ${request.slice(0, 8)})`);
    const sent = await uploadLogBundle(request, token, deviceId);
    if (!sent.ok) {
      await arcaid()
        .logsFailed(token, deviceId, request, sent.reason)
        .catch(() => undefined);
    }
  };

  /**
   * E8.3: "Send logs to Arcaid support" pressed in this app. The bundle is the one a log request gets; what differs
   * is who asks: this device, for its paired player (`requestLogs`, ArcAid W105), and ArcAid puts the bundle in the
   * Super Admin's list the moment it arrives. It is uploaded at once, not at the next heartbeat. Order matters: the
   * bundle is read BEFORE ArcAid is asked, because ArcAid takes one device-started request in 10 minutes and a
   * request that fails counts. For the same reason an upload that failed on the network is not reported as failed:
   * the request stays open at ArcAid (15 minutes), so a second press sends to the same request, and the next
   * heartbeat tries it once by itself. Never touches the Witness status; never throws.
   */
  let supportSend: Promise<SendLogsResult> | null = null;
  const sendLogsToSupport = (): Promise<SendLogsResult> => {
    supportSend ??= (async (): Promise<SendLogsResult> => {
      const { token, deviceId } = store.get();
      if (!token) return { ok: false, text: 'Logs not sent: this PC is not paired with ArcAid. Pair it first (Pairing tab); the logs go through its pairing.' };
      if (!deps.logBundle) return { ok: false, text: 'Logs not sent: this build cannot collect its logs.' };
      let bundle: LogBundleOut;
      try {
        bundle = await deps.logBundle();
      } catch (err) {
        log(`witness: logs not sent to Arcaid support (collect_failed): ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, text: `Logs not sent: this PC's logs could not be read (${err instanceof Error ? err.message : String(err)}).` };
      }
      let request: string;
      try {
        const asked = await arcaid().requestLogs(token, deviceId);
        request = asked.id;
        log(`witness: Send logs to Arcaid support (request ${request.slice(0, 8)}, ${asked.status === 'pending' ? 'one ArcAid already waited for' : 'new'})`);
      } catch (err) {
        log(`witness: logs not sent to Arcaid support: ArcAid did not take the request: ${err instanceof Error ? err.message : String(err)}`);
        return { ok: false, text: logsNotSentText(err) };
      }
      logRequestsSeen.add(request); // the heartbeat's answer names this id too, until ArcAid has the bundle
      const sent = await uploadLogBundle(request, token, deviceId, bundle);
      if (sent.ok) return { ok: true, text: `Logs sent to Arcaid support: ${sent.files} file${sent.files === 1 ? '' : 's'}, ${Math.round(sent.bytes / 1024).toLocaleString('en-US')} KB.` };
      if (sent.err instanceof ArcaidError && sent.err.retryable) {
        logRequestsSeen.delete(request);
        return { ok: false, text: `${logsNotSentText(sent.err)}${status.running ? ' Castcade also tries once more by itself within two minutes.' : ''}` };
      }
      await arcaid()
        .logsFailed(token, deviceId, request, sent.reason)
        .catch(() => undefined);
      return { ok: false, text: logsNotSentText(sent.err) };
    })().finally(() => {
      supportSend = null;
    });
    return supportSend;
  };

  const beat = async (): Promise<void> => {
    const { token, deviceId } = store.get();
    if (!token) return;
    try {
      const { logs } = await arcaid().heartbeat(token, deviceId);
      status.lastHeartbeatAt = iso(clock.now());
      clearArcaidError();
      if (logs) void sendLogs(logs, token, deviceId);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    emitStatus();
    await checkin();
    await refreshAttemptTables();
  };

  // ------------------------------------------------------- attempt controls per table (B37) --

  /** B37: practice games left on a paused table, as this PC's own pause (or a practice game's start) was told; by game id. */
  const practiceLeftByGame = new Map<string, number | null>();
  /** B37: the last press per table in this run, by game id. */
  const attemptPresses = new Map<string, NonNullable<AttemptTableStatus['press']>>();
  /** B37: the last tile answer, so a press's answer shows before the next read. */
  let lastTile: TileAnswer | null = null;

  /** `fresh`: just read from ArcAid (only then is a table no longer paused known, and its practice count dropped). */
  const applyTile = (tile: TileAnswer | null, fresh = false): void => {
    lastTile = tile;
    if (tile && fresh) {
      for (const t of tile.tables) if (t.state !== 'practice') practiceLeftByGame.delete(t.gameId);
    }
    const next = tile ? attemptTablesFrom(tile, practiceLeftByGame, attemptPresses) : null;
    if (JSON.stringify(next) === JSON.stringify(status.attemptTables ?? null)) return;
    status.attemptTables = next;
    emitStatus();
  };

  /**
   * B37: read ArcAid's open tables (the tile, read-only) for the attempt controls on Status: at every heartbeat and
   * after every press, never on a faster clock of its own. An ArcAid without the route (404) or that cannot name its
   * tables leaves `attemptTables` null (Status keeps B21's one button); an outage keeps the last answer. Never throws.
   */
  const refreshAttemptTables = async (): Promise<void> => {
    const { token, deviceId } = store.get();
    if (!token) {
      applyTile(null);
      return;
    }
    try {
      applyTile(await arcaid().tile(token, deviceId), true);
    } catch (err) {
      if (err instanceof ArcaidError && err.retryable) return;
      if (lastTile !== null || status.attemptTables) log(`witness: open tables not read: ${errText(err)}`);
      applyTile(null);
    }
  };

  /** B31: a practice game's start says how many practice games are left; kept for its table's line (matched by name). */
  const notePracticeLeft = (game: string | null, remaining: number | null): void => {
    if (!game || !lastTile) return;
    const row = lastTile.tables.find((t) => t.table !== null && t.table.trim().toLowerCase() === game.trim().toLowerCase());
    if (!row) return;
    practiceLeftByGame.set(row.gameId, remaining);
    applyTile(lastTile);
  };

  const scheduleHeartbeat = () => {
    if (heartbeatTimer !== null) clock.clearTimeout(heartbeatTimer);
    heartbeatTimer = clock.setTimeout(() => {
      heartbeatTimer = null;
      void beat().finally(() => {
        if (status.running && store.get().token) scheduleHeartbeat();
      });
    }, deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
  };

  const startHeartbeat = () => {
    if (!status.running || !store.get().token) return;
    void beat().finally(() => {
      if (status.running && store.get().token) scheduleHeartbeat();
    });
  };

  const stopHeartbeat = () => {
    if (heartbeatTimer !== null) clock.clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  };

  // ----------------------------------------------------------------------- ROM map (B8) --

  const romMapMs = deps.romMapRefreshMs ?? null;
  const romMapStore = createRomMapStore(fs, store.get().dataDir);
  let romMapCache: CachedRomMap | null = null;
  let romMapTimer: TimerHandle | null = null;

  /**
   * Revalidate the served map against the paired server (unpaired: no fetch). A failure keeps the cache; with no
   * cache the seed serves. One log line says which is in use.
   */
  const refreshRomMap = async (): Promise<void> => {
    const { token, arcaidBaseUrl } = store.get();
    let why = '';
    let served = false;
    if (!token) why = ' — not paired, no fetch';
    else {
      const r = await fetchRomMap(deps.fetch ?? ((input, init) => globalThis.fetch(input, init)), arcaidBaseUrl, romMapCache?.etag ?? null, deps.requestTimeoutMs);
      if (r.kind === 'fresh') {
        romMapCache = { fetchedAt: iso(clock.now()), etag: r.etag, map: r.map };
        served = true;
        await romMapStore.save(romMapCache).catch((err: unknown) => {
          why = ` — not cached: ${errText(err)}`;
        });
      } else if (r.kind === 'unchanged') served = romMapCache !== null;
      else why = ` — fetch failed: ${r.error}`;
    }
    servedRoms = romMapCache?.map ?? null;
    if (servedRoms) log(`witness: ROM map ${servedRoms.version} (${servedRoms.count} ROMs, ${served ? 'served' : 'cached'})${why}`);
    else log(`witness: ROM map ${(await vpsIndex.version().catch(() => null)) ?? 'unknown'} (seed)${why}`);
  };

  const scheduleRomMap = (ms: number) => {
    romMapTimer = clock.setTimeout(() => {
      romMapTimer = null;
      void refreshRomMap().finally(() => {
        if (status.running) scheduleRomMap(ms);
      });
    }, ms);
  };

  const startRomMap = async (): Promise<void> => {
    if (romMapMs === null) return;
    romMapCache = await romMapStore.load().catch((err: unknown) => {
      log(`witness: ROM map cache unreadable: ${errText(err)}`);
      return null;
    });
    servedRoms = romMapCache?.map ?? null;
    void refreshRomMap().finally(() => {
      if (status.running && romMapTimer === null) scheduleRomMap(romMapMs);
    });
  };

  const stopRomMap = () => {
    if (romMapTimer !== null) clock.clearTimeout(romMapTimer);
    romMapTimer = null;
  };

  // ------------------------------------------------------------------------------ helpers --

  const resolveDir = async (vpxExe: string | null): Promise<string | null> => {
    const resolved = await resolveNvramDir({ override: store.get().nvramDir, registry, vpxExe, fs });
    if (resolved.dir) log(`witness: nvram dir ${resolved.dir} (${resolved.source})`);
    return resolved.dir;
  };

  const serial = (fn: () => Promise<void>) => {
    chain = chain.then(fn).catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
  };

  const decode = (map: CompiledMap | null, bytes: Uint8Array | null): GameState | null => {
    if (!map || !bytes) return null;
    try {
      return decodeGameState(map, bytes);
    } catch {
      return null;
    }
  };

  const refreshBaseline = async (): Promise<void> => {
    baseline = status.nvramDir ? await snapshotNvFiles(fs, status.nvramDir, { readBytes: true }) : new Map();
    pending = null;
  };

  /** The session a `.nv` change belongs to: the one whose player is up, else the most recently active. */
  const activeSession = (): OpenSession | null => {
    let best: OpenSession | null = null;
    for (const s of sessions.values()) {
      if (!best || (s.playerUp && !best.playerUp) || (s.playerUp === best.playerUp && s.lastActivityAt > best.lastActivityAt)) best = s;
    }
    return best;
  };

  /** The process watch has run a whole poll since this witness was last started, and what it found has been taken in. */
  let looked = false;

  const refreshTableStatus = () => {
    const active = activeSession();
    status.watching = status.running && looked;
    status.currentTable = active?.launch.table ?? null;
    status.currentIdentity = active?.identity ?? null;
    status.currentAttestation = active?.attestation ?? null;
    const following = !!active?.live && active.live.unreadable === null;
    status.captureMode = active ? (following ? 'live' : 'basic') : null;
    status.attempt = active?.live?.attempt ?? null;
    status.note = sessions.size > 0 && !status.currentTable ? 'VPX is open; no table known yet' : active && !following ? active.unpatchedNote : (active?.live?.oldPatchNote ?? null);
    // C18: a table that is followed is not thereby a table whose ball ends are read (Stern SAM, Bally / Stern M100).
    const liveBallEnds = following ? (active?.live?.ballEnds ?? null) : null;
    status.ballEnds = !active ? null : following ? liveBallEnds : false;
    status.ballEndsNote = liveBallEnds === false ? (active?.live?.noBallEnds ?? null) : null;
    // A17 step 3: would a game on this table be seen? Only with evidence: this process's `table_loaded` was read, the
    // ball ends are (so the game's start and end are: a Stern SAM machine names its start late and has none), and for
    // an original the import manifest says the patch is whole (a partial one may journal no game start at all).
    const live = active?.live ?? null;
    const wholePatch = live !== null && (live.recipe === 'A' || (live.manifest !== null && (live.manifest.partial ?? []).length === 0));
    // (Review of PR 139: and only while the witness is watching. Paused, no journal line is read, and a game begun
    // since the pause is not seen.)
    status.gamesSeen = !active ? null : status.watching && following && live !== null && live.accepted && live.recipe !== null && liveBallEnds === true && wholePatch;
    // A17.14: the open table went back to VPX's editor (the journal's `table_exit` after this process's `table_loaded`,
    // and the process is still open). Known only from the journal: on a VR rig the player window has no title (C14).
    status.tableInEditor = !active || live === null || !status.watching || !live.accepted || live.stopped ? null : live.exited;
    status.currentPid = active?.launch.pid ?? null;
    status.currentVpxExe = active?.launch.exe ?? null;
    status.vpxOpen = sessions.size;
    // C11: the open table is in basic mode and the import would patch it: Status offers Patch now.
    status.patchNow = active && !active.live && active.patchablePath && active.launch.table ? { table: active.launch.table, vpxPath: active.patchablePath } : null;
  };

  // --------------------------------------------------------------------------- attestation --

  const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

  /**
   * The settings (ini) and builds (exe, DLL) in force for a session, measured when the table is
   * known and again at capture. Adjustments and the cheat flag need the ROM and are kept from the
   * session's previous attestation until the capture fills them in.
   */
  const measureAttestation = async (session: OpenSession): Promise<Attestation> => {
    const { launch } = session;
    const notes: string[] = [];
    const tablePath = session.identity?.filePath ?? launch.tablePath;
    const ini = await readIniAttestation({ fs, exe: launch.exe, iniPath: launch.iniPath, tablePath, tableIniPath: launch.tableIniPath, physics: session.identity?.physics ?? null, env }).catch((err: unknown) => {
      notes.push(`settings: ${errText(err)}`);
      return null;
    });
    const build = await builds.forExe(launch.exe).catch((err: unknown) => {
      notes.push(`build: ${errText(err)}`);
      return null;
    });
    // Headset or monitor: VR is initialised before the table loads, so the first sample (table
    // known) already says; the capture-time sample refreshes it while the process is still there.
    const vr = await vrProbe.sample(launch.pid).catch((err: unknown) => {
      notes.push(`vr: ${errText(err)}`);
      return null;
    });
    return {
      measuredAt: iso(clock.now()),
      ini,
      build,
      vr: vr ?? session.attestation?.vr ?? null,
      adjustments: session.attestation?.adjustments ?? null,
      vpmCheat: session.attestation?.vpmCheat ?? null,
      iniChanged: false,
      engine: null,
      tilt: session.live?.tiltNot ?? null,
      notes,
    };
  };

  /**
   * A6 (2026-10-31): sample VR again when the player has started (`table_loaded`: the hook runs inside the player,
   * so OpenVR is up by then). The table-known sample can predate it: on the owner's rig the table was known from the
   * editor's title, the sample said "monitor", and the match host opened the desktop panel while the game ran in the
   * headset. Updates the attestation the score and the match host read; the caller emits the status.
   */
  const resampleVrAtLoad = async (session: OpenSession): Promise<void> => {
    const vr = await vrProbe.sample(session.launch.pid).catch(() => null);
    // No answer keeps the earlier sample; no attestation yet means `measureAttestation` runs next and samples itself.
    if (!vr || !session.attestation) return;
    const before = session.attestation.vr;
    session.attestation = { ...session.attestation, vr };
    if (!before || before.inVr !== vr.inVr) log(`witness: play device ${playDeviceFor(vr)} (${describeVrEvidence(vr)})`);
  };

  // ------------------------------------------------------------------------------ identity --

  /**
   * Resolve the session's table identity from its file: the `-Play` path when there is one, else
   * `<name>.vpx` under the VPX `tables` folder (and the `tablesDir` setting). Idempotent per target;
   * the hash runs in the background and updates the status when it lands.
   */
  const resolveIdentity = async (session: OpenSession): Promise<void> => {
    const { launch } = session;
    let path = launch.tablePath;
    if (!path && launch.table) {
      const roots = await tableRootsFor(fs, launch.exe, [store.get().tablesDir]).catch(() => [] as string[]);
      path = await findTableFile(fs, launch.table, roots).catch(() => null);
    }
    const target = path ?? launch.table;
    if (!target || session.identityFor === target) return;
    session.identityFor = target;
    session.unpatched = null;
    session.patchablePath = null;
    if (session.live && (!path || tableBaseName(path) !== session.live.tableId)) await switchTable(session);
    if (path) await startLive(session, path);
    if (path && !session.live) await noticeUnpatched(session, path);
    if (path) await inspectScript(session, path);
    const identity = await resolver.fromFile(path, path ? tableBaseName(path) : launch.table);
    session.identity = identity;
    session.identityRom = null; // B19: a fresh file identity; the next `table_loaded` or start report pins it again
    if (identity.vpsGame) log(`witness: identity ${identity.vpsGame.name} (${identity.vpsGame.id}) / ${identity.vpsTable ? `${identity.vpsTable.label} (${identity.vpsTable.id}, ${identity.tableConfidence})` : `table ${identity.tableConfidence}`}`);
    else log(`witness: identity unresolved for ${target}: ${identity.notes.join('; ')}`);
    session.attestation = await measureAttestation(session);
    if (session.attestation.ini) log(`witness: settings ${describeIni(session.attestation.ini)}`);
    refreshTableStatus();
    emitStatus();
    if (path && !(identity.sha256 && identity.fingerprint)) {
      session.hashing = resolver
        .hash(identity)
        .then((hashed) => {
          if (session.identity && session.identity.filePath === hashed.filePath) {
            if (hashed.fingerprint && hashed.fingerprint !== session.identity.fingerprint) log(`witness: playfield ${hashed.fingerprint} for ${hashed.filePath}`);
            session.identity = {
              ...session.identity,
              sha256: hashed.sha256,
              fingerprint: hashed.fingerprint,
              notes: hashed.sha256 && hashed.fingerprint ? session.identity.notes : hashed.notes,
            };
            refreshTableStatus();
            emitStatus();
            void checkLiveHash(session, hashed.filePath, hashed.sha256);
          }
        })
        .finally(() => {
          session.hashing = null;
        });
    }
  };

  /** The identity a capture posts: the session's, upgraded by the ROM, with the hash if it is in time. */
  /**
   * B19: pin the session's identity to the ROM's game as soon as the ROM is known (the journal's
   * `table_loaded`), so the game-start report carries the same `vps_game` the score will. Resolved from
   * the file alone, "Tron Legacy (Stern 2011) VPW Mod v1.1" read as the 2016 original "TRON Legacy" and
   * ArcAid matched the start to nothing: the score then landed as `unreported` and used an attempt
   * (Krobs, 2026-10-29). The capture path re-pins anyway (`identityForCapture`); this is the early copy.
   */
  const pinIdentityByRom = async (session: OpenSession, rom: string | null): Promise<void> => {
    if (!rom || session.identityRom === rom) return;
    const before = session.identity;
    if (!before) return;
    const romName = await corpus.romName(rom);
    const pinned = await resolver.withRom(before, rom, romName);
    if (session.identity !== before) return; // the background hash landed meanwhile; the next call pins again
    session.identity = pinned;
    session.identityRom = rom;
    const was = before.vpsGame?.id ?? null;
    if (pinned.vpsGame && pinned.vpsGame.id !== was) {
      log(`witness: identity pinned by ROM ${rom}: ${pinned.vpsGame.name} (${pinned.vpsGame.id})${was ? `, was ${was}` : ', was unresolved'}`);
    }
  };

  const identityForCapture = async (session: OpenSession, rom: string | null, romName: string | null): Promise<TableIdentity | null> => {
    if (session.hashing) {
      let timer: TimerHandle | null = null;
      await Promise.race([session.hashing, new Promise<void>((r) => { timer = clock.setTimeout(r, hashWaitMs); })]);
      if (timer !== null) clock.clearTimeout(timer);
    }
    let identity = session.identity;
    if (!identity && !rom) return null;
    if (!identity) identity = await resolver.fromFile(null, session.launch.table);
    return resolver.withRom(identity, rom, romName);
  };

  /** The report key the capture for this player session will use (same table name, same launch second). */
  const sessionKey = (session: OpenSession): { table: string; launch: number } | null => {
    if (!session.launch.table) return null;
    return { table: postedTableName(session.launch.table), launch: sec(Math.max(session.startedAt, session.lastCaptureAt ?? 0)) };
  };

  /**
   * Open the session in ArcAid (launch-only report) once the table is known; idempotent per
   * (table, launch) so title churn and the player going up and down do not repeat it.
   */
  const reportLaunch = async (session: OpenSession): Promise<void> => {
    const { deviceId, token } = store.get();
    const key = sessionKey(session);
    if (!token || !key) return;
    if (session.reported && session.reported.table === key.table && session.reported.launch === key.launch) return;
    session.reported = key;
    const reported = await queue.submit({ kind: 'report', params: { device: deviceId, table: key.table, launch: key.launch } });
    if (reported.state === 'rejected') fail(reported.error.message);
  };

  /** Close the session in ArcAid (report with `exit`) without a score: live mode's end of session. */
  const closeReport = async (session: OpenSession, ended: number): Promise<void> => {
    const { deviceId, token } = store.get();
    const key = sessionKey(session);
    if (!token || !key) return;
    const reported = await queue.submit({
      kind: 'report',
      params: { device: deviceId, table: key.table, launch: key.launch, exit: sec(ended), dur: Math.max(0, Math.round((ended - key.launch * 1000) / 1000)) },
    });
    if (reported.state === 'rejected') fail(reported.error.message);
  };

  // ------------------------------------------------------------------------------ capture --

  /**
   * The one posting path for both modes: resolve identity and attestation, name the table for
   * ArcAid, send the player-session report (basic mode) and the score, record the outcome. A
   * `live` game leaves the player-session bookkeeping alone (`lastCaptureAt`, the nvram baseline,
   * the report): live mode reports the VPX session once when it opens and once at exit.
   */
  const publish = async (p: {
    session: OpenSession;
    rom: string | null;
    map: CompiledMap | null;
    /** The bytes the score came from: the `.nv` (basic) or the journal's shadow NVRAM (live). */
    nvBytes: Uint8Array | null;
    started: number;
    ended: number;
    decision: PublishDecision;
    details: string[];
    live: boolean;
    /** The key of this game's attempt call (live mode on a limited board); the score repeats it. */
    attemptKey?: string | null;
    /** F6: the engine values in force during this game, from the hook (live mode, hook 0.4.0). */
    engine?: EngineAttestation | null;
    /** B6.1: how the score moved during this game (live mode); a flag, never a gate. */
    plausibility?: ScorePlausibility | null;
    /** B7.3: held tilts during this game (live mode); a flag, never a gate. */
    tilt?: NudgeEvidence | null;
    /** C11: why this score was read only at close (`<reason>: <rung detail>`); leads the detail. */
    lead?: string | null;
    /** B26.4: the ROM counted a Midnight Madness during this game (live mode, a ROM with such an audit). */
    midnightRan?: boolean;
    /** B26.6: the detector watched that audit during this game, so `midnightRan` false means "did not run". */
    midnightMonitored?: boolean;
    /** B26.7: basic mode, the audit in the `.nv` before the sitting and after it (`midnightSpan`); null = not known. */
    midnightSpan?: 'same' | 'rose' | null;
  }): Promise<void> => {
    const { session, rom, map, nvBytes, started, ended, decision, details, live } = p;
    const { deviceId, token } = store.get();
    const romName = rom ? await corpus.romName(rom) : null;
    const identity = await identityForCapture(session, rom, romName).catch((err: unknown) => {
      details.push(`identity failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (identity) {
      session.identity = identity;
      if (identity.vpsGame) details.push(`VPS game ${identity.vpsGame.name} (${identity.vpsGame.id})${identity.vpsTable ? `, table ${identity.vpsTable.label} (${identity.vpsTable.id}${identity.confirmed ? ', confirmed' : identity.tableConfidence === 'exact' ? '' : `, ${identity.tableConfidence}`})` : ', table undecided'}`);
    }
    // Attestation: settings re-read now (the tweak menu writes the table ini at exit), adjustments
    // from the very bytes the score came from, the cheat flag for this ROM.
    const launchIni = session.attestation?.ini ?? null;
    const measured = await measureAttestation(session);
    const adjustments = map && nvBytes && rom ? adjustmentsReport(rom, decodeAdjustments(map, nvBytes)) : null;
    const vpmCheat = rom ? await vpmCheatFlag(registry, rom).catch(() => null) : null;
    const iniChanged = launchIni !== null && measured.ini !== null && iniWire(launchIni) !== iniWire(measured.ini);
    const engine = p.engine ?? null;
    const tilt = p.tilt ?? null;
    const attestation: Attestation = { ...measured, adjustments, vpmCheat, iniChanged, engine, tilt };
    session.attestation = attestation;
    if (attestation.ini) details.push(describeIni(attestation.ini));
    if (iniChanged) details.push('settings changed during the session');
    if (live) details.push(describeEngine(engine));
    if (live) details.push(describeScorePlausibility(p.plausibility ?? null));
    if (tilt) details.push(describeNudge(tilt));
    if (rom) details.push(describeAdjustments(adjustments));
    details.push(describeBuild(attestation.build));
    if (attestation.vr) details.push(describeVr(attestation.vr));
    if (session.scriptDiff) details.push(describeScriptDiff(session.scriptDiff));

    const resolved = resolveTableName(session.launch, romName, rom);
    const table = resolved?.table ?? UNKNOWN_TABLE;
    // What ArcAid sees: the catalogue-grade name, plus the ROM's own name as the `slug` fallback key.
    const wireTable = resolved ? postedTableName(resolved.table) : UNKNOWN_TABLE;
    const wireSlug = romName && postedTableName(romName) !== wireTable ? postedTableName(romName) : null;
    if (resolved) details.push(SOURCE_TEXT[resolved.source]);
    if (wireTable !== table) details.push(`sent to ArcAid as "${wireTable}"${wireSlug ? ` (or "${wireSlug}")` : ''}`);
    // B26: some WPC ROMs start a bonus multiball when the machine's clock (the PC's, through VPinMAME) passes midnight
    // during a ball. B26.4: said only when the ROM's own audit of the mode went up during this game (live mode), never
    // guessed from the clock; a ROM without such an audit is not monitored. A flag in the log and the capture detail.
    if (decision.kind === 'score' && p.midnightRan) {
      details.push(MIDNIGHT_GAME_NOTE);
      log(`witness: ${table}: ${MIDNIGHT_GAME_NOTE}`);
    }
    // B26.6 (owner ruling 2026-11-22): the tournament decides (refuse, or flag only) from the device's clock: was a game
    // of a Midnight Madness title in play at local midnight. ArcAid has `started` and `ended`; it needs this PC's offset
    // from UTC to know where midnight was. With it goes what this rig knows about the mode: the adjustment as it reads
    // in the bytes the score came from (both modes), and whether the ROM counted the mode (live mode, a watched audit).
    // B26.7: basic mode reads the same audit from the `.nv` before and after the sitting: unchanged = it ran in no game
    // of the sitting; higher = it ran in one of them, which basic mode cannot name (it posts the last game only).
    const midnight = midnightEvidence(map, rom);
    const midnightOn = map && nvBytes ? midnightEnabled(map, midnight, nvBytes) : null;
    const span = live ? null : (p.midnightSpan ?? null);
    if (decision.kind === 'score' && span === 'rose') {
      details.push(MIDNIGHT_SPAN_NOTE);
      log(`witness: ${table}: ${MIDNIGHT_SPAN_NOTE}`);
    }
    const midnightParam = midnightWire({
      setting: midnight.setting && midnightOn !== null ? { enabled: midnightOn, adjustment: midnight.setting.name } : null,
      ran: live ? (p.midnightMonitored ? p.midnightRan === true : null) : span === 'same' ? false : null,
      ranSpan: span === 'rose',
    });

    const durationSec = Math.max(0, Math.round((ended - started) / 1000));
    const result: LastCapture = {
      table,
      rom,
      players: decision.players,
      score: decision.score,
      launchedAt: iso(started),
      exitedAt: iso(ended),
      outcome: 'skipped',
      identity,
      attestation,
      mode: live ? 'live' : 'basic',
    };

    if (!live && token && resolved) {
      const reported = await queue.submit({
        kind: 'report',
        params: { device: deviceId, table: wireTable, launch: sec(started), exit: sec(ended), dur: durationSec },
      });
      if (reported.state === 'rejected') fail(reported.error.message);
    }

    if (decision.kind === 'skip') {
      result.outcome = 'skipped';
      details.unshift(decision.detail);
    } else if (!token) {
      result.outcome = 'skipped';
      details.unshift('not paired with ArcAid');
    } else {
      const posted = await queue.submit({
        kind: 'score',
        params: {
          device: deviceId,
          table: wireTable,
          rom,
          slug: wireSlug,
          score: decision.score,
          started: sec(started),
          ended: sec(ended),
          dur: durationSec,
          reason: decision.reason,
          ...quitWire(decision),
          vps_game: identity?.vpsGame?.id ?? null,
          vps_table: identity?.vpsTable?.id ?? null,
          table_sha256: identity?.sha256 ?? null,
          ...(identity?.fingerprint ? { fingerprint: identity.fingerprint } : {}),
          ...(scriptDiffWire(session.scriptDiff) ? { script_diff: scriptDiffWire(session.scriptDiff) } : {}),
          table_save_rev: identity?.saveRev ?? null,
          ini: iniWire(attestation.ini),
          adjustments: adjustmentsWire(adjustments),
          build: buildWire(attestation.build, vpmCheat),
          // 0.2.10: headset or monitor, when sampled. ArcAid 2.166.0 puts it on the device axis.
          ...(playDeviceFor(attestation.vr) ? { play_device: playDeviceFor(attestation.vr)! } : {}),
          ...(p.attemptKey ? { attempt: p.attemptKey } : {}),
          ...(engineWire(engine) ? { engine: engineWire(engine) } : {}),
          ...(scorePlausibilityWire(p.plausibility ?? null) ? { score_plausibility: scorePlausibilityWire(p.plausibility ?? null) } : {}),
          ...(nudgeWire(tilt) ? { nudge: nudgeWire(tilt) } : {}),
          utc_offset: utcOffsetMinutes(started),
          ...(midnightParam ? { midnight: midnightParam } : {}),
        },
      });
      const mapped = outcomeForPost(posted);
      result.outcome = mapped.outcome;
      if (posted.state === 'done' && posted.wire?.attempt) {
        result.attempt = posted.wire.attempt;
        details.push(`attempt ${posted.wire.attempt.n} of ${posted.wire.attempt.of}`);
      }
      if (posted.state === 'done' && posted.wire?.tournament && (mapped.outcome === 'ingested' || mapped.outcome === 'duplicate')) result.tournament = posted.wire.tournament;
      for (const d of [decision.detail, mapped.detail]) if (d) details.unshift(d);
      if (posted.state === 'queued') {
        const last = queue.pending()[queue.size() - 1];
        if (last) queuedCaptures.set(last.id, result);
      }
      if (posted.state === 'rejected' && posted.error.kind === 'auth') fail(posted.error.message);
    }

    if (p.lead) details.unshift(p.lead);
    result.detail = details.join('; ');
    if (!live) {
      session.lastCaptureAt = ended;
      if (decision.kind === 'score' && token) session.closePostedUntil = Math.max(session.closePostedUntil ?? 0, ended);
      await refreshBaseline();
    }
    session.captures++;
    status.lastCapture = result;
    log(`witness: ${table} → ${result.outcome} (${result.detail})`);
    emitter.emit('capture', result);
    emitStatus();
  };

  /**
   * Basic mode's capture: `changed` are the `.nv` names that differ from the baseline (newest
   * first), `after` the snapshot they were seen in. Decides from the file, then publishes.
   */
  const capture = async (session: OpenSession, changed: string[], after: NvSnapshot, trigger: CaptureTrigger, endedFallback: number): Promise<void> => {
    const nvramDir = status.nvramDir;
    const started = Math.max(session.startedAt, session.lastCaptureAt ?? 0);
    const name = changed[0] ?? null;
    const rom = name ? romFromNvName(name) : null;
    const details: string[] = [];

    const mtime = name ? after.get(name)?.mtimeMs : undefined;
    const ended = mtime !== undefined && mtime >= started && mtime <= clock.now() + 60_000 ? mtime : endedFallback;
    if (changed.length > 1) details.push(`${changed.length} .nv files changed; using the newest (${name})`);
    if (!nvramDir) details.push('VPinMAME nvram directory not found (set it in settings)');

    let map: CompiledMap | null = null;
    let before: GameState | null = null;
    let afterState: GameState | null = null;
    let nvBytes: Uint8Array | null = null;
    if (rom && name && nvramDir) {
      map = await corpus.mapFor(rom);
      try {
        nvBytes = await fs.readFile(joinPath(nvramDir, name));
        afterState = decode(map, nvBytes);
      } catch (err) {
        details.push(`could not read ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
      before = decode(map, baseline?.get(name)?.bytes ?? null);
    }
    details.push(trigger === 'player' ? 'captured when the player closed' : 'captured at VPX exit');
    const decision = decideCapture({ table: session.launch.table ?? UNKNOWN_TABLE, rom, map, before, after: afterState, launchedAtMs: started, exitedAtMs: ended });
    // C11: why it came to a close-time read, in the rung vocabulary of `exit-rung.ts`; also what Status says after the close.
    const rung = exitRungOf(session);
    if (rung) {
      status.lastClose = { table: session.live?.tableId ?? session.launch.table ?? UNKNOWN_TABLE, at: iso(ended), rung: rung.rung, kind: rung.kind, text: rung.note, vpxPath: rung.patchable ? session.patchablePath : null };
    }
    const lead = rung ? `${decision.kind === 'score' ? decision.reason : 'no score'}: ${rung.detail}` : null;
    const span = name ? midnightSpan(map, midnightEvidence(map, rom), baseline?.get(name)?.bytes ?? null, nvBytes) : null;
    await publish({ session, rom, map, nvBytes, started, ended, decision, details, live: false, lead, midnightSpan: span });
  };

  /** C11: the rung a close-time read fell on, from what the session knew; null when no table was ever named. */
  const exitRungOf = (session: OpenSession): ExitRung | null => {
    const live = session.live;
    const table = live?.tableId ?? session.launch.table;
    if (!table) return null;
    let facts: LiveFacts | null = null;
    if (live) {
      const shadow = live.detector.shadow;
      facts = {
        sidecar: !live.embedded,
        loaded: live.accepted,
        lib: live.lib,
        recipe: live.recipe,
        recipeVersion: live.recipeVersion,
        rom: live.rom,
        unreadable: live.unreadable,
        noMap: live.recipe === 'A' && live.rom !== null && live.map === null,
        partial: live.manifest?.partial ?? [],
        summary: live.accepted ? live.detector.summary() : null,
        state: live.accepted && live.map && shadow ? decodeGameState(live.map, shadow) : null,
      };
    }
    return exitRungFor({ table, live: facts, unpatched: session.unpatched });
  };

  // ---------------------------------------------------------------------------- live mode --

  /** Where the hook writes journals; null disables live mode (no `%LOCALAPPDATA%`, or a test that says so). */
  const journalRoot: string | null = deps.journalDir === undefined ? (env.LOCALAPPDATA ? journalDir(env.LOCALAPPDATA) : null) : deps.journalDir;
  const manifestDir = manifestDirFor(store.get().dataDir);

  /**
   * Layer 2 of the stale-sidecar guard: the table file's hash landed (identity resolution); when
   * the manifest pinned a different file, the sidecar is for another version — disable it and say so.
   */
  const checkLiveHash = async (session: OpenSession, vpxPath: string | null, sha256: string | null): Promise<void> => {
    const live = session.live;
    if (!live || !vpxPath || !sha256 || !live.manifest?.vpxSha256 || live.manifest.vpxSha256 === sha256) return;
    // The manifest must be this table's: another table loaded in the same VPX process has its own (2026-10-26:
    // Walking Dead's hash against AC/DC's manifest disabled a good sidecar).
    if (tableBaseName(vpxPath) !== live.tableId) return;
    try {
      const stale = await disableSidecar(fs, vpxPath);
      fail(`Castcade patch for ${live.tableId} was made for another version of this table; disabled (${stale}) — re-import it from Castcade`);
    } catch (err) {
      log(`witness: could not disable the stale sidecar of ${live.tableId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /** A table runs the hook when `<Table>.vbs` sits beside its `.vpx` and carries the sidecar's marker. */
  /** C10: the table's own script carries Castcade's marker (a sidecar the VPX editor saved back into the `.vpx`). */
  const hasEmbeddedPatch = async (vpxPath: string): Promise<boolean> => {
    try {
      const script = await readVpxScript(fs, vpxPath);
      return script !== null && isOurSidecar(decodeScript(script.bytes));
    } catch {
      return false;
    }
  };

  const hasSidecar = async (vpxPath: string): Promise<boolean> => {
    const sidecar = vpxPath.replace(/\.vpx$/i, '.vbs');
    if (sidecar === vpxPath) return false;
    // The whole file, not a head: block 0 goes after the table's own opening comments, and a long banner put
    // the marker past the old 8 KB head (AC/DC at byte 10,866; 8 of the owner's 102 tables), so those tables
    // were judged unpatched and never armed live mode (2026-10-26). A sidecar is a few hundred KB.
    try {
      return Buffer.from(await fs.readFile(sidecar)).toString('latin1').includes(SIDECAR_MARKER);
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  };

  /**
   * Arm live mode for a session whose table file has a sidecar: tail the hook's journal for that
   * table id from its first byte (the hook may have written `table_loaded` before the process watch
   * saw the launch) and feed the detector. Lines are pumped through the serial chain so a ROM's map
   * is attached before the deltas that follow its `table_loaded` are decoded.
   */
  /**
   * A table opened in basic mode (0.2.12): tell the player once per table per run that only the last
   * game will post, and whether the import would fix it (the script classifies as recipe A).
   */
  const noticedUnpatched = new Set<string>();
  /** B15: one balloon per table load that ran an older patch (`<tableId>@<session stamp>`). */
  const noticedOldPatch = new Set<string>();
  /** C10: one balloon per table per run for a patch the VPX editor saved into the table itself. */
  const noticedEmbeddedPatch = new Set<string>();
  const noticeEmbeddedPatch = (vpxPath: string): void => {
    if (noticedEmbeddedPatch.has(vpxPath)) return;
    noticedEmbeddedPatch.add(vpxPath);
    const table = tableBaseName(vpxPath);
    const message = embeddedPatchNote(table);
    log(`witness: ${message}`);
    emitter.emit('notice', { kind: 'embedded_patch', table, vpxPath, title: 'Castcade: patch saved into the table', message });
  };
  /**
   * F5 (B5.2): which script ran and how it differs from the table's own. VPX 10.8 runs a same-basename sidecar
   * instead of the embedded script; Castcade's own sidecar is undone exactly (`unpatchRecipeA`) so only a person's
   * edits remain. Flag only: the report rides on the score, nothing here refuses a capture.
   */
  const inspectScript = async (session: OpenSession, vpxPath: string): Promise<void> => {
    try {
      const script = await readVpxScript(fs, vpxPath);
      if (!script) return;
      const embeddedText = decodeScript(script.bytes);
      // C10: the table's own script can be Castcade's patch itself (the VPX editor saved a sidecar into the .vpx):
      // the baseline is the script underneath, and with no sidecar beside the table that patch is what ran.
      const underneath = isOurSidecar(embeddedText) ? unpatchRecipeA(embeddedText) : null;
      const embedded = underneath ?? embeddedText;
      let sidecar: string | null = null;
      try {
        sidecar = decodeScript(await fs.readFile(sidecarPathFor(vpxPath)));
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      let report: ScriptDiffReport;
      if (sidecar === null) report = scriptDiffReport(embedded, embedded, { ran: underneath !== null ? 'castcade' : 'embedded', baseline: 'embedded' });
      else if (isOurSidecar(sidecar)) {
        const own = unpatchRecipeA(sidecar);
        const r = scriptDiffReport(embedded, own ?? sidecar, { ran: 'castcade', baseline: 'embedded' });
        report = r.hunks.length > 0 || r.truncated || own === null ? { ...r, ran: 'castcade_edited' } : r;
      } else report = scriptDiffReport(embedded, sidecar, { ran: 'foreign', baseline: 'embedded' });
      session.scriptDiff = report;
      if (report.ran !== 'embedded' && report.ran !== 'castcade') log(`witness: ${describeScriptDiff(report)} on ${tableBaseName(vpxPath)}`);
    } catch (err) {
      log(`witness: script inspection failed for ${tableBaseName(vpxPath)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const noticeUnpatched = async (session: OpenSession, vpxPath: string): Promise<void> => {
    const table = tableBaseName(vpxPath);
    const cls = await readVpxScript(fs, vpxPath)
      .then((script) => (script !== null ? classifyScript(decodeScript(script.bytes)) : null))
      .catch(() => null);
    // B12: the import will not patch a machine whose live score the hook cannot see, so do not send the player there.
    const rom = cls?.cls === 'A' ? cls.facts.rom ?? null : null;
    const map = rom ? await corpus.mapFor(rom).catch(() => null) : null;
    const support = rom ? liveSupport(map) : null;
    // C1.1: originals of class B, C and D have a recipe too; class E (generic) still has none.
    const patchable = cls !== null && recipeFor(cls.cls) !== null && (cls.cls !== 'A' || support === null || support.readable);
    // An original (no ROM) leaves no NVRAM, so basic mode posts nothing at all for it: say so (TNA, rig 2026-10-28).
    // Classes B–E only: X (unclassified, e.g. no _KeyDown) says nothing about a ROM.
    const original = cls !== null && ['B', 'C', 'D', 'E'].includes(cls.cls);
    // C11: kept on the session so the close-time capture names its rung without reading the script again.
    const manifest = await readManifest(fs, manifestPathFor(manifestDir, table)).catch(() => null);
    const hadManifest = manifest !== null;
    // C11.2: the manifest's sidecar is gone, nothing was disabled (`.stale`), and the table file is as the manifest recorded
    // it: another program removed the patch (the owner's rig 2026-11-01: Defender quarantined one rendered .vbs). Patch now
    // writes it again and it goes again, so the note sends the player to the quarantine, not just to the button.
    const gone = async (p: string): Promise<boolean> => fs.stat(p).then(() => false, () => true);
    const patchRemoved =
      manifest !== null &&
      (await gone(manifest.sidecarPath)) &&
      (await gone(stalePathFor(vpxPath))) &&
      (await fs.stat(vpxPath).then((s) => s.size === manifest.vpxSize && s.mtimeMs === manifest.vpxMtimeMs, () => false));
    session.unpatched = { cls: cls?.cls ?? null, clsReason: cls?.facts.reason ?? null, rom, patchable, support: support ? { readable: support.readable, reason: support.reason } : null, noMap: rom !== null && map === null, hadManifest, patchRemoved };
    session.patchablePath = patchable ? vpxPath : null;
    const message = patchable
      ? patchRemoved
        ? `${table} is not patched: the Castcade patch beside it was removed from disk after it was written, most likely by an antivirus quarantine of the .vbs (Windows Security → Protection history). Allow it there, press Patch now, then relaunch the table; until then only the last game of this session will post.`
        : `${table} is not patched: only the last game of this session will post. Press Patch now (or Settings → Import tables → Patch my tables), then relaunch the table.`
      : support && !support.readable
        ? unreadableNote(table, support.reason)
        : original
          ? `${table} is an original table (no ROM). Castcade can't read an original's score yet, so games on it won't post.`
          : `${table} has no Castcade patch and its script type has no recipe yet: only the last game of this session will post.`;
    session.unpatchedNote = message;
    refreshTableStatus();
    if (noticedUnpatched.has(vpxPath)) return;
    noticedUnpatched.add(vpxPath);
    emitter.emit('notice', { kind: 'unpatched', table, patchable, vpxPath, title: patchable ? 'Castcade: table not patched' : original ? 'Castcade: score not read' : 'Castcade: basic mode', message });
  };

  /**
   * C18: whether a table of this recipe and ROM gives the companion its ball ends, and why not when it is followed
   * without them. Recipe A asks the ROM's map (`liveSupport`); the script recipes journal `ball_end` themselves.
   * Null: not known (no recipe named, or a recipe-A table that names no ROM).
   */
  const ballEndsFor = async (recipe: string | null, rom: string | null, manifest: Manifest | null = null, ran: string | null = null): Promise<{ ballEnds: boolean | null; reason: string | null }> => {
    if (recipe === null) return { ballEnds: null, reason: null };
    if (recipe !== 'A') return { ballEnds: true, reason: null };
    if (!rom) return { ballEnds: null, reason: null };
    const support = liveSupport(await corpus.mapFor(rom).catch(() => null));
    if (support.via === 'sam_end_counter' && samBallsJournaled(manifest, ran)) return { ballEnds: true, reason: null };
    return { ballEnds: support.readable && support.ballEnds, reason: noBallEndsReason(support) };
  };

  const startLive = async (session: OpenSession, vpxPath: string): Promise<void> => {
    if (session.live || !journalRoot) return;
    const embedded = !(await hasSidecar(vpxPath).catch(() => false));
    if (embedded) {
      // C10: no sidecar, but the table's own script is Castcade's patch (the VPX editor saved it there): it journals
      // like a sidecar, so live mode arms; the player is told once and the shell renders a fresh sidecar over it.
      if (!(await hasEmbeddedPatch(vpxPath))) return;
      noticeEmbeddedPatch(vpxPath);
    }
    const tableId = tableBaseName(vpxPath);
    const path = joinPath(journalRoot, journalFileName(tableId));
    const manifest = await readManifest(fs, manifestPathFor(manifestDir, tableId)).catch(() => null);
    // C18: the manifest names the recipe and the ROM before VPX has loaded the table, so a match lobby hears whether
    // this table's ball ends are read when live mode arms, not after its first sentence. `table_loaded` has the last word.
    const early = manifest ? await ballEndsFor(manifest.recipe, manifest.rom, manifest) : { ballEnds: null, reason: null };
    const live: LiveSession = {
      tail: new JournalTail(path, { fs, clock, pollMs: deps.journalPollMs, from: 'start' }),
      detector: new JournalDetector(),
      tableId,
      path,
      lines: [],
      pumpScheduled: false,
      lineEnd: 0,
      loadedEnd: 0,
      lineBacklog: false,
      pendingStart: null,
      pendingStartEnd: null,
      settleTimer: null,
      stopped: false,
      quietUntil: null,
      accepted: false,
      exited: false,
      recipe: null,
      rom: null,
      loadedAtMs: null,
      lastGameStartMs: null,
      games: 0,
      captures: 0,
      manifest,
      sessionStamp: null,
      attempt: null,
      gameKey: null,
      skipGame: false,
      engineLast: null,
      engineGame: [],
      scoreTrack: new ScoreTrack(),
      tilt: null,
      tiltNot: null,
      pad: null,
      padFails: 0,
      padTimer: null,
      midnightRan: false,
      unreadable: null,
      ballEnds: early.ballEnds,
      noBallEnds: early.reason,
      oldPatchNote: null,
      embedded,
      lib: null,
      recipeVersion: null,
      map: null,
    };
    session.live = live;
    // C11: live mode replaces basic mode for this table: no Patch now, no unpatched rung.
    session.unpatched = null;
    session.patchablePath = null;
    live.tail.on('line', (line) => {
      live.lines.push({ text: line, end: live.tail.lineEnd, backlog: live.tail.backlog });
      if (!live.pumpScheduled) {
        live.pumpScheduled = true;
        serial(() => pumpLive(session, live));
      }
    });
    live.tail.on('truncated', () => {
      // Another file now: its positions mean nothing against the mark.
      live.quietUntil = null;
      log(`witness: journal ${live.tableId} restarted from the top`);
    });
    live.tail.on('error', (err) => fail(`journal ${live.tableId}: ${err.message}`));
    live.tail.start();
    log(`witness: live mode armed for ${tableId} (${path})`);
    refreshTableStatus();
    emitStatus();
  };

  /**
   * The editor loaded another table in the same VPX process: finish the old table's journal and let the
   * new one arm its own. The old table's games were posted live, so its close-time `.nv` write is folded
   * into the baseline rather than captured again under the new table's name.
   */
  const switchTable = async (session: OpenSession): Promise<void> => {
    const old = session.live;
    if (!old) return;
    await stopLive(session);
    session.live = null;
    session.unpatchedNote = null;
    session.unpatched = null;
    session.patchablePath = null;
    session.scriptDiff = null;
    log(`witness: ${old.tableId}: another table loaded in the same VPX process; stopped following its journal`);
    if (old.captures > 0) {
      pending = null;
      await refreshBaseline();
    }
  };

  /**
   * B18: Castcade started while the player window was already up, whose title names no table (`launch null`
   * until play ended: no live mode, no overlay, games posted only at close; rig 2026-10-30T03:49Z). The table
   * in play is the one whose journal has a `table_loaded` inside this process's lifetime; its import manifest
   * gives the `.vpx`, so identity and live mode then arm as for `-Play`. Never throws.
   */
  const tableFromJournal = async (session: OpenSession, playerUp = true): Promise<void> => {
    const { launch } = session;
    if (launch.table !== null || journalRoot === null) return;
    session.journalLooked = true;
    try {
      // The same rule as `onJournalEvent` uses to accept a `table_loaded` as this process's.
      const slack = launch.startedAt !== null ? 90_000 : SESSION_STAMP_SLACK_MS;
      const c = await newestJournalSince(fs, journalRoot, session.startedAt - slack);
      if (!c) {
        if (playerUp) log(`witness: pid ${launch.pid}: the player is up with no table name and no journal of this process; waiting for play to end`);
        return;
      }
      await nameFromJournal(session, c, "the hook's journal");
    } catch (err) {
      fail(`pid ${launch.pid}: could not read the hook's journals: ${errText(err)}`);
    }
  };

  /** B18, B36: the session's table is the one of this journal of its process; its import manifest gives the `.vpx`. */
  const nameFromJournal = async (session: OpenSession, c: JournalCandidate, from: string): Promise<void> => {
    const { launch } = session;
    const manifest = await readManifest(fs, manifestPathFor(manifestDir, c.tableId)).catch(() => null);
    const tablePath = manifest?.vpxPath ?? null;
    const table = tablePath ? tableBaseName(tablePath) : (c.table ?? c.tableId);
    // In place, not a copy: the watch keeps this object and updates it from later titles (an editor title
    // naming a table still wins over the journal), and its exit event hands the same object back.
    launch.table = table;
    launch.tablePath = tablePath;
    launch.tableSource = 'journal';
    session.journalPath = tablePath;
    log(`witness: pid ${launch.pid}: table ${table} from ${from} (${c.path}, session ${c.sessionStamp ?? '?'})`);
  };

  /**
   * B36: a hook opened the companion's journal pipe for `journalPath`: a table was just loaded in VPX. A VPX process
   * whose window title names no table (the editor of some VPX builds says nothing until play ends: saecrow 2026-12-04,
   * a whole game posted at close, then again 4.5 minutes later with its start reported late) is named from that
   * journal now, so live mode arms before the first ball. Only when one VPX process is open and none is hidden: the
   * pipe does not say which process connected. A table the command line or an editor title named is left to them (the
   * title's word wins, B18); a table named by an earlier journal is renamed (another table loaded in that VPX). The
   * `table_loaded` follows the connection's header, so the file is looked at again until it is there. Never throws.
   */
  const onJournalOpened = async (journalPath: string, look = 1): Promise<void> => {
    if (!status.running || journalRoot === null) return;
    const name = journalPath.split(/[\\/]/).pop() ?? '';
    if (!/\.jsonl$/i.test(name)) return;
    try {
      const open = [...sessions.values()];
      // Already followed: its tail reads the new load itself (`table_loaded`).
      if (open.some((s) => s.live && !s.live.stopped && (s.live.path.split(/[\\/]/).pop() ?? '').toLowerCase() === name.toLowerCase())) return;
      const again = (why: string): void => {
        if (look >= PIPE_LOOKS) {
          log(`witness: ${name} opened through the journal pipe, but ${why}; no table named from it`);
          return;
        }
        clock.setTimeout(() => serial(() => onJournalOpened(journalPath, look + 1)), PIPE_LOOK_STEP_MS);
      };
      if (open.length === 0) return again('no VPX process was seen');
      if (open.length > 1 || watch.hidesAny()) {
        if (open.some((s) => s.launch.table === null || s.launch.tableSource === 'journal')) {
          log(`witness: ${name} opened through the journal pipe with ${open.length > 1 ? `${open.length} VPX processes` : 'a hidden VPX process'} open; the pipe does not say which loaded it, so no table is named from it`);
        }
        return;
      }
      const session = open[0]!;
      const { launch } = session;
      if (launch.table !== null && launch.tableSource !== 'journal') return;
      const slack = launch.startedAt !== null ? 90_000 : SESSION_STAMP_SLACK_MS;
      const c = await journalLoadedSince(fs, journalRoot, name, session.startedAt - slack);
      if (!c) return again(`no table_loaded of pid ${launch.pid}'s lifetime reached it`);
      await nameFromJournal(session, c, 'the journal its hook opened through the pipe');
      session.journalLooked = true;
      refreshTableStatus();
      emitStatus();
      await reportLaunch(session);
      await resolveIdentity(session);
    } catch (err) {
      fail(`journal pipe: could not name a table from ${name}: ${errText(err)}`);
    }
  };

  /** D1.1: the game on screen for the OBS overlay; announced only when it changes. */
  let liveGame: LiveGame | null = null;
  const setGame = (next: LiveGame | null): void => {
    if (JSON.stringify(next) === JSON.stringify(liveGame)) return;
    liveGame = next;
    emitter.emit('game', next);
  };

  const pumpLive = async (session: OpenSession, live: LiveSession): Promise<void> => {
    live.pumpScheduled = false;
    while (live.lines.length > 0) {
      const line = live.lines.shift()!;
      live.lineEnd = line.end;
      live.lineBacklog = line.backlog;
      const events = live.detector.feed(line.text);
      for (const ev of events) await onJournalEvent(session, live, ev);
      // After the events: they may carry the start that was pending until this line.
      const pending = live.detector.pendingStart;
      if (pending !== live.pendingStart) {
        live.pendingStart = pending;
        live.pendingStartEnd = pending === null ? null : line.end;
      }
    }
    armStartSettle(session, live);
  };

  /**
   * B28: the detector holds a start until the machine shows a game, and on a machine that is slow to score no line
   * comes to show it. After the wait the journal is read to its end first, so a line that takes the start back is
   * always heard before the start is believed.
   */
  const armStartSettle = (session: OpenSession, live: LiveSession): void => {
    const pending = live.detector.pendingStart;
    if (pending === null || live.settleTimer !== null || live.stopped || session.live !== live) return;
    live.settleTimer = clock.setTimeout(() => {
      live.settleTimer = null;
      serial(async () => {
        if (!status.running || live.stopped || session.live !== live) return;
        if (live.detector.pendingStart !== pending) return armStartSettle(session, live);
        if (deps.journalDrain) await deps.journalDrain(live.path).catch(() => undefined);
        await live.tail.poll().catch(() => {});
        await pumpLive(session, live);
        if (live.stopped || session.live !== live || live.detector.pendingStart !== pending) return;
        for (const ev of live.detector.settlePendingStart()) await onJournalEvent(session, live, ev);
        if (live.detector.pendingStart === null) {
          live.pendingStart = null;
          live.pendingStartEnd = null;
        }
      });
    }, START_SETTLE_WAIT_MS);
  };

  const clearStartSettle = (live: LiveSession): void => {
    if (live.settleTimer !== null) clock.clearTimeout(live.settleTimer);
    live.settleTimer = null;
  };

  /**
   * A15: how far the game events were delivered. It starts as the mark of the witness this one replaces, so a second
   * rebuild before this one has caught up still knows.
   */
  let mark: JournalMark | null = deps.resume ?? null;

  /**
   * A game event to the listeners (the match controller). Not a second time: an event of a line the replaced witness
   * already delivered is dropped here, after the journal's replay rebuilt everything else from it (the detector, the
   * game on screen, the attempt, the game count).
   */
  // ---------------------------------------------------------------------------- held tilts --

  /** B7.3: follow the controller of the table that just loaded, when VPX takes its nudge from one this can read. */
  const startTilt = async (session: OpenSession, live: LiveSession): Promise<void> => {
    if (!deps.padReader) return;
    const { launch } = session;
    let text = '';
    try {
      const main = await locateMainIni({ fs, exe: launch.exe, override: launch.iniPath, env });
      for (const path of [main, launch.tableIniPath ?? (session.identity?.filePath ? defaultTableIni(session.identity.filePath) : null)]) {
        if (path) text += `${new TextDecoder().decode(await fs.readFile(path).catch(() => new Uint8Array()))}\n`;
      }
    } catch (err) {
      log(`witness: ${live.tableId}: VPX's nudge settings could not be read (${errText(err)}); taking its defaults`);
    }
    const settings = readNudgeSettings(text);
    const support = nudgeSupport(settings, session.attestation?.build?.vpx?.version?.fileVersion ?? null);
    live.tilt = support.state === 'measured' ? new NudgeTrack(settings) : null;
    live.tiltNot = support.state === 'measured' ? null : nudgeNotMeasured(support.state, support.why);
    log(`witness: ${live.tableId}: ${live.tilt ? 'the controller is read for held tilts' : `held tilts are not checked (${support.why ?? support.state})`}`);
    if (live.tilt) startPad(live);
    else stopPad(live);
  };

  const startPad = (live: LiveSession): void => {
    if (!deps.padReader || !status.running || !live.tilt || live.pad || live.stopped || live.exited) return;
    live.pad = deps.padReader(
      (batch) => live.tilt?.pad(batch),
      (why) => {
        live.pad = null;
        live.padFails++;
        live.tilt?.fail('the controller reader stopped');
        log(`witness: ${live.tableId}: the controller reader stopped (${why})${live.padFails < PAD_TRIES ? '; starting it again' : '; not started again'}`);
        if (live.padFails < PAD_TRIES) live.padTimer = clock.setTimeout(() => startPad(live), PAD_RETRY_MS);
      },
    );
  };

  const stopPad = (live: LiveSession): void => {
    if (live.padTimer !== null) clock.clearTimeout(live.padTimer as Parameters<typeof clock.clearTimeout>[0]);
    live.padTimer = null;
    live.pad?.stop();
    live.pad = null;
  };

  const deliver = (live: LiveSession, ev: GameEvent): void => {
    // B28: a start is news by the line it happened on, not by the later line (or the timer) that settled it, which the
    // replaced witness may have reached sooner. Nothing else is delivered between the two.
    const end = ev.kind === 'game_start' && live.pendingStartEnd !== null ? live.pendingStartEnd : live.lineEnd;
    if (live.quietUntil !== null && end <= live.quietUntil) return;
    mark = { path: live.path, session: live.sessionStamp, loaded: live.loadedEnd, offset: live.lineEnd };
    delivering = live.lineBacklog;
    try {
      emitter.emit('event', ev);
    } finally {
      delivering = false;
    }
  };
  let delivering = false;

  const onJournalEvent = async (session: OpenSession, live: LiveSession, ev: JournalEvent): Promise<void> => {
    if (ev.kind === 'table_loaded') {
      // The file holds every session of this table; only the one that belongs to this VPX process counts.
      const stampMs = parseSessionStamp(ev.session);
      // With the real process creation time (CIM) a session stamp more than 90 s older than the
      // process is an earlier session's; without it, allow for a long poll gap.
      const slack = session.launch.startedAt !== null ? 90_000 : SESSION_STAMP_SLACK_MS;
      live.accepted = stampMs === null || stampMs >= session.startedAt - slack;
      if (!live.accepted) {
        log(`witness: journal ${live.tableId}: skipping an earlier session (${ev.session ?? '?'})`);
        return;
      }
      const readKey = ev.session ? `${live.tableId}@${ev.session}` : null;
      if (readKey && session.liveRead.has(readKey)) {
        live.accepted = false;
        log(`witness: journal ${live.tableId}: session ${ev.session} already read in this VPX process`);
        return;
      }
      if (readKey) session.liveRead.add(readKey);
      // A17.14: the player is up (again): the table is out of the editor.
      live.exited = false;
      live.loadedAtMs = stampMs ?? clock.now() - ev.t * 1000;
      live.lastGameStartMs = null;
      live.sessionStamp = ev.session ?? null;
      // A15: the same load of the same journal the replaced witness was reading: its events up to the mark are not news.
      live.loadedEnd = live.lineEnd;
      live.quietUntil = mark !== null && mark.path === live.path && mark.session === live.sessionStamp && mark.loaded === live.loadedEnd ? mark.offset : null;
      if (live.quietUntil !== null) log(`witness: journal ${live.tableId}: read again from the top after a restart; the game events up to byte ${live.quietUntil} were already delivered and are not repeated`);
      live.attempt = null;
      live.gameKey = null;
      live.skipGame = false;
      live.engineLast = null;
      live.engineGame = [];
      live.scoreTrack = new ScoreTrack(ev.recipe === 'A' ? ROM_SCORE_STEP : null);
      live.midnightRan = false;
      live.recipe = ev.recipe;
      live.rom = ev.rom;
      live.lib = ev.lib ?? null;
      live.recipeVersion = ev.recipeVersion ?? null;
      live.map = null;
      log(`witness: live mode: ${ev.table ?? live.tableId} loaded (recipe ${ev.recipe ?? '?'}, rom ${ev.rom ?? '-'}, hook ${ev.lib ?? '?'})`);
      await pinIdentityByRom(session, ev.rom);
      // B15: the patch VPX loaded predates this build (the re-make after an update had not reached it yet).
      const ran = ev.recipe === 'A' ? ev.recipeVersion : null;
      live.oldPatchNote = ran && versionOlder(ran, RECIPE_VERSION) ? oldPatchNote(live.tableId, ran) : null;
      if (live.oldPatchNote) {
        log(`witness: ${live.tableId}: loaded with recipe ${ran}, older than this build's ${RECIPE_VERSION}; asking the player to reopen it`);
        const key = `${live.tableId}@${ev.session ?? ''}`;
        if (!noticedOldPatch.has(key)) {
          noticedOldPatch.add(key);
          emitter.emit('notice', { kind: 'old_patch', table: live.tableId, title: 'Castcade: reopen this table', message: live.oldPatchNote });
        }
      }
      if (ev.recipe === 'A' && ev.rom) {
        const map = await corpus.mapFor(ev.rom);
        live.detector.setMap(map);
        live.map = map;
        if (!map) fail(`live mode: no map for ROM ${ev.rom}; games on ${live.tableId} will be captured at close only`);
        // B26.4: said once per load, so a log shows whether a game on this table could have been flagged at all.
        const audit = live.detector.midnightCounter;
        if (audit) log(`witness: ${live.tableId}: Midnight Madness is monitored on this machine (ROM ${ev.rom}, audit ${audit}); it is flagged when that count goes up during a game`);
        const support = liveSupport(map);
        live.unreadable = support.readable ? null : support.reason;
        if (!support.readable) {
          session.unpatchedNote = unreadableNote(live.tableId, support.reason);
          log(`witness: ${live.tableId}: live score can't be read on this machine (ROM ${ev.rom}, ${support.reason}); at most one score posts, at close`);
        }
        // C18: followed, but without its ball ends (Stern SAM, Bally / Stern M100). Said once per load, and in the status
        // a match lobby reads, so nobody is told "the table can report ball ends" on such a machine.
        // C18.2: on Stern SAM, read from the balls-played audit when the patch VPX loaded journals it.
        const samBalls = support.via === 'sam_end_counter' && samBallsJournaled(live.manifest, ev.recipeVersion);
        live.ballEnds = (support.readable && support.ballEnds) || samBalls;
        live.noBallEnds = samBalls ? null : noBallEndsReason(support);
        if (samBalls) {
          // C18.4: said per load, so a log shows whether an extra ball could be told from a ball end that night.
          const extra = !versionOlder(ev.recipeVersion ?? live.manifest?.recipeVersion ?? '', SAM_EXTRA_BALLS_RECIPE);
          log(
            `witness: ${live.tableId}: ball ends are read from the Stern SAM balls-played audit (ROM ${ev.rom}, NVRAM offset 0x${(live.manifest?.samBallCounter ?? 0).toString(16)}); ` +
              (extra
                ? 'an extra ball is read from the audit after it: its drain is not a ball end'
                : `this table loaded on a patch older than ${SAM_EXTRA_BALLS_RECIPE}, which does not journal the extra-balls audit: a drain with an extra ball pending is still taken for a ball end until the table is opened again`),
          );
        }
        if (live.noBallEnds) log(`witness: ${live.tableId}: ball ends can't be read on this machine (ROM ${ev.rom}, ${support.reason}): every game posts as it ends; in a match each turn on it is passed by hand`);
      } else {
        const be = await ballEndsFor(ev.recipe, ev.rom);
        live.ballEnds = be.ballEnds;
        live.noBallEnds = be.reason;
      }
      await resampleVrAtLoad(session);
      await startTilt(session, live);
      if (ev.locked !== null) live.tilt?.lock(live.loadedAtMs, ev.locked);
      setGame({ table: live.tableId, inGame: false, scores: [], player: null, ball: null });
      refreshTableStatus();
      emitStatus();
      return;
    }
    if (!live.accepted) return;
    if (ev.kind === 'high_scores_changed') {
      // A16.2: for the match's initials hold. Not a game event: no mark, no backlog; a line the replaced witness
      // already read (A15) is not news.
      if (live.quietUntil !== null && live.lineEnd <= live.quietUntil) return;
      log(`witness: ${live.tableId}: the machine wrote its high-score list (${ev.entries.map((h) => `${h.initials ?? '---'} ${h.score ?? '?'}`).join(', ')})`);
      emitter.emit('highScores', ev);
      return;
    }
    if (ev.kind === 'midnight_setting') {
      // B26.4: the adjustment that enables Midnight Madness, as the table's NVRAM reads now. The match shows it to
      // every player (`Witness.midnightSetting`, asked again on this status update).
      log(
        ev.setting
          ? `witness: ${live.tableId}: Midnight Madness is ${ev.setting.enabled ? 'ON' : 'OFF'} on this table (adjustment ${ev.setting.adjustment}, read from the table's NVRAM)`
          : `witness: ${live.tableId}: the Midnight Madness adjustment cannot be read right now`,
      );
      emitStatus();
      return;
    }
    if (ev.kind === 'table_exit') {
      // A17.14: the player ended (the detector has already turned a game still open into `game_abandoned`). The VPX
      // process may stay open with the table in its editor, where no game can be played; a VPX that is quitting is
      // gone a moment later. While this journal is being let go of (`stopLive`: the process ended, or the editor loaded
      // another table) nothing more is said.
      live.exited = true;
      stopPad(live);
      if (live.stopped) return;
      log(`witness: ${live.tableId}: the game window closed (table_exit); while this VPX stays open, the table is in its editor and no game can be played on it`);
      refreshTableStatus();
      emitStatus();
      return;
    }
    if (ev.kind === 'midnight_madness') {
      // B26.4: the ROM counted a Midnight Madness while a game was in play. The capture of this game says so; a match
      // flags the ball. Not a game event (no mark). A line read again after a restart (A15, or the journal's backlog
      // at start-up) still marks the game for its capture, but is not told to the match a second time, or late: the
      // ball it belongs to is not known any more.
      live.midnightRan = true;
      log(`witness: ${live.tableId}: Midnight Madness ran (the ROM's audit ${ev.audit} went from ${ev.from} to ${ev.to} during the game${ev.ball !== null ? `, ball ${ev.ball}` : ''})`);
      if ((live.quietUntil !== null && live.lineEnd <= live.quietUntil) || live.lineBacklog) return;
      emitter.emit('midnightMadness', ev);
      return;
    }
    const at = (live.loadedAtMs ?? clock.now()) + ev.t * 1000;
    // B7.3: kept by time, whatever the game state; the capture asks for its own game.
    if (ev.kind === 'current_scores') live.tilt?.scoreMoved(at);
    else if (ev.kind === 'ball_end') live.tilt?.ballEnd(at, ev.ball);
    else if (ev.kind === 'engine') live.tilt?.engine(ev.sample.nudge);
    else if (ev.kind === 'lock') {
      if (ev.locked !== null) live.tilt?.lock(at, ev.locked);
    }
    if (live.skipGame) {
      // B17: a game an earlier run posted, replayed after a restart. Follow it to its end and post nothing;
      // only the engine values carry over (the next game's `atStart` needs them).
      switch (ev.kind) {
        case 'current_scores':
          return;
        case 'engine':
          live.engineLast = ev.sample;
          return;
        case 'game_end':
        case 'game_abandoned':
          live.skipGame = false;
          live.gameKey = null;
          // It went out from the journal (in the earlier run), so the `.nv` rewrite at close must not post it again.
          live.captures++;
          return;
        default:
          break;
      }
    }
    // A6: the match controller hears every game event before the capture work below (a game_end's post can take
    // seconds); a game_start is announced once it is known not to be a replay.
    if (!live.skipGame && (ev.kind === 'current_scores' || ev.kind === 'ball_end' || ev.kind === 'game_end' || ev.kind === 'game_abandoned')) deliver(live, ev);
    switch (ev.kind) {
      case 'game_start':
        live.gameKey = postedGameKey(live.tableId, attemptKey(live.sessionStamp, live.loadedAtMs, ev.t));
        if (postedGames.has(live.gameKey)) {
          live.skipGame = true;
          log(`witness: journal ${live.tableId}: game ${live.gameKey} was posted by an earlier run; not posting it again`);
          break;
        }
        if (session.closePostedUntil !== null && at < session.closePostedUntil) {
          // B36: live mode armed after a close-time read of this process had already sent this sitting's score (the
          // `.nv` read as the player closed). That read stood for every game the journal had by then: following one
          // again posted the same score twice and reported its start late, which used an attempt (saecrow 2026-12-04).
          live.skipGame = true;
          log(`witness: journal ${live.tableId}: game ${live.gameKey} started before the close-time read of ${iso(session.closePostedUntil)}, which already sent this sitting's score; not posting it or reporting its start`);
          await postedGames.add(live.gameKey).catch((err: unknown) => fail(`posted games: ${err instanceof Error ? err.message : String(err)}`));
          break;
        }
        deliver(live, ev);
        live.lastGameStartMs = at;
        live.games++;
        session.lastActivityAt = clock.now();
        live.engineGame = live.engineLast ? [{ ...live.engineLast, t: ev.t }] : [];
        live.scoreTrack.reset();
        live.midnightRan = false;
        setGame({ table: live.tableId, inGame: true, scores: [], player: null, ball: null });
        await reportAttempt(session, live, ev.players ?? null, at, ev.t);
        break;
      case 'current_scores':
        if (live.lastGameStartMs !== null) live.scoreTrack.add(ev.scores[0] ?? null, ev.t, ev.ball);
        if (liveGame?.table === live.tableId && liveGame.inGame) {
          setGame({ ...liveGame, scores: ev.scores, player: ev.player !== null && ev.player >= 1 ? ev.player : null, ball: ev.ball !== null && ev.ball >= 1 ? ev.ball : null });
        }
        break;
      case 'engine':
        live.engineLast = ev.sample;
        if (live.lastGameStartMs !== null) live.engineGame.push(ev.sample);
        if (ev.sample.reason === 'init') log(`witness: ${describeEngine({ atStart: ev.sample, changes: [] })} on ${live.tableId}`);
        break;
      case 'game_end':
        setGame({ table: live.tableId, inGame: false, scores: ev.scores, player: null, ball: null });
        await captureLive(session, live, ev.scores, ev.players, at, 'game_over', null, null);
        break;
      case 'game_abandoned':
        setGame({ table: live.tableId, inGame: false, scores: ev.scores, player: null, ball: null });
        // Stern SAM has no ball in reach (B10): say so rather than "ball ?".
        await captureLive(session, live, ev.scores, null, at, 'shutdown', `abandoned${ev.ball !== null ? ` on ball ${ev.ball}` : ''}; score as of the exit`, ev.ball);
        break;
      case 'stale_sidecar':
        fail(`Castcade patch for ${live.tableId} is for an older version of the table (${ev.detail ?? 'size or date changed'}); re-import it`);
        break;
      case 'embedded_patch':
        log(`witness: the hook on ${live.tableId} runs from the table's own script${ev.original ? ` (${ev.original})` : ''}`);
        break;
      case 'warn':
        log(`witness: hook warning on ${live.tableId}: ${ev.msg ?? ''} ${ev.err ?? ''}`.trimEnd());
        break;
      default:
        break;
    }
  };

  /** One game from the journal: player 1 only, a positive score, posted with the hook's own timing. */
  const captureLive = async (
    session: OpenSession,
    live: LiveSession,
    scores: (number | null)[],
    players: number | null,
    endedAt: number,
    reason: 'game_over' | 'shutdown',
    note: string | null,
    /** The ball in play when the game was abandoned (B16's `quit_ball`), when the machine says. */
    ball: number | null,
  ): Promise<void> => {
    const rom = live.rom;
    const map = rom ? await corpus.mapFor(rom) : null;
    const score = scores[0] ?? null;
    const nonzero = scores.filter((s) => s !== null && s > 0).length;
    const n = Math.max(nonzero, players !== null && players >= 1 && players <= 4 ? players : 0);
    const started = live.lastGameStartMs ?? live.loadedAtMs ?? session.startedAt;
    const details: string[] = [`live: game ${Math.max(live.games, live.captures + 1)} of this session, from the hook's journal`];
    if (note) details.push(note);
    let decision: PublishDecision;
    if (n > 1) decision = { kind: 'skip', players: n, score, detail: `multi-player game (${n} players): not attributable to one account` };
    else if (score === null || score <= 0) decision = { kind: 'skip', players: n, score, detail: 'no score (player 1 score is 0)' };
    else decision = { kind: 'score', players: 1, score, reason, gameOver: reason === 'game_over', ball };
    const engine: EngineAttestation | null = live.engineGame.length > 0 || live.engineLast
      ? { atStart: live.engineGame[0] ?? live.engineLast, changes: live.engineGame.slice(1) }
      : null;
    await publish({ session, rom, map, nvBytes: live.detector.shadow, started, ended: endedAt, decision, details, live: true, attemptKey: live.attempt?.key ?? null, engine, plausibility: live.scoreTrack.result(), tilt: live.tilt?.result(started, endedAt, ball) ?? live.tiltNot, midnightRan: live.midnightRan, midnightMonitored: live.detector.midnightCounter !== null });
    // B17: whatever the outcome (the persisted queue owns delivery retries), this game is done: a restart must not replay it.
    if (live.gameKey) await postedGames.add(live.gameKey).catch((err: unknown) => fail(`posted games: ${err instanceof Error ? err.message : String(err)}`));
    live.gameKey = null;
    if (decision.kind === 'score') live.captures++;
    live.attempt = null;
    live.engineGame = [];
    refreshTableStatus();
    emitStatus();
  };

  /**
   * A game START on a limited-attempts board (ADR 0029, 0.2.11): tell ArcAid at once with a key the
   * score call will repeat. The call goes through the queue so an outage replays it (idempotent on
   * the key), but a late report uses the slot and its score is refused, so the player is told.
   */
  const reportAttempt = async (session: OpenSession, live: LiveSession, players: number | null, startedMs: number, t: number): Promise<void> => {
    const { deviceId, token } = store.get();
    if (!token) return;
    const rom = live.rom;
    const romName = rom ? await corpus.romName(rom) : null;
    const wire = wireTableNames(session.launch, romName, rom);
    const wireTable = wire?.table ?? UNKNOWN_TABLE;
    const wireSlug = wire?.slug ?? null;
    const key = attemptKey(live.sessionStamp, live.loadedAtMs, t);
    await pinIdentityByRom(session, rom); // B19: no-op once `table_loaded` pinned it
    const identity = session.identity;
    const playDevice = session.attestation ? playDeviceFor(session.attestation.vr) : null;
    const posted = await queue.submit({
      kind: 'attempt',
      params: {
        device: deviceId,
        table: wireTable,
        rom,
        slug: wireSlug,
        vps_game: identity?.vpsGame?.id ?? null,
        vps_table: identity?.vpsTable?.id ?? null,
        started: sec(startedMs),
        key,
        players,
        ...(playDevice ? { play_device: playDevice } : {}),
      },
    });
    live.attempt = attemptStatusFor(key, posted);
    log(`witness: attempt ${key} on ${wireTable}: ${live.attempt.state}${live.attempt.text ? ` (${live.attempt.text})` : ''}`);
    refreshTableStatus();
    emitStatus();
    // B37: a start that used an attempt (or a practice game) changes what the tables say left; read them once now.
    if (live.attempt.practice) notePracticeLeft(live.attempt.game, live.attempt.practice.remaining);
    if (live.attempt.state === 'counted' || live.attempt.state === 'over_limit' || live.attempt.practice) void refreshAttemptTables();
  };

  /**
   * Read the journal to its end now: C16.2, what the companion's pipe still holds for it reaches the file first (bounded
   * by the pipe; `drain` false: the caller already waited for it), then one read, then its lines through the detector.
   */
  const readToEnd = async (session: OpenSession, live: LiveSession, drain = true): Promise<void> => {
    if (drain && deps.journalDrain) await deps.journalDrain(live.path).catch(() => undefined);
    await live.tail.poll().catch(() => {});
    await pumpLive(session, live);
  };

  /**
   * Drain what the hook wrote last (`table_exit`), then stop following. `drained`: the VPX exit already waited for the
   * pipe (one wait per exit, so its bound is the whole wait); the table-switch path waits here.
   */
  const stopLive = async (session: OpenSession, drained = false): Promise<void> => {
    const live = session.live;
    if (!live) return;
    live.stopped = true;
    stopPad(live);
    clearStartSettle(live);
    await readToEnd(session, live, !drained);
    live.tail.stop();
    await pumpLive(session, live);
    if (liveGame?.table === live.tableId) setGame(null);
  };

  // ----------------------------------------------------------------------- alive nv poll --

  const stopNvPoll = () => {
    if (nvTimer !== null) clock.clearTimeout(nvTimer);
    nvTimer = null;
    pending = null;
  };

  const scheduleNvPoll = () => {
    if (!status.running || sessions.size === 0 || !status.nvramDir || nvTimer !== null) return;
    nvTimer = clock.setTimeout(() => {
      nvTimer = null;
      serial(nvTick);
    }, alivePollMs);
  };

  /** One look at the nvram dir while VPX is open: notice a change, wait for it to settle, capture. */
  const nvTick = async (): Promise<void> => {
    if (!status.running || sessions.size === 0 || !status.nvramDir || !baseline) return;
    const now = clock.now();
    const snap = await snapshotNvFiles(fs, status.nvramDir);
    if (pending) {
      if (changedNvFiles(pending.snapshot, snap).length > 0) {
        pending = { snapshot: snap, lastChangeAt: now };
      } else if (now - pending.lastChangeAt >= settleMs) {
        const changed = changedNvFiles(baseline, snap);
        pending = null;
        const session = activeSession();
        if (changed.length > 0 && session) {
          if (session.live && session.live.captures > 0) {
            // Live mode already posted every game; the `.nv` rewrite at close is the last one again.
            log(`witness: ${session.live.tableId}: .nv rewritten after ${session.live.captures} live capture(s); not re-posting`);
            await refreshBaseline();
          } else {
            await capture(session, changed, snap, 'player', now);
          }
        }
      }
    } else if (changedNvFiles(baseline, snap).length > 0) {
      pending = { snapshot: snap, lastChangeAt: now };
    }
    scheduleNvPoll();
  };

  // ----------------------------------------------------------------------------- sessions --

  /** A6.3: the openvr_api dll's verdict per file, so a start reads the dll again only when it changed. */
  const openVrDlls: OpenVrDllCache = new Map();
  /**
   * A6.3 (2026-11-25): `[PlayerVR] AskToTurnOn = 1` with OpenComposite (`ask-to-turn-on.ts`): the sentence goes on
   * Status and the Match tab (`vrSetupWarning`) and, with `say`, in the log. Checked at the witness's start for the
   * remembered exe and at every VPX start, with that start's `-Ini` and table. Never throws.
   */
  const checkVrSetup = async (exe: string | null, launch: Pick<VpxLaunch, 'iniPath' | 'tablePath' | 'tableIniPath'> | null, say: boolean): Promise<void> => {
    if (!exe) return;
    try {
      const seenRuntime = vrRuntimeOf(status.currentAttestation?.vr ?? status.lastCapture?.attestation?.vr ?? null);
      const facts = await readAskToTurnOn({ fs, exe, iniPath: launch?.iniPath, tablePath: launch?.tablePath, tableIniPath: launch?.tableIniPath, env, seenRuntime, cache: openVrDlls });
      const warning = askToTurnOnWarning(facts, exe);
      if (warning && say) log(`witness: VR setup: ${warning} (${describeAskToTurnOn(facts)})`);
      if (warning === (status.vrSetupWarning ?? null)) return;
      status.vrSetupWarning = warning;
      emitStatus();
    } catch (err) {
      log(`witness: VR setup not checked: ${errText(err)}`);
    }
  };

  const onLaunch = async (launch: VpxLaunch): Promise<void> => {
    // A6.3: first, so the line is in the log before VPX reaches its player.
    void checkVrSetup(launch.exe, launch, true);
    // I11.4.1: the VPX fork is witnessed like any VPX, but never becomes "the VPX exe" tables are started with.
    if (!isForkExe(launch.exe)) status.vpxExe = launch.exe;
    if (status.nvramDir === null) status.nvramDir = await resolveDir(launch.exe);
    const session: OpenSession = {
      launch,
      startedAt: launch.startedAt ?? launch.seenAt,
      lastCaptureAt: null,
      captures: 0,
      playerUp: false,
      lastActivityAt: launch.seenAt,
      reported: null,
      identity: null,
      identityFor: null,
      identityRom: null,
      hashing: null,
      attestation: null,
      live: null,
      liveRead: new Set(),
      unpatchedNote: null,
      unpatched: null,
      patchablePath: null,
      scriptDiff: null,
      journalLooked: false,
      journalPath: null,
      closePostedUntil: null,
    };
    sessions.set(launch.pid, session);
    // B18: Castcade started with the player already up; name the table before the launch line goes out.
    // C14: a VR rig with the preview window off has no window title at all while a table plays (Krobs 2026-11-12:
    // `launch null` for 3.5 minutes, a whole turn unread); with the process's start time known, a `table_loaded`
    // inside its lifetime is this process's table whatever the title says. An editor title stays the editor's word.
    const titleKind = parseWindowTitle(launch.title).kind;
    if (titleKind === 'player' || (titleKind === 'unknown' && launch.startedAt !== null)) await tableFromJournal(session, titleKind === 'player');
    if (!baseline) await refreshBaseline();
    refreshTableStatus();
    emitter.emit('launch', { table: launch.table, exe: launch.exe, pid: launch.pid, at: iso(launch.seenAt), startedAt: launch.startedAt });
    emitStatus();
    scheduleNvPoll();
    await reportLaunch(session);
    await resolveIdentity(session);
  };

  const onTitle = async (t: VpxTitle): Promise<void> => {
    const session = sessions.get(t.launch.pid);
    if (!session) return;
    session.playerUp = t.parsed.kind === 'player';
    session.lastActivityAt = t.at;
    if (!session.playerUp) session.journalLooked = false;
    // B18: an editor title named another table than the journal did; the journal's file is not this one's.
    const { launch } = session;
    if (session.journalPath !== null && launch.tablePath === session.journalPath && launch.table !== tableBaseName(session.journalPath)) {
      launch.tablePath = null;
      session.journalPath = null;
    }
    if (session.playerUp && launch.table === null && !session.journalLooked) await tableFromJournal(session);
    refreshTableStatus();
    emitStatus();
    // The editor named a table, or the player went up for another game on it: open that session.
    await reportLaunch(session);
    await resolveIdentity(session);
  };

  const onExit = async (exit: VpxExit): Promise<void> => {
    const { launch, exitedAt } = exit;
    const session = sessions.get(launch.pid);
    sessions.delete(launch.pid);
    // C16.2: through the companion's pipe, the journal's last lines (the last ball end, the game end, `table_exit`) can
    // still be on their way to the file when VPX is gone. They are read first, so neither the capture below nor a
    // listener of `exit` (the match forfeits a turn on it) acts on a journal without its end.
    const drained = !!session?.live;
    if (session?.live) await readToEnd(session, session.live);
    const durationSec = Math.max(0, Math.round((exitedAt - launch.seenAt) / 1000));
    emitter.emit('exit', { table: launch.table, at: iso(exitedAt), durationSec, pid: launch.pid });

    if (session) await stopLive(session, drained);
    if (session?.live && session.live.captures === 0) {
      // C11: live mode was armed and posted nothing: say why in one line, so a tester's companion.log alone answers it.
      const rung = exitRungOf(session);
      if (rung) log(`witness: ${session.live.tableId}: live mode produced no capture (${rung.rung}: ${rung.detail})`);
    }
    if (session?.live && session.live.captures > 0) {
      // Every game went out from the journal. Let VPinMAME's close-time write land so the baseline
      // is current, close the session in ArcAid, and post nothing more.
      if (status.nvramDir && baseline) await waitForNvChange(fs, status.nvramDir, baseline, { clock, timeoutMs: settleMs, pollMs: deps.nvPollMs ?? DEFAULT_NV_POLL_MS });
      pending = null;
      await refreshBaseline();
      await closeReport(session, exitedAt);
    } else if (session && status.nvramDir && baseline) {
      // Final chance: a `.nv` rewritten as the table closed, not yet captured by the alive poll.
      const change = await waitForNvChange(fs, status.nvramDir, baseline, { clock, timeoutMs: settleMs, pollMs: deps.nvPollMs ?? DEFAULT_NV_POLL_MS });
      pending = null;
      if (change.changed.length > 0) {
        await capture(session, change.changed, change.after, 'exit', exitedAt);
      } else if (session.captures === 0 && launch.table) {
        // A table we knew about ended without a ROM write: an original, or nothing was played.
        await capture(session, [], change.after, 'exit', exitedAt);
      }
    } else if (session && session.captures === 0 && launch.table) {
      const empty: NvSnapshot = new Map();
      await capture(session, [], empty, 'exit', exitedAt);
    }

    if (sessions.size === 0) {
      baseline = null;
      stopNvPoll();
    }
    refreshTableStatus();
    emitStatus();
    // No table is open on this machine any more: say so (this is what makes the lobby `ready`).
    if (sessions.size === 0) await checkin();
  };

  const watch = new ProcessWatch({ lister, clock, intervalMs: deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, hide: deps.hideProcess });
  watch.on('launch', (l) => serial(() => onLaunch(l)));
  watch.on('title', (t) => serial(() => onTitle(t)));
  watch.on('exit', (e) => serial(() => onExit(e)));
  watch.on('error', (err) => fail(`process watch: ${err.message}`));
  /** B36: the journal pipe's subscription while running. */
  let offJournalOpened: (() => void) | null = null;
  // Behind the launches and exits of the same poll: from here "no VPX" is something this witness knows.
  watch.on('polled', () =>
    serial(async () => {
      if (looked || !status.running) return;
      looked = true;
      refreshTableStatus();
      emitStatus();
    }),
  );

  // -------------------------------------------------------------------------------- public --

  return {
    async start() {
      if (status.running) return;
      status.running = true;
      looked = false;
      status.mapsVersion = await corpus.version().catch(() => null);
      await vpsRefresh?.start().catch((err: unknown) => log(`witness: VPS index refresh not started: ${errText(err)}`));
      await updateVpsStatus();
      logVpsIndex();
      status.nvramDir = await resolveDir(null);
      await queue.load();
      await identityStore.load().catch((err: unknown) => fail(`identity store: ${err instanceof Error ? err.message : String(err)}`));
      await postedGames.load().catch((err: unknown) => fail(`posted games: ${err instanceof Error ? err.message : String(err)}`));
      queue.resume();
      startHeartbeat();
      await startRomMap();
      void checkVrSetup(store.get().vpxExe ?? null, null, true);
      offJournalOpened = deps.journalOpened?.((path) => serial(() => onJournalOpened(path))) ?? null;
      watch.start();
      // A table that was being followed when `stop()` paused the watching: its journal continues where it stopped.
      for (const s of sessions.values()) {
        if (!s.live) continue;
        s.live.tail.start();
        startPad(s.live);
      }
      emitStatus();
    },

    async stop() {
      if (!status.running) return;
      status.running = false;
      // Not watching from here: what the status names is what was open now, and no game on it is seen any more.
      looked = false;
      refreshTableStatus();
      offJournalOpened?.();
      offJournalOpened = null;
      watch.stop();
      stopHeartbeat();
      stopRomMap();
      vpsRefresh?.stop();
      stopNvPoll();
      queue.stop();
      // A15: the journal tails stop too. Left running, a witness that a settings change replaced went on reading the
      // journal beside its replacement and posted the game in progress a second time when it ended.
      for (const s of sessions.values()) {
        if (!s.live) continue;
        // B28: `start()` picks the journal up again, and its next line settles a start that is still waiting.
        clearStartSettle(s.live);
        s.live.tail.stop();
        await s.live.tail.idle();
      }
      await chain;
      for (const s of sessions.values()) if (s.live) stopPad(s.live);
      emitStatus();
    },

    journalMark() {
      return mark ? { ...mark } : null;
    },

    deliveringBacklog() {
      return delivering;
    },

    async pair(code: string) {
      const { deviceId, deviceLabel } = store.get();
      try {
        const token = await arcaid().pair(code, deviceId, deviceLabel);
        await store.set({ token });
      } catch (err) {
        const message = err instanceof ArcaidError ? err.message : err instanceof Error ? err.message : String(err);
        fail(`pairing failed: ${message}`);
        emitStatus();
        throw new Error(message, { cause: err });
      }
      status.lastError = null;
      startHeartbeat();
      // B8: the map is fetched after pairing too, not only at the next start.
      if (romMapMs !== null && status.running) void refreshRomMap();
      void queue.flush();
      emitStatus();
    },

    async unpair() {
      await store.set({ token: null });
      stopHeartbeat();
      applyTile(null);
      emitStatus();
    },

    async confirmTable(filePath, vpsTableId) {
      const same = (i: TableIdentity | null | undefined): i is TableIdentity => !!i && i.filePath !== null && i.filePath.toLowerCase() === filePath.toLowerCase();
      const current = [...sessions.values()].map((s) => s.identity).find(same) ?? (same(status.lastCapture?.identity) ? status.lastCapture!.identity! : null);
      const pickedGame = current?.tableChoices.find((t) => t.id === vpsTableId)?.game;
      await identityStore.confirm(filePath, vpsTableId === null ? null : { vpsGameId: pickedGame?.id ?? current?.vpsGame?.id ?? null, vpsTableId });
      for (const s of sessions.values()) if (same(s.identity)) s.identity = resolver.applyConfirmation(s.identity);
      if (status.lastCapture && same(status.lastCapture.identity)) {
        status.lastCapture = { ...status.lastCapture, identity: resolver.applyConfirmation(status.lastCapture.identity) };
      }
      refreshTableStatus();
      emitStatus();
    },

    async startAttempts() {
      const { token, deviceId } = store.get();
      // The queue's word for a call made while unpaired, so every path says the same.
      if (!token) throw new ArcaidError('auth', 'not paired');
      const params: AttemptStartParams = { device: deviceId };
      const session = activeSession();
      if (session) {
        // The loaded table's identity as its game start would send it (reportAttempt), so the press lands on the
        // games its plays land on. Read, not re-pinned: B19 pins the identity at `table_loaded`.
        const rom = session.live?.rom ?? session.identityRom ?? null;
        const romName = rom ? await corpus.romName(rom).catch(() => null) : null;
        const wire = wireTableNames(session.launch, romName, rom);
        if (wire) {
          const playDevice = session.attestation ? playDeviceFor(session.attestation.vr) : null;
          Object.assign(params, {
            table: wire.table,
            rom,
            slug: wire.slug,
            vps_game: session.identity?.vpsGame?.id ?? null,
            ...(playDevice ? { play_device: playDevice } : {}),
          });
        }
      }
      let answer: AttemptStartAnswer;
      try {
        answer = await arcaid().attemptStart(token, params);
      } catch (err) {
        log(`witness: start attempts${params.table ? ` for ${params.table}` : ''} failed: ${errText(err)}`);
        throw err;
      }
      const text = attemptStartText(answer);
      status.sendingTo = answer.sendingTo;
      status.attemptStart = { at: iso(clock.now()), status: answer.status ?? 'unknown', text };
      clearArcaidError();
      log(`witness: start attempts${params.table ? ` for ${params.table}` : ''}: ${answer.status ?? '?'} (${text})`);
      await refreshAttemptTables();
      emitStatus();
      return { ...status };
    },

    async pressAttempts(gameId, action) {
      const { token, deviceId } = store.get();
      if (!token) throw new ArcaidError('auth', 'not paired');
      const name = lastTile?.tables.find((t) => t.gameId === gameId)?.table ?? gameId;
      let press: { ok: boolean; text: string };
      try {
        if (action === 'start') {
          const answer = await arcaid().attemptStart(token, { device: deviceId, game: gameId });
          status.sendingTo = answer.sendingTo;
          press = { ok: answer.status === 'started', text: attemptStartText(answer) };
        } else {
          const answer = await arcaid().attemptPractice(token, action, { device: deviceId, game: gameId });
          press = practicePressText(action, answer);
          if (action === 'pause' && answer.status === 'paused') practiceLeftByGame.set(gameId, answer.practiceLeft);
          if (action === 'resume' && answer.status === 'resumed') practiceLeftByGame.delete(gameId);
        }
      } catch (err) {
        log(`witness: ${action} attempts on ${name} failed: ${errText(err)}`);
        throw err;
      }
      attemptPresses.set(gameId, { at: iso(clock.now()), action, ...press });
      clearArcaidError();
      log(`witness: ${action} attempts on ${name}: ${press.ok ? 'done' : 'not done'} (${press.text})`);
      if (lastTile) applyTile(lastTile);
      await refreshAttemptTables();
      emitStatus();
      return { ...status };
    },

    sendLogsToSupport,

    liveGame() {
      return liveGame;
    },

    // A16.2: asked by the match controller when this player's last ball of a game is reported.
    highScoreQualifies(score) {
      const live = activeSession()?.live;
      if (!live || !live.accepted) return false;
      const check = live.detector.highScoreCheck(score);
      if (!check) {
        log(`witness: ${live.tableId}: no high-score list to compare ${score} with (no map for the ROM, or none in it)`);
        return false;
      }
      log(
        `witness: ${live.tableId}: score ${score} ${check.qualifies ? 'makes' : 'does not make'} the machine's high-score list (${check.listed ? 'already on it' : `lowest entry ${check.lowest ?? '?'}`})`,
      );
      return check.qualifies;
    },

    // A17 step 3: the session map itself: a process is dropped from it at the top of `onExit`.
    holdsVpx: (pid) => sessions.has(pid),
    watching: () => status.running && looked,

    // A17 step 3: the same check, with "no list to compare with" kept apart from "does not qualify".
    highScoreKnown(score) {
      const live = activeSession()?.live;
      if (!live || !live.accepted) return null;
      return live.detector.highScoreCheck(score)?.qualifies ?? null;
    },

    // B26.4: asked by the match host at host / join and on every status update.
    midnightSetting() {
      const live = activeSession()?.live;
      return live && live.accepted ? live.detector.midnightSetting : null;
    },

    // A6 (2026-10-31): the match host's fresh rig decision at host / join. Read-only: the attestation keeps its own samples.
    async sampleVr(): Promise<VrObservation | null> {
      const session = activeSession();
      if (!session) return null;
      return vrProbe.sample(session.launch.pid).catch(() => null);
    },

    status() {
      status.paired = store.get().token !== null;
      status.queued = queue.size();
      return { ...status };
    },

    on(event, listener) {
      return emitter.on(event, listener as (payload: EventPayloads[typeof event]) => void);
    },
  };
}
