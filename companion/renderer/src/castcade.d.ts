/**
 * Shape of the preload's contextBridge (`companion/src/preload/index.cts`). Hand-mirrored from
 * `companion/src/main/ipc-types.ts` and `companion/src/witness/types.ts` because the renderer is a
 * separate tsconfig; keep the three in step.
 */

type CaptureOutcome = 'ingested' | 'duplicate' | 'queued' | 'rejected' | 'skipped';

interface LastCapture {
  table: string;
  rom: string | null;
  players: number;
  score: number | null;
  launchedAt: string;
  exitedAt: string;
  outcome: CaptureOutcome;
  detail?: string;
  identity?: TableIdentity | null;
  attestation?: Attestation | null;
  mode?: 'live' | 'basic';
  attempt?: { n: number; of: number; remaining: number } | null;
}

interface AttemptStatus {
  key: string;
  state: 'counted' | 'over_limit' | 'unlimited' | 'no_match' | 'queued' | 'rejected';
  n: number | null;
  of: number | null;
  remaining: number | null;
  late: boolean;
  game: string | null;
  text: string;
  /** B21: the start used no attempt because Start attempts was not pressed for this table. */
  needsStart: boolean;
  /** B31: a practice game (attempts paused on ArcAid): no attempt used; `of` 0 = unlimited, `remaining` then null. */
  practice?: { n: number; of: number; remaining: number | null } | null;
}

/** B37: what may be pressed on one table (ArcAid's tile `open<N>Can`). */
type AttemptAction = 'start' | 'pause' | 'resume';

/** B37: one open limited-attempts table, its state and its presses (witness/types.ts `AttemptTableStatus`). */
interface AttemptTableStatus {
  gameId: string;
  board: string | null;
  table: string | null;
  closes: number | null;
  state: 'not_started' | 'counting' | 'practice' | 'unknown';
  left: number | null;
  of: number | null;
  practiceLeft: number | null;
  text: string;
  actions: AttemptAction[];
  press: { at: string; action: AttemptAction; ok: boolean; text: string } | null;
}

interface PhysicsSetValues {
  gravity: number | null;
  contactFriction: number | null;
  elasticity: number | null;
  elasticityFalloff: number | null;
  scatterAngle: number | null;
  contactScatterAngle: number | null;
  minSlope: number | null;
  maxSlope: number | null;
}

interface NudgeSettings {
  strength: number | null;
  sensitivity: number | null;
  legacy: boolean | null;
  legacyStrength: number | null;
  analogGainX: number | null;
  analogGainY: number | null;
  filter: boolean | null;
  accelEnabled: boolean | null;
  accelGainX: number | null;
  accelGainY: number | null;
  accelMaxX: number | null;
  accelMaxY: number | null;
  accelVelocityInput: boolean | null;
  tiltSensitivity: number | null;
  tiltSensitivityEffective: number;
}

interface IniAttestation {
  mainIni: string | null;
  tableIni: string | null;
  physicsSet: number | null;
  physicsSetName: string | null;
  physicsSetValues: PhysicsSetValues | null;
  physicsFlippersOverridden: boolean | null;
  flipperSetValues: Record<string, number> | null;
  stockPhysics: boolean | null;
  tableDifficulty: number | null;
  difficultyOverride: number | null;
  effectiveDifficulty: number | null;
  slope: { min: number; max: number; effective: number | null } | null;
  nudge: NudgeSettings;
  tableOptions: Record<string, number>;
  tableOverrides: Record<string, string>;
  playerOverrides: string[];
  notes: string[];
}

interface AdjustmentReading {
  group: string;
  label: string;
  value: number | null;
  shown: number | null;
  text: string | null;
  factory: number | null;
  isFactory: boolean | null;
}

interface AdjustmentsReport {
  rom: string;
  total: number;
  checked: AdjustmentReading[];
  nonFactory: string[];
  unjudged: number;
}

interface PeVersion {
  fileVersion: string | null;
  fileVersionText: string | null;
  productVersionText: string | null;
  description: string | null;
}

interface KnownBuild {
  id: string;
  label: string;
  kind: 'official';
}

type BuildFamily = 'official' | 'panasony' | 'nightly' | 'unknown';

interface BinaryAttestation {
  path: string;
  size: number;
  sha256: string;
  version: PeVersion | null;
  known: KnownBuild | null;
  family: BuildFamily;
}

interface BuildAttestation {
  vpx: BinaryAttestation | null;
  vpinmame: BinaryAttestation | null;
  notes: string[];
}

interface EngineSample {
  t: number;
  reason: string | null;
  difficulty: number | null;
  slopeMin: number | null;
  slopeMax: number | null;
  physicsSet: number | null;
  gravity: number | null;
  friction: number | null;
  elasticity: number | null;
  elasticityFalloff: number | null;
  scatter: number | null;
  nudgeTime: number | null;
  nudge: { xmax: number | null; ymax: number | null; xgain: number | null; ygain: number | null; deadZone: number | null; tilt: number | null } | null;
}

interface Attestation {
  measuredAt: string;
  ini: IniAttestation | null;
  build: BuildAttestation | null;
  vr: {
    inVr: boolean;
    /** B22 (mirrors witness/vr-detect.ts VrRuntime); absent in samples from before it. */
    runtime?: 'steamvr' | 'virtual-desktop' | 'oculus' | 'openxr-other' | null;
    runtimeLoaded: boolean;
    compositorRunning: boolean;
    vrCapableBuild: boolean;
    activeOpenXrRuntime?: string | null;
    sampledAt: string;
  } | null;
  adjustments: AdjustmentsReport | null;
  vpmCheat: boolean | null;
  iniChanged: boolean;
  notes: string[];
  engine: {
    atStart: EngineSample | null;
    changes: EngineSample[];
  } | null;
  /** B7.3 (mirrors witness/nudge.ts NudgeEvidence). */
  tilt: {
    state: 'measured' | 'off' | 'unsupported' | 'no_pad' | 'failed';
    why: string | null;
    play: number;
    seen: number;
    holds: { ball: number | null; at: number; seconds: number; mean: number; up: number }[];
    idle: number;
    nudges: number;
    hardest: number;
    flag: string | null;
  } | null;
}

type MatchConfidence = 'exact' | 'likely' | 'ambiguous' | 'none';

interface VpxTableInfo {
  tableName: string | null;
  authorName: string | null;
  tableVersion: string | null;
  releaseDate: string | null;
  saveDate: string | null;
  saveRev: number | null;
  manufacturer: string | null;
  year: number | null;
  raw: Record<string, string>;
}

interface VpxTablePhysics {
  gravity: number | null;
  friction: number | null;
  elasticity: number | null;
  elasticityFalloff: number | null;
  playfieldScatter: number | null;
  defaultScatter: number | null;
  nudgeTime: number | null;
  slopeMin: number | null;
  slopeMax: number | null;
  difficulty: number | null;
  overridePhysicsSet: number | null;
  overridePhysicsFlippers: boolean | null;
}

interface TableIdentity {
  filePath: string | null;
  vpsGame: { id: string; name: string; manufacturer: string | null; year: number | null } | null;
  gameConfidence: MatchConfidence;
  gameSource: 'rom' | 'tableinfo' | 'filename' | 'none';
  vpsTable: { id: string; label: string } | null;
  tableConfidence: MatchConfidence;
  confirmed: boolean;
  tableChoices: Array<{ id: string; label: string; game?: { id: string; name: string; manufacturer: string | null; year: number | null } }>;
  sha256: string | null;
  fingerprint: string | null;
  saveRev: number | null;
  tableInfo: VpxTableInfo | null;
  physics: VpxTablePhysics | null;
  notes: string[];
}

interface WitnessStatus {
  paired: boolean;
  running: boolean;
  vpxExe: string | null;
  nvramDir: string | null;
  mapsVersion: string | null;
  currentTable: string | null;
  currentIdentity: TableIdentity | null;
  currentAttestation: Attestation | null;
  vpsVersion: string | null;
  /** B24: which VPS index is loaded (the daily refresh or the installer's), its size, and when it was built / checked. */
  vpsIndex: {
    source: 'bundled' | 'refreshed' | 'none';
    version: string | null;
    games: number;
    tables: number;
    builtAt: string | null;
    checkedAt: string | null;
  } | null;
  lastCapture: LastCapture | null;
  queued: number;
  lastHeartbeatAt: string | null;
  lastCheckinAt: string | null;
  sendingTo: string | null;
  lastError: string | null;
  note?: string | null;
  captureMode: 'live' | 'basic' | null;
  attempt: AttemptStatus | null;
  /** B21: the last Start attempts press and ArcAid's answer, as one line. */
  attemptStart: { at: string; status: string; text: string } | null;
  /** B37: the open limited-attempts tables; null = ArcAid cannot name them one by one (B21's one button stays). */
  attemptTables?: AttemptTableStatus[] | null;
  /** C11: the open table is in basic mode and the import would patch it (Patch now). */
  patchNow?: { table: string; vpxPath: string } | null;
  /** C11: why the last closed table's score was read only at close; `vpxPath` set when Patch now fixes it. */
  lastClose?: { table: string; at: string; rung: string; kind: string; text: string; vpxPath: string | null } | null;
  /** A6.3: VPX will not reach the headset (AskToTurnOn = 1 with OpenComposite): what to set and where; null otherwise. */
  vrSetupWarning?: string | null;
}

interface TablesPatchNowResult {
  ok: boolean;
  text: string;
}

/** E8.3: what Send logs to Arcaid support came to (mirrors `witness/types.ts`). */
interface SendLogsResult {
  ok: boolean;
  text: string;
}

interface RedactedSettings {
  arcaidBaseUrl: string;
  deviceId: string;
  deviceLabel: string;
  mapsDir: string;
  nvramDir: string | null;
  dataDir: string;
  vpsDir: string;
  tablesDir: string | null;
  hasToken: boolean;
  vpxExe?: string | null;
}

interface SettingsPatch {
  arcaidBaseUrl?: string;
  nvramDir?: string | null;
  tablesDir?: string | null;
  deviceLabel?: string;
}

type TablesPlanAction = 'patch' | 'repatch' | 'already' | 'skip' | 'foreign' | 'unsupported' | 'unreadable';

interface TablesPlanItem {
  vpxPath: string;
  tableId: string;
  action: TablesPlanAction;
  cls: string | null;
  rom: string | null;
  reason: string;
}

interface TablesPlan {
  dir: string;
  items: TablesPlanItem[];
  counts: Record<TablesPlanAction, number>;
}

interface TablesApplyResult {
  dir: string;
  patched: string[];
  failed: { tableId: string; error: string }[];
  already: number;
  skipped: number;
  /** B12.1: of those, tables whose Castcade patch was removed (their machine's live score can't be read). */
  unpatched: number;
  libInstalled: 'installed' | 'updated' | 'unchanged';
  scriptsDir: string;
}

interface TablesProgress {
  done: number;
  total: number;
  tableId: string;
}

interface TablesRemoveResult {
  dir: string;
  removed: string[];
  keptForeign: string[];
}

interface TablesDefaults {
  tablesDir: string | null;
  scriptsDir: string | null;
  vpxExe: string | null;
  hookVersion: string;
}

interface AppVersions {
  app: string;
  protocol: number;
  electron: string;
  chrome: string;
  node: string;
  packaged: boolean;
}

interface LoginItemState {
  supported: boolean;
  openAtLogin: boolean;
}

/** E9 (mirrors main/updater.ts UpdateStatus): a downloaded update and why Restart and update waits. */
interface UpdateStatus {
  ready: string | null;
  waiting: string | null;
  installing: boolean;
  /** The last try at installing `ready`: its installer could not be started, or it did not finish. */
  lastAttempt: 'not_started' | 'not_finished' | null;
}

/** D1.2 / D1.3 (mirrors media/stream-engine.ts EngineStatus). */
interface StreamStatus {
  state: 'idle' | 'waiting' | 'capturing' | 'slate';
  live: boolean;
  recording: boolean;
  wantsLive: boolean;
  wantsRecording: boolean;
  session: string | null;
  segment: string | null;
  table: string | null;
  picture: { width: number; height: number } | null;
  health: { frames: number; fps: number; speed: number } | null;
  restarts: number;
  /** VPX is not the foreground window, so the picture is covered (D1.9). */
  covered: boolean;
  lastError: string | null;
  since: string | null;
}

/** Mirrors media/stream-settings.ts StreamSettings + main/stream-host.ts StreamSettingsView. */
interface StreamSettings {
  preset: string;
  orientation: 'portrait' | 'landscape';
  shiftPercent: number;
  rotate: 0 | 90 | 180 | 270;
  service: 'twitch' | 'youtube' | 'custom';
  customIngest: string | null;
  recordingsDir: string | null;
  keepSessions: number;
  maxRecordings: number | null;
  gameVolume: number;
  audioLateMs: number;
  overlay: boolean;
}
interface StreamSettingsView extends StreamSettings {
  hasKey: boolean;
  defaultRecordingsDir: string;
}

/** D1.5 (mirrors main/stream-host.ts PreviewStatus). */
interface PreviewStatus {
  previewing: boolean;
  picture: { width: number; height: number } | null;
  warning: string | null;
  error: string | null;
}

/** A6 (mirrors media/match-media-types.ts PanelState, MediaStatus, VrOverlayStatus). */
interface PanelState {
  playerUp: string | null;
  myTurn: boolean;
  ball: number | null;
  ballsPerGame: number;
  players: Array<{ id: string; name: string; score: number | null; ballsDone: number; isUp: boolean; flags: Array<'table_mismatch' | 'build_mismatch' | 'disconnected' | 'loading' | 'midnight'> }>;
  phase: 'idle' | 'playing' | 'paused' | 'over';
  /** B26: `flags` `midnight`: Midnight Madness ran on one of that player's balls of the game. */
  result: Array<{ id: string; name: string; score: number; place: number; flags?: Array<'midnight'> }> | null;
  /** A10: the game of the series, the series standings after the last result, and whether the series is over. */
  game?: number;
  series?: Array<{ id: string; name: string; wins: number; games: number; total: number; place: number }> | null;
  seriesOver?: boolean;
  /** A11: whole seconds until the match starts from the host's table, or null. */
  countdown?: number | null;
  message: string | null;
  mic: 'open' | 'muted' | 'unavailable';
  /** A17 step 4: who a pause for a dropped link waits for (absent for any other pause). */
  pausedFor?: string | null;
}
interface MediaStatus {
  attached: boolean;
  sending: boolean;
  peers: Record<string, { ice: string; receivingVideo: boolean; receivingAudio: boolean; signaling?: string; reopens?: number; receivingTable?: boolean }>;
  mic: 'open' | 'muted' | 'unavailable';
  captureSource: string | null;
  /** D7.4: the size of the region sent while the capture is live. */
  captureCrop?: { width: number; height: number } | null;
  /** D2.6: the desktop panel window, when there is one. */
  panelWindow?: { visible: boolean; side: 'right' | 'left' | 'below' | 'edge' } | null;
  /** D7.4.3: what this rig tells the others its picture is, while the capture is live. */
  captureStereo?: 'mono' | 'sbs' | null;
  /** D7.4.10: the preview window covers its display or hangs off it, while the capture is live. */
  captureWarning?: string | null;
  /** D2.8: table sound: the helper, why not, and whether this rig's VPX is muted / being sent now. */
  tableAudio?: { helper: 'ready' | 'unavailable'; reason: string | null; muted: boolean; tapping: boolean };
  /** D10.3: the native spectator video (castcade-video.exe) while this match runs it (media/match-media-types.ts NativeVideoStatus). */
  nativeVideo?: NativeVideoStatus;
  lastError: string | null;
}
interface NativeVideoStats {
  fps: number;
  kbps: number;
  width: number;
  height: number;
  rttMs?: number | null;
  lossPct?: number | null;
  bweKbps?: number | null;
  qualityLimitation?: string | null;
  /** D10.5 (send): the rung applied and the controller's state (`auto`, `probe`, `pin`, `trouble:<kinds>`). */
  rung?: number | null;
  ctrl?: string | null;
}
/** D10.5: one rung of the ladder for this rig's source. */
interface NativeVideoRung {
  rung: number;
  width: number;
  height: number;
  fps: number;
  kbps: number;
}
interface NativeVideoStatus {
  helper: 'ready' | 'starting' | 'stopped' | 'unavailable';
  reason: string | null;
  encoder: string | null;
  decoder: string | null;
  sending: boolean;
  source: { kind: 'ring' | 'bench' | 'wgc' | 'none'; width: number; height: number; fps: number; state: 'ok' | 'missing' | 'dead' | null; fpsIn: number | null; window?: string | null };
  sink: 'ring' | 'window' | 'none';
  /** D10.5: the ladder for this rig's source, the ceiling told to the helper (kbps) and the pin (null = auto). */
  ladder: NativeVideoRung[];
  maxKbps: number;
  pin: number | null;
  /** D10.3.6: the Electron video serves the rest of this match (a peer failed with the restarts exhausted, or the helper is unavailable). */
  fallback: boolean;
  /** D10.3.8: in theater on the layer's ring, where the picture comes from: the native frames, or the Electron frames after 5 s without any. Null otherwise. */
  theaterPath?: 'ring' | 'pipe' | null;
  peers: Record<string, { ice: string; pair: string | null; send: NativeVideoStats | null; recv: NativeVideoStats | null; rung: (NativeVideoRung & { reason: string }) | null; failed: boolean }>;
}
interface VrOverlayStatus {
  state: 'stopped' | 'starting' | 'showing' | 'hidden' | 'unavailable';
  reason: string | null;
  /** D7.3.3: the OpenXR layer only; the VPX running started before the layer was registered (restart VPX). */
  vpxBeforeLayer?: true;
}

/** D7.6.3 (mirrors media/frame-clip.ts SaveFramesResult): the folder written (null: nothing), frames per side, why a side is empty. */
interface SaveFramesResult {
  dir: string | null;
  sender: number;
  receiver: number;
  notes: string[];
  line: string;
}

/** D7.6 (mirrors media/frame-clip.ts ClipSummary): one saved clip under <logs>/frames. */
interface ClipSummary {
  name: string;
  dir: string;
  sender: { count: number; fps: number | null; eye: { width: number; height: number } | null } | null;
  receiver: { count: number; fps: number | null; size: { width: number; height: number } | null; stereo: 'mono' | 'sbs' | null } | null;
}

/** D7.6 (mirrors media/bench.ts BenchStatus): the VR test bench while it runs. */
interface BenchStatus {
  state: 'starting' | 'running';
  source: 'clip' | 'live';
  path: 'direct' | 'loop';
  clip: string | null;
  headset: boolean;
  view: 'theater' | 'direct';
  readout: string;
  hint: string;
}

/** A6 (mirrors main/match-setup.ts MatchSettings). */
interface MatchSettings {
  port: number;
  ballsPerGame: 3 | 5;
  displayName: string | null;
  cueVolume: number;
  /** D7.4: the headset on this player's own ball. */
  theaterDuringMyTurn: 'hidden' | 'panel';
  /** D7.4: the headset while another player is up. */
  spectate: 'theater' | 'panel';
  /** D7.4.3: what this rig's VR preview sends: `auto` (VPX's setting), one eye, both eyes. */
  previewStereo: 'auto' | 'mono' | 'sbs';
  /** D2.8: table sound: mute mine while others play, send mine, hear the other table. */
  tableMuteMine: boolean;
  tableSendMine: boolean;
  tableHearOthers: boolean;
  /** D7.4.9: the theater window's size against life size (0.25–4). */
  theaterScale: number;
  /** D7.5: a VR sender's picture: the OpenXR layer's copy of the eye views (the default since D8.1), or the screen capture of the preview window. */
  cameraSource: 'screen' | 'layer';
  /** D8.1 (ADR 0009): what the layer camera sends: one eye as a flat picture (the default), or both side by side (the 0.2.35 stereo window). */
  cameraEyes: 'one' | 'both';
  /** D8.1: the settings' version (migrations at load; main owns it). */
  settingsVersion: number;
  /** D7.5.9: what the layer camera sends per eye: the whole render (the picture fills the headset), or the 1:2 centre crop of 0.2.34. */
  cameraView: 'whole' | 'window';
  /** D7.5.10: the stereo window's depth in metres (0.3–100), null = infinity (as rendered). */
  windowDepthM: number | null;
  /** D7.5.10: a vertical offset per eye in degrees (±10), left then right. */
  eyeOffsetDeg: [number, number];
  /** D7.5.11: the window's soft edge, 0–0.25 of one eye's half width. */
  softEdge: number;
  /** A12 (2026-11-05): the host's table before the match: free play until the lobby is complete, or locked until then. */
  preMatchPlay: 'free' | 'locked';
  /** A14.7 (2026-11-15): Host also starts the picked table; off: the table waits for Start the table. */
  startTableOnHost: boolean;
  /** D2.10: the other players' voices, 0–300 % (over 100 is a boost). */
  voiceVolume: number;
  /** D2.10: the up player's table sound as this rig plays it, 0–100 %. */
  othersTableVolume: number;
  /** D2.10: this rig's own VPX volume while this player is up, 10–100 % (100 = untouched). */
  myTableWhileUp: number;
  /** D8.10: the in-game menu's keys (Electron accelerators): open / next line, and choose (null: none). */
  menuKey: string;
  menuChooseKey: string | null;
  /** D8.12: the corner scoreboard in the headset (scores, ball, game, session tally), and its corner. */
  scoreboard: boolean;
  scoreboardCorner: 'top-right' | 'top-left';
  /** D8.12: the scoreboard quad's centre ([right, up, ahead], metres from the head) and width; null: the layer's own. No UI. */
  scoreboardPlace: { offset: [number, number, number]; widthM: number } | null;
  /** D8.12.3: the scoreboard fixed in the room (the default; placed again from the in-game menu) or in the corner of the view, moving with the head. */
  scoreboardAnchor: 'room' | 'head';
  /** I11.4.2: the player up on this PC's own table in 3D while this player waits: whenever both PCs can, or never. */
  watch3d: 'auto' | 'off';
  /** A17 step 7: this person's choice for the next start in a lobby. */
  stance: 'play' | 'watch';
  /** A17 step 3: when the lobby's table changes, Castcade closes the table open here and opens the new one; off: the tab offers Open it. */
  changeTablesForMe: boolean;
  /** D8.10.3: the headset controllers point at the match panel and the trigger clicks (OpenXR layer 0.9.0); off: the menu keys only. */
  vrPointer: boolean;
}

/** I11.4.2 (mirrors main/stream3d-host.ts Stream3dView): the state stream of a match on this PC. */
interface Stream3dView {
  setting: 'auto' | 'off';
  /** This PC's VPX on the control connection: none, connected but not through its hello, another version, ready. */
  fork: 'none' | 'connecting' | 'version' | 'ready';
  build: string | null;
  /** The player shown in 3D now, or null. */
  watching: string | null;
  /** One line per other player: what this PC shows of them while they are up, and why when it is the 2D video. */
  players: Array<{ id: string; name: string; mode: '3d' | '2d'; line: string }>;
}

/** A17 step 7 (mirrors match/controller.ts LobbyStatus, with the two keys main/match-host.ts adds for the lobby's PC). */
interface LobbyView {
  stance: 'play' | 'watch';
  starter: string | null;
  members: Array<{
    id: string;
    name: string;
    rig: 'pc' | 'vr_headset' | 'real_cabinet';
    stance: 'play' | 'watch';
    opener: boolean;
    me: boolean;
    starter: boolean;
    inMatch: boolean;
    flags: Array<'away' | 'loading' | 'no_table' | 'other_table' | 'own_game' | 'close_table' | 'asked' | 'changing'>;
    /** Since when this PC has known the member to be away (ms, this PC's clock); null: here. */
    awaySince: number | null;
  }>;
  match: { id: string; game: number; state: 'game' | 'between'; players: string[] } | null;
  /** A17 step 10: the lobby's table, who picked it, why it cannot be changed now (null: it can), whether a change ends the open match, and whether PCs are on their way to it. */
  table: { name: string | null; pickedBy: string | null; pickedByName: string | null; off: string | null; endsMatch: boolean; changing: boolean };
  /** A17.17: the order of play of the next start, why it cannot be changed now (null: it can), whether the lobby's PC keeps one, and whether somebody set it (controller.ts `LobbyStatus.order`). */
  order: { players: Array<{ id: string; name: string; me: boolean }>; off: string | null; kept: boolean; fixed: boolean };
  start: { by: string; players: string[]; newMatch: boolean; waitsFor: 'result' | 'tables' | 'other_tables' | 'own_games' | '3d' | null; waitsOn: string[]; seconds: number | null; line: string } | null;
  startButton: { label: 'Start match' | 'Next game'; line: string; off: string | null };
  /** The Arcaid-look pass: the panel's line as the Match tab says it (without the in-game menu's way to its Start); null: none (controller.ts `LobbyStatus.tabLine`). */
  tabLine: string | null;
  newMatch: { line: string; warnings: string[] } | null;
  /** What a press about the match is made against: the open match, its game, and whether it is being played ('' : no match). */
  gameKey: string;
  startWithout: string | null;
  end: 'match' | 'everyone' | null;
  giveUp: boolean;
  hostAway: { since: number; until: number | null } | null;
  over: boolean;
  /** The final review (finding 7): the match that ended last, until the next one begins (controller.ts `LobbyStatus.lastMatch`). */
  lastMatch: { games: number; abandoned: number | null; standing: Array<{ id: string; name: string; wins: number; total: number }> } | null;
  waitedFor: { player: string; name: string; minutes: number } | null;
  awayQuestion: { player: string; name: string; minutes: number; score: number } | null;
}

/** A6 (mirrors main/match-host.ts MatchStatus). */
interface MatchStatus {
  role: 'none' | 'host' | 'client';
  phase: 'none' | 'connecting' | 'lobby' | 'playing' | 'paused' | 'over';
  endpoint: string | null;
  invite: string | null;
  /** D10.8: the address invite beside a code invite (LAN, a forwarded port, a player who is not paired). */
  directInvite: string | null;
  ipSource: 'public' | 'lan' | null;
  /** D10.8: the path of the match control and its one line ("Through ArcAid" / "Direct to <host>"). */
  via: 'relay' | 'direct' | null;
  path: string | null;
  relayNote: string | null;
  portMapping: { state: 'trying' | 'opened' | 'failed'; line: string } | null;
  port: number | null;
  code: string | null;
  localId: string | null;
  hostId: string | null;
  participants: Array<{
    id: string;
    name: string;
    rig: 'pc' | 'vr_headset' | 'real_cabinet';
    tableMatch: boolean | null;
    tableNote: string | null;
    buildMatch: boolean | null;
    /** A13: whether this player's table can report ball ends; null = unknown. */
    ballEnds: boolean | null;
  }>;
  /** A17 step 7 (mirrors main/match-host.ts): the lobby; null with none. */
  lobby: LobbyView | null;
  /** A13: in the lobby, one line per player whose table cannot report ball ends; not empty = Start match asks to confirm. */
  startWarnings: string[];
  /** I11.4.9: in the lobby, who is still making a 3D connection, for how many seconds at most, and whether this host's start is held for it (`tab`: Start match again starts now). */
  wait3d: { players: string[]; seconds: number; armed: 'table' | 'tab' | null };
  /** B26: the Midnight Madness setting when it is ON on a table (from the lobby on), then one line per ball of the current game it ran on; a flag only. */
  advisories: string[];
  /** A13: for the host while a turn is held: whose ball Pass the turn would end, and at what score. */
  pass: { name: string; ball: number; score: number } | null;
  /** The final review (finding 3): on the lobby's PC, a pause that a press of Resume ends (not one that waits for a member who is away). */
  canResume: boolean;
  /** A17 step 4: for the player who is up, while they can end their own ball by hand: the ball and the score it would end at. */
  endBall: { grantSeq: number; ball: number; score: number; tableBall: boolean } | null;
  /** A8: a host transfer under way (names), else null. */
  transfer: { proposer: string; newHost: string | null; reason: 'host_left' | 'host_requested' } | null;
  /** A10: the game being played or just played, whether the series is over, and why Next game cannot start (null: it can). */
  series: { game: number; over: boolean; nextGameBlocker: string | null } | null;
  panel: PanelState | null;
  media: MediaStatus | null;
  /** D7.4.3: one line for a VR player about the picture sent, or null. */
  previewAdvice: string | null;
  vrOverlay: VrOverlayStatus | null;
  /** D7.6: the OpenXR layer's pipe for the VR test bench (connected, protocol, the calibration pattern); null without a layer. */
  vrBench: { connected: boolean; protocol: number; pattern: boolean } | null;
  rig: 'vr_headset' | 'pc';
  rigReason: string;
  /** B22: the VR runtime behind `rig: 'vr_headset'`. D7.3: `steamvr` → the SteamVR overlay, any other → the OpenXR layer. */
  vrRuntime: 'steamvr' | 'virtual-desktop' | 'oculus' | 'openxr-other' | null;
  microphones: Array<{ deviceId: string; label: string }>;
  micDeviceId: string | null;
  outputs: Array<{ deviceId: string; label: string }>;
  voiceOutputId: string | null;
  tableOutputId: string | null;
  muted: boolean;
  /** D2.9: the TURN relay saved in media.json (the credential only as "set"); null = none. */
  turn: { url: string; username: string; credentialSet: boolean } | null;
  /** D10.3: which path carries the spectator video (media.json): the native helper or the 0.2.36 Electron path. */
  videoPath: 'native' | 'electron';
  /** D10.5: the native video ladder's ceiling (media.json, kbps) and manual pin (1..6, null = auto; this run only). */
  videoMaxKbps: number;
  videoPin: number | null;
  /** I11.5.2: media.json `pupVideo`: the backglass picture sent and shown (`auto`), or neither (`off`). */
  pupVideo: 'auto' | 'off';
  locked: boolean;
  /** I11.4.2: the state stream of this match (who is shown in 3D, one line per other player); null with no match. */
  stream3d: Stream3dView | null;
  settings: MatchSettings;
  defaultName: string;
  lastError: string | null;
  /** D8.10: why a menu key does nothing this match (another program holds it), else null. */
  menuKeyProblem: string | null;
  /** D7.6: the VR test bench while it runs, else null. */
  bench: BenchStatus | null;
  /** A15: a match this PC was in when Castcade last closed and can go back to; `auto`: it is rejoined without asking. */
  /** `match`: a match was open then. `lost` (the lobby's PC): the record did not read in full, so the lobby can only be opened again empty. */
  resume: { code: string; role: 'host' | 'client'; names: string[]; auto: boolean; match: boolean; lost: boolean } | null;
}

/** A14 (2026-11-12): mirrors `OneStepStatus` in main/one-step.ts. */
interface OneStepStatus {
  /** While hosting: the join link (`castcade://join/…`) and the line for a chat. */
  link: string | null;
  message: string | null;
  copied: boolean;
  /** A link from outside the app that waits for the player's click. */
  pending: { code: string; address: string | null } | null;
  launch: { state: 'idle' | 'waiting_host' | 'starting' | 'running' | 'needed' | 'failed'; table: string | null; detail: string | null };
  /** A14.7: hosting, and this picked table waits for Start the table. */
  tableToStart: string | null;
  /**
   * A17 step 3: the lobby's table changed and this PC has not followed yet: `offered` (Change tables for me is off:
   * Open it), `own_game` (after the game on the open table), `closing`, `close_it` (the person closes the table).
   */
  change: { state: 'offered' | 'own_game' | 'closing' | 'close_it'; table: string; open: string | null; detail: string } | null;
  notice: string | null;
  attention: number;
}

/** A14: a table of the picker (`path` is handed back to `launch.host`). */
interface TableChoice {
  path: string;
  name: string;
  rom: string | null;
  lastPlayedAt: string | null;
  /** False: a file from Browse that Castcade never patched. */
  imported: boolean;
}

/** I11.4.1: the 3D watch session (`main/watch-host.ts` WatchStatus). */
interface WatchStatus {
  state: 'off' | 'connecting' | 'on' | 'ended';
  role: 'host' | 'client' | null;
  code: string | null;
  members: Array<{ id: string; name: string; me: boolean; host: boolean; path: 'self' | 'away' | 'connecting' | 'direct' | 'relay' | 'no_path'; line: string }>;
  player: { id: string; name: string; me: boolean; table: string; size: number } | null;
  local: { vpx: 'none' | 'playing' | 'watching'; table: string | null; pid: number | null };
  watchTable: { path: string | null; line: string; warn: boolean } | null;
  fork: { present: boolean; path: string | null; line: string | null };
  relayLine: string | null;
  error: string | null;
  ended: string | null;
}

/** Ghost match (ADR 0016): what the Match tab shows of ghosts (`main/ghost-host.ts` GhostStatus). It holds no score of a ghost. */
interface GhostStatus {
  openErrors: string[] | null;
  play: {
    state: 'opened' | 'starting' | 'lobby';
    file: string;
    player: string;
    table: string;
    recordedAt: string;
    ballsPerGame: number;
    voice: boolean;
    localTable: string | null;
    tableLine: string;
    joined: boolean;
    waiting: string | null;
    warning: { message: string; passed: boolean } | null;
    turn: { line: string } | null;
    problem: string | null;
  } | null;
  record: {
    offered: boolean;
    state: 'idle' | 'armed' | 'recording';
    failed: string | null;
    saved: string | null;
    ready: Array<{ id: string; table: string; recordedAt: string; ballsPerGame: number }>;
  };
}

interface CastcadeBridge {
  readonly appVersion: string;
  readonly protocolVersion: number;
  readonly platform: string;
  /** E10: `witness` in the Witness edition (Castcade-Witness-Setup): Pairing, Status and Settings only. */
  readonly edition: 'full' | 'witness';
  readonly witness: {
    status(): Promise<WitnessStatus>;
    pair(code: string): Promise<WitnessStatus>;
    unpair(): Promise<WitnessStatus>;
    confirmTable(filePath: string, vpsTableId: string | null): Promise<WitnessStatus>;
    startAttempts(): Promise<WitnessStatus>;
    pressAttempts(gameId: string, action: AttemptAction): Promise<WitnessStatus>;
    sendLogs(): Promise<SendLogsResult>;
    onStatus(cb: (status: WitnessStatus) => void): () => void;
  };
  readonly settings: {
    get(): Promise<RedactedSettings>;
    set(patch: SettingsPatch): Promise<RedactedSettings>;
  };
  readonly stream: {
    status(): Promise<StreamStatus>;
    start(want: { record: boolean; live: boolean }): Promise<StreamStatus>;
    stop(): Promise<StreamStatus>;
    settings(): Promise<StreamSettingsView>;
    setSettings(patch: Partial<StreamSettings>): Promise<StreamSettingsView>;
    setKey(key: string | null): Promise<StreamSettingsView>;
    openRecordings(): Promise<void>;
    onStatus(cb: (s: StreamStatus) => void): () => void;
    readonly preview: {
      start(): Promise<PreviewStatus>;
      stop(): Promise<PreviewStatus>;
      status(): Promise<PreviewStatus>;
      onStatus(cb: (s: PreviewStatus) => void): () => void;
    };
  };
  readonly match: {
    status(): Promise<MatchStatus>;
    host(opts: { port?: number; ballsPerGame: 3 | 5; displayName: string }): Promise<MatchStatus>;
    join(invite: string, displayName: string): Promise<MatchStatus>;
    /** A17 step 7: any member asks for a start (the match, or the open match's next game). A13: `anyway` confirms a start with `startWarnings`. `newMatch`: a new match with everyone set to Play; `now`: without what the announced start waits for. */
    start(opts?: { anyway?: boolean; newMatch?: boolean; now?: boolean; without?: string | null }): Promise<MatchStatus>;
    /** A17 step 7: the lobby's other calls (see main/ipc-types.ts). */
    cancelStart(): Promise<MatchStatus>;
    /**
     * The review of PR 136: End match (`everyone: false`, between games) and End match for everyone (`true`, during a
     * game, the lobby's PC) are two requests, and each press says what it was made against (`about`:
     * `lobby.gameKey` then; `player`: whom it was about): the main process does nothing when that has changed.
     */
    endMatch(o: { everyone: boolean; about: string | null }): Promise<MatchStatus>;
    setStance(stance: 'play' | 'watch'): Promise<MatchStatus>;
    /** A17.17: move a player of the next start one place up or down in the lobby's order of play (`lobby.order`). */
    moveInOrder(o: { player: string; dir: 'up' | 'down' }): Promise<MatchStatus>;
    giveUp(o: { about: string | null }): Promise<MatchStatus>;
    answerAway(answer: 'wait' | 'end_ball' | 'play_on', o: { player: string | null }): Promise<MatchStatus>;
    playOnWithout(o: { player: string | null }): Promise<MatchStatus>;
    /** A13: host only: end the turn holder's ball at its last known score and grant the next turn. */
    passTurn(): Promise<MatchStatus>;
    /** A17 step 4: the player who is up ends their own ball at the score as it stands; the turn passes. */
    endMyBall(grantSeq: number): Promise<MatchStatus>;
    /** A8: host only: end a pause nobody resumed. */
    resume(): Promise<MatchStatus>;
    /** D7.6.3: save the next 2 s of layer-camera and theater frames to `<logs>/frames/<date>/`. */
    saveFrames(): Promise<SaveFramesResult>;
    /**
     * D7.6: the VR test bench: start (refused during a match), stop, theater or VPX's own view, the saved clips.
     * `bitrate` (D7.6.9): the loop's cap in bits per second (1 to 100 Mbps), null or absent for the match's rule.
     */
    benchStart(req: { source: 'clip' | 'live'; path: 'direct' | 'loop'; clip: { name: string; side: 'sender' | 'receiver' } | null; bitrate?: number | null }): Promise<MatchStatus>;
    benchStop(): Promise<MatchStatus>;
    benchView(view: 'theater' | 'direct'): Promise<MatchStatus>;
    benchClips(): Promise<ClipSummary[]>;
    /** A10: the host's leave between games is End match (everyone is told). */
    leave(): Promise<MatchStatus>;
    /** A15: go back into the match of `MatchStatus.resume`; `forgetResume` drops it. */
    rejoin(): Promise<MatchStatus>;
    forgetResume(): Promise<MatchStatus>;
    setSettings(patch: Partial<MatchSettings>): Promise<MatchStatus>;
    setMicrophone(deviceId: string | null): Promise<MatchStatus>;
    setOutput(kind: 'voice' | 'table', deviceId: string | null): Promise<MatchStatus>;
    setMuted(muted: boolean): Promise<MatchStatus>;
    /** D2.9: the TURN relay; null (or an empty url) clears it, a null credential keeps the saved one. */
    setTurn(turn: { url: string; username: string; credential: string | null } | null): Promise<MatchStatus>;
    /** D10.3: the spectator video path (native helper / Electron), used from the next match. */
    setVideoPath(path: 'native' | 'electron'): Promise<MatchStatus>;
    /** I11.5.2: the backglass picture sent and shown (`auto`) or neither (`off`); saved, applied at once. */
    setPupVideo(v: 'auto' | 'off'): Promise<MatchStatus>;
    /** D10.5: the native video quality: the ceiling (kbps, saved) and the pin (1..6 or null for auto; this run only). */
    setVideoRungs(rungs: { maxKbps?: number; pin?: number | null }): Promise<MatchStatus>;
    /** D2.6: the desktop match panel window (no-op in VR). */
    showPanel(): Promise<MatchStatus>;
    hidePanel(): Promise<MatchStatus>;
    /** D7.6.2: write the VR report beside companion.log; the two paths. */
    vrReport(): Promise<{ md: string; json: string }>;
    /** D7.6.1: the layer's calibration pattern in theater ('pattern'), or off (null). */
    setVrTest(test: 'pattern' | null): Promise<MatchStatus>;
    onStatus(cb: (s: MatchStatus) => void): () => void;
  };
  /** A14: one step to a match (main/one-step.ts). */
  readonly launch: {
    status(): Promise<OneStepStatus>;
    tables(): Promise<TableChoice[]>;
    browse(): Promise<TableChoice[]>;
    host(opts: { tablePath: string | null; startTable?: boolean; port?: number; ballsPerGame: 3 | 5; displayName: string }): Promise<MatchStatus>;
    /** A14.7: start the table Host held back (`OneStepStatus.tableToStart`). */
    startTable(): Promise<OneStepStatus>;
    /** A17 step 3: Open it: the lobby's new table on this PC (`OneStepStatus.change`). */
    openPick(): Promise<OneStepStatus>;
    /** A17 step 10: make a table of this PC's lists the lobby's table (`about`: `lobby.gameKey` at the press). */
    pick(tablePath: string, about: string | null): Promise<MatchStatus>;
    /** A17 step 10: make the table that is open on this PC the lobby's table. */
    pickOpen(about: string | null, name: string | null): Promise<MatchStatus>;
    confirm(): Promise<OneStepStatus>;
    dismiss(): Promise<OneStepStatus>;
    copy(what: 'link' | 'message'): Promise<OneStepStatus>;
    viewing(matchTab: boolean): Promise<void>;
    onStatus(cb: (s: OneStepStatus) => void): () => void;
  };
  /** I11.4.1: the 3D watch session, apart from any match. */
  readonly watch: {
    status(): Promise<WatchStatus>;
    host(): Promise<WatchStatus>;
    join(code: string): Promise<WatchStatus>;
    leave(): Promise<WatchStatus>;
    play(tablePath: string): Promise<WatchStatus>;
    watch(tablePath: string | null): Promise<WatchStatus>;
    pickTable(): Promise<string | null>;
    onStatus(cb: (s: WatchStatus) => void): () => void;
  };
  /** Ghost match (ADR 0016): play against a recorded game, record one's own. */
  readonly ghost: {
    status(): Promise<GhostStatus>;
    open(): Promise<GhostStatus>;
    dismiss(): Promise<GhostStatus>;
    start(): Promise<GhostStatus>;
    playAnyway(): Promise<GhostStatus>;
    skip(): Promise<GhostStatus>;
    arm(on: boolean): Promise<GhostStatus>;
    save(id: string): Promise<GhostStatus>;
    discard(id: string): Promise<GhostStatus>;
    onStatus(cb: (s: GhostStatus) => void): () => void;
  };
  readonly tables: {
    defaults(): Promise<TablesDefaults>;
    plan(dir: string | null): Promise<TablesPlan>;
    apply(dir: string | null): Promise<TablesApplyResult>;
    onProgress(cb: (p: TablesProgress) => void): () => void;
    removeAll(dir: string | null): Promise<TablesRemoveResult>;
    patchNow(vpxPath: string): Promise<TablesPatchNowResult>;
  };
  readonly app: {
    openExternal(url: string): Promise<boolean>;
    /** Quit Castcade, exactly as the tray's Quit Castcade. */
    quit(): Promise<void>;
    versions(): Promise<AppVersions>;
    loginItem: {
      get(): Promise<LoginItemState>;
      set(openAtLogin: boolean): Promise<LoginItemState>;
    };
    logPath(): Promise<string>;
    /** D1.1: the OBS overlay page URL, or null when it is not running. */
    overlayUrl(): Promise<string | null>;
    pickFolder(defaultPath: string | null): Promise<string | null>;
    clipboardText(): Promise<string>;
    /** E9: the downloaded update; `install` is Restart and update (refused with `waiting` during a game, a match, 3D watch or a recording). */
    readonly update: {
      status(): Promise<UpdateStatus>;
      install(): Promise<UpdateStatus>;
      onStatus(cb: (s: UpdateStatus) => void): () => void;
    };
  };
}

interface Window {
  readonly castcade?: CastcadeBridge;
}
