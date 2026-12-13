/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §3.4, §5.5; WORK A19.5): a ghost's sound. The state stream
 * carries no sound, so while a game is recorded the panel page (`panel-page.ts`) also records the table's sound and,
 * when the player turned it on, their voice; and while a recorded turn is replayed on a challenger's PC the page
 * plays both in step with the picture. This file is what the page, the main process (`rtc-host.ts`) and the ghost
 * host (`main/ghost-host.ts`) share: the numbers, the shapes of what crosses between them, and the arithmetic.
 *
 * **One file per turn and track** (`table-01.webm`, `voice-01.webm`, …; `ghost/package.ts`). A `MediaRecorder` WebM
 * has no duration and no cues, so a place deep inside a whole-game file cannot be found reliably; a replay starts
 * each turn's sound at the turn's start and may skip turns. So the recorders are stopped and started again at every
 * turn boundary, and every file is played from its start.
 *
 * **Sizes.** Opus in WebM: the table at 96 kbit/s (stereo, music), the voice at 32 kbit/s (mono, speech): 0.72 MB
 * and 0.24 MB a minute, under 1 MB a minute together (the stream itself is 2 to 8 MB a minute).
 *
 * **The sync arithmetic** (`ghostFilePos`). At the position P of a turn's clock (milliseconds since the replay
 * started the turn: `GhostReplayHost.begin()`'s `startMs`, `positionMs()`):
 *   - the replay has just sent the frame that was recorded P ms after the turn's KEYFRAME, and the Castcade VPX
 *     build shows a frame its watch delay after it arrives, so the picture on screen is the recorded moment
 *     `P − watchDelayMs`;
 *   - a sound file's recorder started `offsetMs` after the KEYFRAME on the recording PC's wall clock (the manifest;
 *     negative: before it), and what it took in at any instant had left the table `lagMs` earlier (the tap, the
 *     ring, the recorder), so the file's time f holds the recorded moment `offsetMs + f − lagMs`;
 *   - the two are the same moment at **f = P − watchDelayMs − offsetMs + lagMs**.
 * At a turn's start f is usually a little under zero: the page waits `−f` and plays the file from its start. A file
 * that should already be running (a turn that follows on from the one before starts with P at the gap between the
 * two) is started inside itself. From then on the page looks every `syncMs` and, where the file has drifted from
 * the turn's clock, plays it a little faster or slower until it is back (`ghostSyncStep`); the first look also takes
 * out what the element needed to start. The page's output delay (20 to 40 ms) and the delay between VPX drawing a
 * frame and the eye seeing it are taken to cancel. `lagMs` is an estimate: it is set by ear on the rig (A19.5's gate).
 *
 * The functions the page runs are embedded into it by their own source (`panel-page.ts` `HELPERS`): they stay
 * self-contained (no imports, no module constants). No Electron here.
 */
import { FORK_WATCH_DELAY_MS } from '../launch/vpx-launch.js';

/** The numbers of a ghost's sound; the page gets them as `GHOST`. */
export const GHOST_SOUND = {
  /** What the recorders write, asked of `MediaRecorder.isTypeSupported` at page load. */
  mime: 'audio/webm;codecs=opus',
  /** The table: stereo, music. */
  tableBps: 96_000,
  /** The voice: mono, speech. */
  voiceBps: 32_000,
  /** A recorder hands over what it has this often (`MediaRecorder.start(timeslice)`): a crash loses a second, memory stays flat. */
  sliceMs: 1_000,
  /** How far behind the newest frame the Castcade VPX build shows a watched table (`launch/vpx-launch.ts`). */
  watchDelayMs: FORK_WATCH_DELAY_MS,
  /**
   * How long the table's sound takes from VPX to the recorder: the helper's tap in 10 ms frames, the page's ring
   * (it starts with 40 ms held and aims at 60, `TABLE_RING`), the recorder. An estimate, not measured.
   */
  tableLagMs: 60,
  /** The same for the microphone (Chromium's capture with its echo and noise processing). An estimate. */
  voiceLagMs: 30,
  /** At a turn's start: a file that should be further in than this is started there; under it, it starts at 0 and is caught up. */
  seekOverMs: 250,
  /** The page compares each playing file with the turn's clock this often. */
  syncMs: 250,
  /** A file this close to the turn's clock is left alone. */
  syncDeadMs: 30,
  /** How much faster or slower a file that is off plays until it is back: 5 %, which is 12.5 ms a look. */
  syncRate: 0.05,
  /** A file further off than this is put in place at once (the page stood still, or the file was late to start). */
  syncSeekMs: 750,
  /** The fade at a turn's end and at Skip: no click. */
  fadeMs: 60,
} as const;

/** How long the main process waits for the page's word that a take's recorders run. */
export const GHOST_START_WAIT_MS = 5_000;

export type GhostSoundKind = 'table' | 'voice';

/** main → page (`PANEL_CHANNELS.ghostRec`): start a take (the one that runs ends in the same step), or stop. */
export type GhostRecOrder = { op: 'start'; take: number; voice: boolean } | { op: 'stop' };

/**
 * page → main: a take's recorders run. `table`, `voice`: the wall clock (Unix ms) at which that track's recorder was
 * started; null: that track is not recorded. `error`: why a track that was wanted is not, for the log.
 */
export interface GhostTakeStarted {
  take: number;
  table: number | null;
  voice: number | null;
  error: string | null;
}

/** What the page's recorders hand over, in order: a piece of a take's file, then that file's end. */
export type GhostRecordEvent = { type: 'data'; take: number; kind: GhostSoundKind; bytes: Uint8Array } | { type: 'end'; take: number; kind: GhostSoundKind; error: string | null };

/** One recorded turn's file of a track, as the page plays it. */
export interface GhostPlayTrack {
  /** The whole file (Opus in WebM). */
  bytes: Uint8Array;
  /** The manifest's: the recorder's start minus the turn's KEYFRAME on the wall clock. */
  offsetMs: number;
}

/**
 * main → page (`PANEL_CHANNELS.ghostPlay`): play a recorded turn's sound. The turn's clock stood at `positionMs` when
 * this PC's wall clock said `at`; the page works out where it stands when the order reaches it.
 */
export interface GhostPlayOrder {
  /** The ghost's own count of turns, from 0 (for the log). */
  turn: number;
  at: number;
  positionMs: number;
  table: GhostPlayTrack | null;
  voice: GhostPlayTrack | null;
}

/** A ghost's sound as the ghost host drives it: the panel page behind `RtcHost`; a fake in tests. */
export interface GhostSoundPort {
  /** Whether this PC's page can record Opus in WebM; null: no page has said yet. */
  canRecord(): boolean | null;
  /**
   * Start take `take` (a turn's own files); the take that runs ends in the same step, so no sound falls between
   * two turns. Never rejects: a track that could not be started is null, with the reason.
   */
  recordStart(o: { take: number; voice: boolean }): Promise<GhostTakeStarted>;
  /** End the take that runs; its last pieces and its `end` follow through `onRecord`. */
  recordStop(): void;
  onRecord(cb: (e: GhostRecordEvent) => void): () => void;
  play(o: GhostPlayOrder): void;
  /** Fade out and stop what plays. */
  stopPlay(): void;
}

/**
 * A track's `offsetMs` for the manifest: the wall clock at which its recorder started, minus the wall clock of the
 * turn's KEYFRAME (`firstChunkWallMs + startUs / 1000`). Negative: the sound began first.
 */
export function ghostOffsetMs(recorderStartWallMs: number, firstChunkWallMs: number, startUs: number): number {
  return Math.round(recorderStartWallMs - (firstChunkWallMs + startUs / 1000));
}

// ------------------------------------------------------------------------------ the page's arithmetic --
// Embedded into the page by their source: self-contained.

/** Where in a turn's sound file the page should be at the turn clock's position `turnPosMs` (the file header's f); under 0: the file has not begun. */
export function ghostFilePos(turnPosMs: number, offsetMs: number, lagMs: number, watchDelayMs: number): number {
  return turnPosMs - watchDelayMs - offsetMs + lagMs;
}

/**
 * How a file is started, from where it should be now: wait and play from its start, play from its start at once
 * (a little late: the sync step catches up), or start inside it.
 */
export function ghostStartPlan(filePosMs: number, seekOverMs: number): { waitMs: number; seekMs: number } {
  if (!(filePosMs > 0)) return { waitMs: filePosMs < 0 ? Math.round(-filePosMs) : 0, seekMs: 0 };
  return { waitMs: 0, seekMs: filePosMs > seekOverMs ? Math.round(filePosMs) : 0 };
}

/**
 * One look at a playing file. `errMs`: where it should be minus where it is (above 0: it is behind). `rate`: the
 * speed to play at until the next look; `seek`: it is too far off for that and is put in place.
 */
export function ghostSyncStep(errMs: number, c: { syncDeadMs: number; syncRate: number; syncSeekMs: number }): { rate: number; seek: boolean } {
  if (!(Math.abs(errMs) > c.syncDeadMs)) return { rate: 1, seek: false };
  if (Math.abs(errMs) > c.syncSeekMs) return { rate: 1, seek: true };
  return { rate: errMs > 0 ? 1 + c.syncRate : 1 - c.syncRate, seek: false };
}

// -------------------------------------------------------------------------------- what the page says --
// The page is ours, but its words are data: each is checked for shape before anything acts on it.

const isTake = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 100_000;
const isKind = (v: unknown): v is GhostSoundKind => v === 'table' || v === 'voice';
const wallOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const words = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v.slice(0, 300) : null);

export function ghostStartedFrom(m: unknown): GhostTakeStarted | null {
  if (typeof m !== 'object' || m === null) return null;
  const o = m as Record<string, unknown>;
  return isTake(o.take) ? { take: o.take, table: wallOrNull(o.table), voice: wallOrNull(o.voice), error: words(o.error) } : null;
}

export function ghostRecordEventFrom(type: 'data' | 'end', m: unknown): GhostRecordEvent | null {
  if (typeof m !== 'object' || m === null) return null;
  const o = m as Record<string, unknown>;
  if (!isTake(o.take) || !isKind(o.kind)) return null;
  if (type === 'end') return { type, take: o.take, kind: o.kind, error: words(o.error) };
  return o.bytes instanceof Uint8Array && o.bytes.byteLength > 0 ? { type, take: o.take, kind: o.kind, bytes: o.bytes } : null;
}
