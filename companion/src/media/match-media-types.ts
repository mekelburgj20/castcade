/**
 * The contract between the three alpha-match pieces (docs/design/alpha-match.md §2, 2026-10-30): the match
 * controller drives `MatchMedia`; the panel page renders `PanelState`; the panel's frames reach the headset through
 * `PanelFrameSource` → `VrOverlay`. Types only, no Electron import: every piece unit-tests against fakes of these.
 * Changing a shape here means telling the owners of the other pieces (WORK items A6, D2, D7).
 */

/** A protocol player id (the companion's stable per-install id; see alpha-match.md §3). */
export type MatchPlayerId = string;

/** What the controller tells the media layer to draw. Everything is plain data; the panel never computes turns. */
export interface PanelState {
  /** Whose ball it is now; null before the first grant and after the result. */
  playerUp: MatchPlayerId | null;
  /** True when `playerUp` is this companion's own player. */
  myTurn: boolean;
  /** Ball number of the current grant, 1-based; null when none. */
  ball: number | null;
  ballsPerGame: number;
  players: Array<{
    id: MatchPlayerId;
    name: string;
    /** Latest score known for that player (STATE / BALL_END), null before their first ball. */
    score: number | null;
    /** Balls that player has finished. */
    ballsDone: number;
    isUp: boolean;
    /**
     * `table_mismatch`: their table differs from the host's (advisory, alpha-match.md §3); `build_mismatch` (D2.5,
     * 2026-10-31): their VPX build does (`emulatorVersion`), shown muted: the table may still be the same. `midnight`
     * (B26, 2026-11-16): Midnight Madness ran on one of their balls of this game (B26.4: the ROM's own audit of the
     * mode went up on their table); a flag only. `disconnected` (A18, 2026-11-24): the player is away from the match's
     * control link (their link to the host dropped for longer than the engine's grace, or the match paused for them
     * at their own turn); shown as AWAY. It says nothing about voice or video, which are connections of their own.
     * `out` (A18.2, 2026-12-07): the player is out of the game being played (dropped by hand or by the drop clock, gave
     * it up, left the lobby): shown as OUT, in place of AWAY; the game no longer waits for them.
     */
    flags: Array<'table_mismatch' | 'build_mismatch' | 'disconnected' | 'loading' | 'midnight' | 'out'>;
    /**
     * D7.4 (2026-10-31): that player's declared rig (HELLO / lobby update). The headset panel reads it to tell a VR
     * sender's side-by-side preview ("both eyes") from a wide monitor picture. Absent in states made before D7.4.
     */
    rig?: 'pc' | 'vr_headset' | 'real_cabinet';
  }>;
  /**
   * `idle` before start, `playing`, `paused` (someone dropped), `over` once a game's RESULT is in. A10 (2026-11-02): a
   * match is a series, so `over` is the gap between games until `seriesOver`.
   */
  phase: 'idle' | 'playing' | 'paused' | 'over';
  /**
   * Standings of the game just played once `phase` is `over`, best first. B26: `flags` `midnight` marks a player with
   * a ball of that game on which Midnight Madness ran (absent when there is none; the place is unchanged).
   */
  result: Array<{ id: MatchPlayerId; name: string; score: number; place: number; flags?: Array<'midnight'> }> | null;
  /** A10: the game of the series being played (or just played), 1-based. Absent in states made before A10. */
  game?: number;
  /** A10: the series standings after the last RESULT (wins, then total score), best first; null before the first one. */
  series?: Array<{ id: MatchPlayerId; name: string; wins: number; games: number; total: number; place: number }> | null;
  /** A10: the series is over (the host ended it, or left between games): no next game follows. */
  seriesOver?: boolean;
  /** A11 (2026-11-02): whole seconds until the match starts from the host's table; null when no start is counting down. */
  countdown?: number | null;
  /** One line for the player: an error, "different table file", "waiting for <name>". Null when nothing to say. */
  message: string | null;
  mic: 'open' | 'muted' | 'unavailable';
  /**
   * A17 step 4 (2026-11-24): while `phase` is `paused` for a player whose link to the host dropped, that player; absent
   * for any other pause and outside one. When it is the player who is up and their ball is still in play, the people
   * watching keep their picture for as long as it arrives (`vrViewMode`'s `upAway`), and the scoreboard says who is away.
   */
  pausedFor?: MatchPlayerId | null;
  /**
   * A17 step 7 (2026-11-25, alpha-match.md section 11.9): the lobby's rows: every member, the lobby's PC first, with
   * their choice (Play or Watch), what is wrong or special about their row, and whether they are in the open match.
   * `players` stays the players of the match (the members while none is open), so the score strip, the scoreboard
   * and the tally do not change. Absent when the match has no lobby. The panel page draws them from step 9 on.
   */
  members?: Array<{ id: MatchPlayerId; name: string; stance: 'play' | 'watch'; flags: Array<'away' | 'loading' | 'no_table' | 'other_table' | 'own_game' | 'close_table' | 'asked' | 'changing'>; inMatch: boolean }>;
  /**
   * A17 step 10 (alpha-match.md section 11.5): the lobby's table is being changed: its name, while some member's PC
   * is on its way to it (closing a table, opening the new one, waiting for a game or for its person). The header
   * reads `CHANGING TABLE · <NAME>`. Absent otherwise.
   */
  changingTable?: string;
  /**
   * The final review (2026-11-28, finding 7; alpha-match.md section 11.9): a match ended a moment ago: for the twenty
   * seconds of the line that says how, and who won, the header reads `MATCH OVER`. Absent otherwise.
   */
  matchOver?: boolean;
  /** A17 step 7: the one member whose Start on their own table asks for a game; null: nobody. Absent without a lobby. */
  starter?: MatchPlayerId | null;
  /** A17 step 7: this player's own choice at the next start. Absent without a lobby. */
  stance?: 'play' | 'watch';
}

/**
 * One signalling envelope; the media layer never sees the protocol message around it. D2.7 (2026-11-01): `reset` says
 * the sender's connections are new (its panel page was rebuilt), so the receiver reopens its own before the sender's
 * fresh offer lands. D7.4.3 (2026-11-01): `stereo` is what the sender's video is, declared by the sender (`stereo`).
 */
export interface MediaSignal {
  kind: 'offer' | 'answer' | 'ice' | 'reset' | 'stereo';
  sdp?: string;
  candidate?: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null };
  /** On `stereo`: `sbs` (VPX's VR preview on both eyes), `mono`, or null (the sender does not know). */
  stereo?: VrStereo | null;
  /**
   * D7.5 (2026-11-02): on `stereo` from a sender whose picture is the layer camera's: each eye's fov, crop and render
   * size (`LayerCameraEye` without the data), left then right, so the receiver's stereo window is placed from the
   * sender's eyes, not its own (exact for mixed headsets). Null or absent: a screen capture (the receiver's own eyes
   * stand in, as before). Sent by the panel page once the lead wires §5a of docs/design/alpha-match.md.
   */
  eyes?: LayerCameraEyeGeometry[] | null;
  /**
   * D10.3 (2026-11-07, spectator-video-native.md §6.3): which peer connection the signal belongs to. Absent or `rtc`:
   * the panel page's Electron connection (voice, and video until D10.7). `video`: the native helper's connection for
   * the same pair (`video-mesh.ts`); the page never sees these (`splitSignalling` in rtc-signaling.ts). I11.4.2
   * (protocol 6): `stream`, the data-only connection of the pair that carries the VPX state stream
   * (`main/stream3d-host.ts`); the page never sees these either.
   */
  channel?: 'rtc' | 'video' | 'stream';
}

/** How the media layer reaches the other players: the controller wraps the match transport (MEDIA_SIGNAL). */
export interface MediaSignalling {
  readonly localId: MatchPlayerId;
  send(to: MatchPlayerId, signal: MediaSignal): void;
  onSignal(cb: (from: MatchPlayerId, signal: MediaSignal) => void): () => void;
}

export interface MediaStatus {
  attached: boolean;
  sending: boolean;
  /**
   * Per peer: ICE connection state as the browser names it (`new`, `checking`, `connected`, `failed`, …). D2.7
   * (2026-11-01): `signaling` (the connection's signalling state) and `reopens` (how often the page replaced that
   * connection after a `reset` or a stale offer), so a dead connection shows in companion.log. Absent before D2.7.
   * I11.12 (2026-11-24): `quiet`: the page's scheduled ICE restarts for this peer are used up and one goes out every
   * 30 s; its ICE and signalling states then change four times a round for as long as the match lasts, and
   * `peerChanges` (rtc-host.ts) does not write them. Absent otherwise.
   */
  peers: Record<MatchPlayerId, { ice: string; receivingVideo: boolean; receivingAudio: boolean; signaling?: string; reopens?: number; receivingTable?: boolean; quiet?: boolean }>;
  mic: 'open' | 'muted' | 'unavailable';
  /** The capture source in use, for the Match tab: the window title, or null. */
  captureSource: string | null;
  /**
   * D7.4 (2026-10-31): the size of the window region sent (the crop), while the capture is live. The Match tab reads its
   * aspect: a VR rig sending a single-eye preview is told to switch VPX's preview to both eyes. Absent before D7.4.
   */
  captureCrop?: { width: number; height: number } | null;
  /**
   * D2.6 (2026-11-01): the desktop panel window (absent for the headset panel): whether it is up and where it sits
   * relative to the main window. The Match tab names it, since it is a separate window (and invisible to anyone
   * watching through Virtual Desktop: it is excluded from screen capture).
   */
  panelWindow?: { visible: boolean; side: 'right' | 'left' | 'below' | 'edge' } | null;
  /**
   * D7.4.3 (2026-11-01): what this rig tells the others its picture is (the capture's `stereo`), while the capture is
   * live: `sbs` both eyes, `mono` one picture, null not known. Absent before D7.4.3.
   */
  captureStereo?: VrStereo | null;
  /**
   * D7.4.10 (2026-11-02): the preview window covers its whole display (presented full screen once VPX has focus, which
   * stops the screen capture: Krobs' rig) or hangs off an edge (those rows are not sent), while the capture is live.
   * Absent otherwise.
   */
  captureWarning?: string | null;
  /**
   * D2.8 (2026-11-01): table sound (`media/audio-helper.ts`, audio-helper/README.md). `helper`: the helper runs
   * (`ready`) or cannot (`unavailable`: `helper_missing`, `helper_failed:<code>`); `reason` also carries a ready
   * helper's `tap_unavailable:<why>` (Windows before 10 2004: muting works, sending does not). `muted`: this rig's VPX
   * is held muted now (another player is up); `tapping`: its sound is being captured for the others (this rig is up).
   * Added by the match host (the media layer does not know it); absent when there is no helper wiring. Per peer,
   * `receivingTable` (D2.8) says their table track is live.
   */
  tableAudio?: TableAudioStatus;
  /**
   * D10.3 (2026-11-07): the native spectator video (`media/video-mesh.ts` over `castcade-video.exe`), added by the
   * match host like `tableAudio`; absent when the media setting `videoPath` is `electron` or there is no match.
   */
  nativeVideo?: NativeVideoStatus;
  lastError: string | null;
}

/** D10.3: one direction's counters as the helper's `stats` event gives them, once a second per peer. */
export interface NativeVideoStats {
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

/** D10.5: one rung of the ladder as the helper would apply it to this rig's source (sizes from the source box). */
export interface NativeVideoRung {
  rung: number;
  width: number;
  height: number;
  fps: number;
  kbps: number;
}

/** D10.5: the rung in force for one peer, from the helper's last `rung` event (`reason`: why it changed). */
export interface NativeVideoRungState extends NativeVideoRung {
  reason: string;
}

/** D10.3.8: theater's picture source while the sink is the layer's `recv` ring (`video-mesh.ts` theaterPathStep). */
export type TheaterPath = 'ring' | 'pipe';

/** D10.3: see `MediaStatus.nativeVideo`. */
export interface NativeVideoStatus {
  /** `ready`: the helper runs and said so; `starting`: spawned, no `ready` yet; `stopped`: not started; `unavailable`: `helper_missing`, `helper_failed:<code>`. */
  helper: 'ready' | 'starting' | 'stopped' | 'unavailable';
  reason: string | null;
  /** The helper's probe: `h264_nvenc` / `h264_amf` / `h264_qsv` / `libx264`, once ready. */
  encoder: string | null;
  decoder: string | null;
  /** This rig is the player up: the encoder runs and the video sender is active. */
  sending: boolean;
  /**
   * Where this rig's frames come from, as last told, and the source's health as the helper reports it. D10.6
   * (2026-11-07): `wgc` = the helper captures the VPX window itself (desktop rigs); `window` names the window it has
   * (`"<title>" WxH (pid n)`), null while none.
   */
  source: { kind: 'ring' | 'bench' | 'wgc' | 'none'; width: number; height: number; fps: number; state: 'ok' | 'missing' | 'dead' | null; fpsIn: number | null; window?: string | null };
  sink: 'ring' | 'window' | 'none';
  /**
   * D10.5: the ladder for this rig's source (the design's 1354x1440 until the source box is known), the ceiling the
   * helper was told (kbps) and the manual pin (null = the controller chooses).
   */
  ladder: NativeVideoRung[];
  maxKbps: number;
  pin: number | null;
  /**
   * D10.3.6 (2026-11-07): the Electron video serves the rest of this match: a peer's connection failed with the
   * helper's ICE restarts exhausted, or the helper is unavailable. Set once per match, never cleared before its end (a
   * later native connection does not take the picture over mid-match).
   */
  fallback: boolean;
  /**
   * D10.3.8 (2026-11-07): where the headset's theater takes its picture while this rig is in theater with the layer's
   * `recv` ring as the sink: `ring` (the native frames) or `pipe` (the Electron frames, after 5 s with no native frame
   * from the player up; back to `ring` after 3 s of frames). Null outside theater or off the ring. Added by the match
   * host (`video-mesh.ts` does not know theater); absent from a bare mesh status.
   */
  theaterPath?: TheaterPath | null;
  /**
   * Per remote player: ICE state, the selected pair ("srflx↔host"), the last counters each way, the rung in force for
   * them and `failed` (D10.3.6: the helper gave the connection up, restarts exhausted; it clears if it connects later).
   */
  peers: Record<MatchPlayerId, { ice: string; pair: string | null; send: NativeVideoStats | null; recv: NativeVideoStats | null; rung: NativeVideoRungState | null; failed: boolean }>;
}

/** D2.8: see `MediaStatus.tableAudio`. */
export interface TableAudioStatus {
  helper: 'ready' | 'unavailable';
  reason: string | null;
  muted: boolean;
  tapping: boolean;
}

/** D2.8: what the panel page does with table sound: send this rig's (the table track live) and play the up player's. */
export interface TableAudioFlags {
  send: boolean;
  hear: boolean;
}

/**
 * D2.10 (2026-11-05): the panel page's playback volumes, in percent as the match settings hold them: `voice`, the
 * other players' voices (0–300; over 100 is a boost); `table`, the up player's table sound (0–300, D2.8.5). `note`: a short
 * line the page shows for a moment ("Voice 160 %") when a shortcut changed one mid-match; null or absent otherwise.
 */
export interface PanelVolume {
  voice: number;
  table: number;
  note?: string | null;
}

/** D8.10: the in-game menu as the panel page draws it (built by `menuView`, match/match-menu.ts). */
export interface PanelMenu {
  /** D8.10.3: `adjust`: a line whose value the arrows change (a volume): the page draws − and + on it. */
  items: Array<{ label: string; value: string | null; off: boolean; adjust?: boolean }>;
  index: number;
  note: string | null;
  /** The keys, in one line under the menu. */
  hint: string;
  /** D8.10.3: a title over the lines when not the menu's own (the Change table page). */
  title?: string | null;
}

/**
 * D8.10.3 (2026-12-04): the pointer on the page's menu. `hover`: the line under it; `choose`: that line clicked;
 * `left` / `right`: its − / + clicked; `open`: the panel clicked with no menu up. `index` is the line's place in the
 * items the page drew and `label` its label, so a click on a menu that changed meanwhile is told from a good one.
 */
export type PanelMenuPoint = { kind: 'hover' | 'choose' | 'left' | 'right'; index: number; label: string } | { kind: 'open' };

/** What the match controller drives (implemented by `media/rtc-host.ts`, D2). */
export interface MatchMedia {
  /** Called at host / join time with no peers (the panel goes up before the match); opens the mesh. */
  attach(signalling: MediaSignalling, peers: MatchPlayerId[]): Promise<void>;
  /**
   * Open the connection to a peer: at the join, for everyone in the lobby (A17, 2026-11-24). A peer that is already
   * held is left alone: no new connection. To make a connection again (A18: one that died while its player was
   * away), `removePeer` first.
   */
  addPeer(peer: MatchPlayerId): void;
  /** Close the connection to a peer (it left the lobby, or its connection is dead and its player away). */
  removePeer(peer: MatchPlayerId): void;
  /** Video flows from this rig only while true (the player up); audio is unaffected. */
  setSending(on: boolean): void;
  setPanelState(state: PanelState): void;
  setMuted(muted: boolean): void;
  status(): MediaStatus;
  onStatus(cb: (s: MediaStatus) => void): () => void;
  /** Frames of the panel for the headset (available once attached; null on a desktop rig). */
  frames(): PanelFrameSource | null;
  /** D7.4: frames of the up player's video for theater mode (available with `frames()`); absent in fakes before D7.4. */
  videoFrames?(): VideoFrameSource | null;
  /** Shows the desktop panel window (no-op in VR, where the overlay helper shows it). */
  showPanel(): void;
  /** D2.6 (2026-11-01): hides the desktop panel window without ending anything (the Match tab's Hide panel). */
  hidePanel?(): void;
  /**
   * D2.8 (2026-11-01): table sound on the page. `send`: the table track carries this rig's VPX sound (fed by
   * `pushTableAudio`); `hear`: the up player's table track plays (never this rig's own). Absent in fakes before D2.8.
   */
  setTableAudio?(flags: TableAudioFlags): void;
  /** D2.8: one 10 ms frame of this rig's VPX sound (float32 stereo 48 kHz, the helper's frame payload). Dropped unless sending. */
  pushTableAudio?(pcm: Uint8Array): void;
  /** D2.8: the pid of the window the capture sends (the "Visual Pinball Player" window's VPX), or null with no capture. */
  capturePid?(): number | null;
  /** D2.10 (2026-11-05): the playback volumes (kept for the next attach; applied live to a page that is up). Absent in fakes before D2.10. */
  setVolume?(volume: PanelVolume): void;
  /**
   * D10.5 (2026-11-07): one short line for the panel's footer about the native spectator video (the rung in force,
   * size, fps, Mbps, rtt), from the match host; null clears it. Kept for the next attach. Absent in fakes before D10.5.
   */
  setVideoLine?(line: string | null): void;
  /**
   * I11.12 (2026-11-24): the players the native video holds a direct candidate pair to (`videoDirectPeers`,
   * video-mesh.ts), from the match host; an empty list clears it. For such a player the panel never says a TURN relay
   * is needed (it chooses the words only: the voice connection is retried for every player). Kept for the next
   * attach. Absent in fakes before I11.12.
   */
  setVideoDirect?(peers: MatchPlayerId[]): void;
  /**
   * D8.10 (2026-11-14): the in-game menu over the panel (match/match-menu.ts), or null to take it away. Live only: a
   * new page starts without one. Absent in fakes before D8.10.
   */
  setMenu?(menu: PanelMenu | null): void;
  /**
   * D8.10.3 (2026-12-04): the headset's controller pointer on the panel page: `hover` / `click` at `u`, `v` (0..1 of
   * the page) become the page's own mouse events (`webContents.sendInputEvent`), so its menu lines and buttons answer
   * as to a mouse; null: the pointer left the page. A no-op without a page. Absent in fakes before D8.10.3.
   */
  pointPanel?(p: { kind: 'hover' | 'click'; u: number; v: number } | null): void;
  /** D8.10.3: what the pointer did to the menu on the page (a line hovered, a line or one of its arrows clicked). */
  onMenuPoint?(cb: (p: PanelMenuPoint) => void): () => void;
  /**
   * D8.12 (2026-11-15): the corner scoreboard's page (media/scoreboard-page.ts), a second small offscreen page beside
   * a headset panel that draws the scores and the session tally from the same `PanelState`. `on` is kept for the next
   * attach; the page exists only while on, attached and the panel is the headset's. Absent in fakes before D8.12.
   */
  setScoreboard?(on: boolean): void;
  /** D8.12: frames of the scoreboard page for the OpenXR layer (available with `frames()`; the page paints on change). */
  scoreboardFrames?(): PanelFrameSource | null;
  detach(): Promise<void>;
}

/** One rendered panel frame, BGRA top-down, `bgra.length === width * height * 4`. */
export interface PanelFrame {
  width: number;
  height: number;
  bgra: Uint8Array;
}

export interface PanelFrameSource {
  /** Frames arrive at up to 20 per second, only when the picture changed. */
  onFrame(cb: (frame: PanelFrame) => void): () => void;
}

/**
 * D7.4 (2026-10-31): one frame of the up player's video for theater mode, RGBA top-down (canvas `getImageData`, so
 * nobody swaps bytes), `rgba.length === width * height * 4`. `sbs`: the left half is the left eye, the right half the
 * right eye (VPX's VR preview on "both eyes").
 */
export interface VideoFrame {
  width: number;
  height: number;
  rgba: Uint8Array;
  stereo: VrStereo;
  /**
   * D7.5.2 (2026-11-03): on `sbs`, the sender's two eyes as its camera frames' headers carried them (left, right): the
   * peer's stereo signal, or the bench's own camera / clip. Absent or null: a screen capture, placed by the layer's
   * centre-crop rule.
   */
  eyes?: LayerCameraEyeGeometry[] | null;
}

export interface VideoFrameSource {
  /** Frames arrive at up to 30 per second while wanted, only when the video has a new frame. */
  onFrame(cb: (frame: VideoFrame) => void): () => void;
  /** The panel page reads the video only while someone wants it (theater mode): it costs a copy per frame. */
  setWanted(on: boolean): void;
}

/**
 * D7.4 (2026-10-31): what the OpenXR layer shows (vr-layer/README.md "The pipe"). D7.4.5: the layer's CVC1 control also
 * reads an optional number `theaterScale` (the stereo window's size against life size, 0.25–4, default 1); D7.4.9
 * the companion sends it with every control, from the Match tab's "Theater size" (match settings `theaterScale`).
 */
export type VrViewMode = 'hidden' | 'panel' | 'theater';
export type VrStereo = 'mono' | 'sbs';

export interface VrOverlayStatus {
  state: 'stopped' | 'starting' | 'showing' | 'hidden' | 'unavailable';
  /**
   * Why. The SteamVR helper: `unavailable` `steamvr_not_running`, `helper_missing`, `helper_failed:<detail>`. The OpenXR
   * layer (D7.3, 2026-10-31): `unavailable` `layer_missing` / `layer_disabled`, `starting` `restart_vpx` (no answer on
   * the pipe while VPX runs: VPX predates the registration) / `register_failed`, `hidden` `pipe_closed`.
   * (`runtime_not_steamvr`, B22, is gone: every runtime has an overlay since D7.3.)
   */
  reason: string | null;
  /**
   * D7.3.3 (2026-11-02), the OpenXR layer only: the VPX running started before the layer was registered (the registry
   * value or its files changed after), so it runs an older layer or none; the Match tab says to restart VPX. Absent
   * otherwise.
   */
  vpxBeforeLayer?: true;
}

/**
 * D7.5 (2026-11-02): the layer camera (vr-layer/README.md "The camera"; docs/design/alpha-match.md §5a). What the
 * companion asks the OpenXR layer for: each of VPX's two eye views, centre-cropped to this box's aspect and scaled into
 * it (never up), at most `fps` frames a second, as JPEG over the pipe. `media/layer-camera.ts` picks the numbers.
 * D7.5.9 (2026-11-04): `whole` asks for each eye's whole render instead of a crop (scaled into the box, never up; the
 * frame header's `rect` is then the whole render), so the window's frame lands at the lens edges in the receiver's
 * headset. Only a protocol-3 layer reads it, as the `camera` object itself.
 * D8.1 (2026-11-05, ADR 0009): `eye` asks for ONE eye: the layer (0.5.3) then sends frames whose `eyes` array has one
 * entry, that eye, and the companion sends it as a flat (mono) picture. A layer that does not know the field (0.5.2)
 * ignores it and sends both; the companion then keeps the asked eye and drops the other. Absent: both eyes, as before.
 */
export interface LayerCameraRequest {
  width: number;
  height: number;
  fps: number;
  whole?: boolean;
  eye?: LayerCameraEyeSide;
  /**
   * D10.3 (2026-11-07, spectator-video-native.md §6.5): with it, the layer (0.6.0) puts the scaled eye into the `send`
   * frame ring of this token as BGRA for `castcade-video.exe`, instead of JPEG frames on the pipe; a layer that does
   * not know the field sends JPEG as before. Absent: the JPEG path.
   */
  ring?: string;
}

/** D8.1: which eye a one-eye camera request asks for. */
export type LayerCameraEyeSide = 'left' | 'right';

/**
 * D7.5.10 (2026-11-04): the stereo window's tuning on the layer's control: its depth in metres (null = infinity, the
 * layer's default; the layer clamps 0.3–100) and a vertical offset per eye in degrees (left, right; the layer clamps
 * ±10). The owner's live sliders for the geometry reports; protocol 3 only.
 */
export interface VrWindowTune {
  depthM: number | null;
  dyDeg: [number, number];
}

/** D7.5: one eye's geometry as the sender's VPX rendered it: enough to place its picture from the sender's eye, not the receiver's. */
export interface LayerCameraEyeGeometry {
  /** The view's field of view, radians, OpenXR's order and signs: [angleLeft, angleRight, angleUp, angleDown]. */
  fov: [number, number, number, number];
  /** The crop taken inside the view's render: [x, y, width, height], y from the top. */
  rect: [number, number, number, number];
  /** The view's render size (its `imageRect`): [width, height]. */
  render: [number, number];
}

/** D7.5: one eye of a camera frame: its geometry and its JPEG. */
export interface LayerCameraEye extends LayerCameraEyeGeometry {
  data: Uint8Array;
}

/**
 * D7.5: one camera frame off the pipe (`VrOverlay.onCameraFrame`): both eyes, left then right, each `width` x `height`.
 * D8.1 (2026-11-05): or ONE eye (a one-entry `eyes`), the one the request's `eye` asked for, from a layer that honours it.
 */
export interface LayerCameraFrame {
  /** The layer's frame counter (issued frames: a gap is a drop on its side). */
  n: number;
  /** Microseconds since the layer's camera started. */
  t: number;
  encoding: 'jpeg';
  width: number;
  height: number;
  /** Two eyes (left, right), or one (D8.1). */
  eyes: LayerCameraEye[];
  /** The layer's own timings for this frame, microseconds (render thread: issue, map; worker: copy, encode). */
  us?: { issue: number; map: number; copy: number; enc: number } | null;
}

/**
 * D7.5: where the layer camera stands. `off`: not asked (or the layer stopped it: `why`); `asked`: asked, no answer
 * yet (a protocol-2 layer never answers: the fallback timer decides); `on`: the layer confirmed and frames may flow;
 * `refused`: the layer cannot read VPX's frame (`why`), the screen capture stays.
 */
export interface LayerCameraStatus {
  state: 'off' | 'asked' | 'on' | 'refused';
  why: string | null;
  /** On `on`: the graphics API read, the eye render size and the size sent per eye, as the layer said. */
  api?: string | null;
  source?: { width: number; height: number } | null;
  size?: { width: number; height: number } | null;
  /** `Date.now()` of the last frame, or null. */
  lastFrameAt: number | null;
  /** Frames received since the camera was asked. */
  frames: number;
}

/** The in-headset panel as the controller sees it: the SteamVR helper (`media/vr-overlay.ts`, D7) or the OpenXR layer (`media/vr-layer.ts`, D7.3). */
export interface VrOverlay {
  /** `video` (D7.4): the up player's video for theater mode; only the OpenXR layer takes it. */
  start(source: PanelFrameSource, video?: VideoFrameSource | null): Promise<VrOverlayStatus>;
  /**
   * D7.4 (2026-10-31): hidden on this player's own turn, theater while another is up, the panel otherwise (the match
   * host decides, `vrViewMode` in match/controller.ts). The OpenXR layer only; the SteamVR helper keeps the panel.
   */
  setMode(mode: VrViewMode): void;
  /** D7.4.9: the theater window's size against life size (0.25–4); the OpenXR layer only. Idempotent. */
  setTheaterScale?(scale: number): void;
  /** D7.5.10 (2026-11-04): the stereo window's depth and per-eye vertical offset (`tune` on a protocol-3 control); the OpenXR layer only. Idempotent. */
  setWindowTune?(tune: VrWindowTune): void;
  /** D7.5.11 (2026-11-04): the window's soft edge, 0–0.25 of one eye's half width (`feather` on a protocol-3 control); the OpenXR layer only. Idempotent. */
  setSoftEdge?(feather: number): void;
  stop(): Promise<void>;
  status(): VrOverlayStatus;
  onStatus(cb: (s: VrOverlayStatus) => void): () => void;
  /**
   * D7.5 (2026-11-02), the OpenXR layer only (absent on the SteamVR helper and in fakes before D7.5): ask the layer for
   * the camera (or stop it with null). Sent with the control once a protocol-3 layer is on the pipe, and again on
   * every new connection while asked.
   */
  setCamera?(req: LayerCameraRequest | null): void;
  /** D7.5: every complete camera frame off the pipe, in order; frames arrive only while asked and the layer is on. */
  onCameraFrame?(cb: (frame: LayerCameraFrame) => void): () => void;
  cameraStatus?(): LayerCameraStatus;
  onCameraStatus?(cb: (s: LayerCameraStatus) => void): () => void;
  /**
   * D7.5.1 (2026-11-02): the pipe protocol of the layer connected now, once it has said anything on this connection
   * (its hello; a layer that sends something else first is protocol 1); null while no layer is connected or it has
   * not spoken yet. `layer-camera.ts` decideCamera / cameraWatch read it.
   */
  layerProtocol?(): number | null;
  /**
   * D10.3.10 (2026-11-13): `Date.now()` of the last session report the layer sent on THIS connection (it sends one at
   * a session's first frame, and at once on a connection made after that), or null: VPX has rendered no VR frame the
   * layer saw yet (the table is still loading). `cameraWatch` starts its "asked, no frame" clock there.
   */
  sessionSeenAt?(): number | null;
  /**
   * D7.6 (2026-11-03), the OpenXR layer only: the test bench's view of the pipe (connected, its protocol, the last
   * session report, the last controls sent) and its changes.
   */
  bench?(): VrLayerBench;
  onBench?(cb: (b: VrLayerBench) => void): () => void;
  /**
   * D7.6.2: ask the connected protocol-3 layer for its session report (control `report: true`); the report that comes
   * back, or null when none came within `timeoutMs` (an older layer, VPX not rendering) or no layer is connected.
   */
  requestSession?(timeoutMs: number): Promise<LayerSessionReport | null>;
  /**
   * D7.6.1: the layer's calibration pattern in theater instead of any picture (control `test: 'pattern'`, sent only to
   * a protocol-3 layer and only while set: a control without it is byte for byte what it was), or null to stop it.
   * Cleared by `stop`. Idempotent.
   */
  setTest?(test: VrTestPattern | null): void;
  /**
   * D10.3 (2026-11-07, spectator-video-native.md §6.5), the OpenXR layer only: theater takes its frames from the `recv`
   * frame ring of this token (filled by `castcade-video.exe`) instead of the CVO2 pipe frames; null goes back to CVO2.
   * On the control as `video: {ring}`, to a protocol-3 layer only and only while set (a control without it is byte for
   * byte what it was). Idempotent.
   */
  setVideoRing?(token: string | null): void;
  /**
   * D8.12 (2026-11-15), the OpenXR layer only: the corner scoreboard. `frames`: the scoreboard page's paint (null: no
   * page), sent as `CVB1` frames; `corner`: where the layer draws it while its mode on screen is hidden or theater, on
   * the control as `scoreboard: {corner}`, or null for no scoreboard now (the lobby). Both go only to a protocol-4
   * layer (0.7.0) and only while set, so every control to an older layer, and every control without a scoreboard, is
   * byte for byte what it was. `place` (optional): the quad's centre and width when not the layer's own, on the
   * control as `scoreboard: {corner, offset, widthM}`. Cleared by `stop`. Idempotent.
   *
   * D8.12.3 (2026-11-21): `anchor` (absent: `head`). `room` goes on the control as `scoreboard: {corner, anchor:
   * 'room'}`, to a protocol-5 layer (0.8.0) only; `head`, and every control to a protocol-4 layer, is byte for byte
   * the D8.12 control (a 0.7.0 layer keeps the corner on the head until VPX restarts with the new layer; said once).
   */
  setScoreboard?(o: { frames: PanelFrameSource | null; corner: ScoreboardCorner | null; place?: ScoreboardPlace | null; anchor?: ScoreboardAnchor }): void;
  /**
   * D8.12.3 (2026-11-21), the OpenXR layer only: "place it again": the layer captures the scoreboard's place in the
   * room anew, where the head points at that moment (`place: true` in the control's scoreboard object: a request on
   * one control, never a state). `placed`: the request went to a protocol-5 layer; anything else: nothing was sent,
   * and why (no layer on the pipe, a layer from before 0.8.0, or no scoreboard held in the room now).
   */
  placeScoreboard?(): ScoreboardPlaceResult;
  /**
   * D8.10.3 (2026-12-04), the OpenXR layer only: the controller pointer on or off (`pointer: true` on the control, to a
   * protocol-6 layer only and only while on, so every other control is byte for byte what it was). Off: the layer adds
   * no action set's effect: no laser, nothing held back from VPX. Kept across connections; cleared by `stop`.
   */
  setPointer?(on: boolean): void;
  /** D8.10.3: what the pointer did (`CVP1` from a protocol-6 layer). */
  onPointer?(cb: (e: VrPointerEvent) => void): () => void;
  /**
   * D8.10.6 (2026-12-06), the OpenXR layer only: the in-game menu is open (`menu: true` on the control, to a protocol-7
   * layer only, and only while the pointer is on too): the left thumbstick moves through the menu (`nav` events) and is
   * held back from VPX; closed, the stick is VPX's. Kept across connections; cleared by `stop`.
   */
  setMenuOpen?(open: boolean): void;
}

/** D8.12: the corner of the headset view the scoreboard sits in (the Match tab's setting; the layer's control). */
export type ScoreboardCorner = 'top-right' | 'top-left';

/**
 * D8.12.3 (2026-11-21, the owner after the first match night: "It shouldn't move with head tracking"): where the
 * scoreboard is held. `room` (the default): at a fixed place in the room, up and to the side (the corner's side) of
 * where the head faced when it was first shown in that VPX session, until it is placed again from the in-game menu.
 * `head`: in the corner of the view, moving with the head (D8.12 as it was).
 */
export type ScoreboardAnchor = 'room' | 'head';

/** D8.12.3: what `placeScoreboard` did: sent, or why not. */
export type ScoreboardPlaceResult = 'placed' | 'not_connected' | 'old_layer' | 'not_in_room';

/**
 * D8.12: the scoreboard quad's place, for tuning it without a new layer (`match.json` `scoreboardPlace`, no UI): its
 * centre in metres from the head as [right, up, ahead] (`right` is mirrored for the top-left corner; the layer clamps
 * 0–2, −1–2, 0.3–5) and its width in metres (0.05–2). The layer's own placement is [0.46, 0.40, 1.0], 0.32 m wide.
 * D8.12.3: with the scoreboard fixed in the room the same three numbers are measured from where the head was when the
 * place was captured, level and turned by its yaw (the layer's own: [0.64, 0.21, 0.99], 33° to the side, 10° above
 * eye level, 1.2 m away); a place set from the in-game menu ("where I look") reads only the width.
 */
export interface ScoreboardPlace {
  offset: [number, number, number];
  widthM: number;
}

/** D7.6.1: what the layer shows in theater instead of the companion's picture (vr-layer/README.md "The calibration pattern"). */
export type VrTestPattern = 'pattern';

/**
 * D7.6.2 (2026-11-03): the layer's session report (CVS1 `{"kind": "session", ...}`, vr-layer/src/layer.cpp
 * sessionFacts): runtime, system, view configuration, VPX's fov, swapchains and last frame, the graphics binding,
 * OpenComposite's marks, the last theater placement. `facts` is the JSON as the layer sent it, minus `kind`.
 */
export interface LayerSessionReport {
  /** `Date.now()` when it arrived. */
  receivedAt: number;
  facts: Record<string, unknown>;
}

/** D7.6: the OpenXR layer as the test bench sees it. */
export interface VrLayerBench {
  /** `start` ran and `stop` did not (a match holds the overlay). */
  started: boolean;
  /** The pipe is connected to the layer in VPX. */
  connected: boolean;
  /** The connected layer's pipe protocol (1 until its hello; 0 when not connected). */
  protocol: number;
  /** The last session report from the layer (this connection or an earlier one), or null. */
  session: LayerSessionReport | null;
  /** The last controls written to the pipe, oldest first (at most `BENCH_CONTROLS`), as JSON text. */
  controls: Array<{ at: number; text: string }>;
  /** D7.6.1: the test picture asked for (sent while a protocol-3 layer is connected), or null. */
  test: VrTestPattern | null;
}

/** Default placement (alpha-match.md §5): head-anchored, 0.55 m wide, below the line of sight. */
export const VR_OVERLAY_DEFAULTS = { widthM: 0.55, anchor: 'hmd' as const, offset: [0, -0.28, -0.9] as const, alpha: 0.95 };

/** The frame pipe's header, 16 bytes little-endian: "CVO1", width, height, byteLength. */
export const VR_OVERLAY_FRAME_MAGIC = 'CVO1';
/** D7.4: the same header for a video frame (RGBA) on the OpenXR layer's pipe. */
export const VR_LAYER_VIDEO_MAGIC = 'CVO2';
/** D8.12: the same header for a scoreboard frame (BGRA) on the OpenXR layer's pipe, protocol 4. */
export const VR_LAYER_SCOREBOARD_MAGIC = 'CVB1';
/** D7.5: the layer's camera frame and camera status messages (layer → companion; magic, u32 byteLength, payload). */
export const VR_LAYER_CAMERA_FRAME_MAGIC = 'CVF1';
export const VR_LAYER_CAMERA_STATUS_MAGIC = 'CVS1';
/** D8.10.3: the layer's controller pointer (layer → companion, protocol 6): JSON, `{kind, u, v}` (vr-layer/README.md "The pointer"). */
export const VR_LAYER_POINTER_MAGIC = 'CVP1';

/**
 * D8.10.3 (2026-12-04): what the layer's controller pointer did. `hover`: a hand's ray is on the panel at `u`, `v`
 * (0..1 from the panel's top-left, as the page's pixels run); `click`: its trigger went down there; `leave`: no ray is
 * on the panel any more; `menu`: the left controller's menu button was pressed (the menu opens or closes). D8.10.6
 * (2026-12-06, protocol 7): `nav`: the left thumbstick in the open menu: pushed up, down, left or right (again while
 * held), or pressed in (`choose`).
 */
export type VrPointerEvent = { kind: 'hover' | 'click'; u: number; v: number } | { kind: 'leave' } | { kind: 'menu' } | { kind: 'nav'; key: VrStickKey };

/** D8.10.6: what the left thumbstick did in the open menu (a push, or its click). */
export type VrStickKey = 'up' | 'down' | 'left' | 'right' | 'choose';
