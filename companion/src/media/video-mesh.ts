/**
 * D10.3 (2026-11-07, docs/design/spectator-video-native.md §6.4): the native spectator-video mesh. One helper peer
 * (`castcade-video.exe`, `video-helper.ts`) per remote participant for the match's life; the lower player id makes the
 * offer (`initiates`: the rule `isPolite` in rtc-signaling.ts already encodes, the same answer on both rigs); the
 * helper's `signal` events go out as `MEDIA_SIGNAL {to, channel: 'video', ...}` through the `video` side of
 * `splitSignalling`, and that side's signals come back in through `onSignal`. Pure: no Electron, no sockets; the
 * match host owns it and drives it from the turn (`setSending`), the rig (`setSource`, `setSink`) and the media
 * settings (`setIce`, `setRungs`).
 *
 * Rules:
 *   - the wanted state is the whole truth (peers, sending, source, sink, ICE, rungs); only the difference from what the
 *     running helper was told goes out, and a helper that restarts (a new `generation` in its status) is told it all
 *     again, peers included (their connections died with it: the other side's helper sees ICE fail and the match host
 *     there keeps its peer; our fresh `peer` command offers or waits as the rule says). D10.3.4 (2026-11-07): the
 *     told state is keyed on the helper's generation: ready seen twice for one generation (the status, then the
 *     `ready` event 200 ms later, as in the first 0.2.37 match) syncs once; a second `peer` command would make the
 *     helper replace a connection that has already answered, and both sides end `ice failed`;
 *   - D10.3.6: a peer whose connection the helper gave up (`ice failed` with `restarts_exhausted`), or a helper that is
 *     `unavailable`, sets `fallback` for the rest of the match: the match host hands the picture back to the Electron
 *     video; a native connection that comes later does not take it over mid-match (no picture flapping);
 *   - a signal for a peer the helper has not been told yet (the roster names its sender after their first offer, or
 *     the helper is not ready) is held, at most `MAX_HELD_SIGNALS` per sender and `MAX_HELD_SENDERS` senders, and
 *     replayed in order after the `peer` command; a sender who never makes the roster is forgotten at `close`;
 *   - a helper event for a player who is not in the roster is ignored;
 *   - `close()` closes every peer, stops sending and clears the source and sink (the helper itself stays up for the
 *     next match; the shell stops it at quit);
 *   - I11.5.2 (docs/design/pup-video.md §4): the PuP track's source and sink (`setPupSource`, `setPupSink`) are synced the
 *     same way, but a fresh helper is taken to have none of either: nothing PuP is said to a helper until a match wants
 *     one, so a helper from before the PuP track (0.2.x) is never sent a PuP command in a match that uses none. One
 *     that answers a PuP command with `error bad_command` is logged once and told nothing PuP again in this match.
 *     I11.5.2.5 (§7): two such tracks, the backglass and the DMD, each with its own source, sink and log lines
 *     (`video: pup …`, `video: dmd …`); a backglass command carries no `track` (as 0.3.0's first form), a DMD one
 *     `track: 'dmd'`; the `bad_command` rule covers both.
 * Nothing here ever blocks a match: the status says what the helper is doing; the Electron path serves the rest.
 */
import { maskAddresses } from './log-mask.js';
import type { MatchPlayerId, MediaSignal, NativeVideoRung, NativeVideoRungState, NativeVideoStats, NativeVideoStatus, TheaterPath } from './match-media-types.js';
import type { IceServer } from './media-settings.js';
import { isPolite } from './rtc-signaling.js';
import type { PupSink, PupSource, PupTrack, VideoHelper, VideoHelperEvent, VideoHelperStatus, VideoIceServer, VideoSignalKind, VideoSink, VideoSource, VideoStatsEvent } from './video-helper.js';

export const MAX_HELD_SIGNALS = 64;
/** Senders whose signals are held before the roster names them (a match has at most three others; the rest is noise). */
export const MAX_HELD_SENDERS = 8;
/** §3 item 4: the top rung, 20 Mbps: the default ceiling. */
export const DEFAULT_MAX_KBPS = 20_000;
/** D10.3.6 (2026-11-07): a peer the helper has not connected this long after it was told falls the match back to the Electron
 *  video, whatever the helper says later (the first 0.2.37 match: the helper's restarts take 10 + 20 + 40 s to exhaust; the
 *  Electron peer connects in about 11 s with one restart). */
export const CONNECT_TIMEOUT_MS = 25_000;
/** The ceiling's range as the Match tab and media.json accept it (kbps). */
export const MIN_MAX_KBPS = 500;
export const MAX_MAX_KBPS = 50_000;
/** I11.5.2 (pup-video.md §4): a PuP picture from a player is logged once per turn, after this long of frames. */
export const PUP_LOG_AFTER_MS = 5_000;
/** I11.5.2: PuP frames from a player that stop for this long start the 5 s over (the stats come once a second). */
const PUP_GAP_MS = 3_000;

/**
 * D10.5: the six rungs (video-helper/src/ladder.h is the one the helper applies; the numbers must agree): a fraction
 * of the source's height (aspect kept, even sizes), a frame rate and a bitrate, ordered the owner's way ("we would
 * sacrifice resolution for smoothness"): full size at 30 fps comes before the smaller size at 60.
 */
export const LADDER: ReadonlyArray<{ scale: number; fps: number; kbps: number }> = [
  { scale: 1, fps: 60, kbps: 20_000 },
  { scale: 1, fps: 30, kbps: 10_000 },
  { scale: 0.75, fps: 60, kbps: 8_000 },
  { scale: 0.75, fps: 30, kbps: 5_000 },
  { scale: 0.5, fps: 60, kbps: 4_000 },
  { scale: 0.5, fps: 30, kbps: 2_000 },
];
/** The design's eye (spectator-video-native.md §3): the ladder shown before this rig's source box is known. */
export const DEFAULT_SOURCE_BOX = { width: 1354, height: 1440 } as const;

const even = (v: number): number => {
  const n = Math.round(v);
  return Math.max(2, n % 2 ? n + 1 : n);
};

/** One rung's geometry for a source box, as the helper computes it (`RungFor`): 677 rounds up to 678. */
export function rungGeometry(rung: number, width: number, height: number): NativeVideoRung {
  const r = Math.min(LADDER.length, Math.max(1, Math.round(rung)));
  const spec = LADDER[r - 1]!;
  return { rung: r, width: width > 0 ? even(width * spec.scale) : 0, height: height > 0 ? even(height * spec.scale) : 0, fps: spec.fps, kbps: spec.kbps };
}

/** The whole ladder for a source box (the design's box when the source has none yet). */
export function ladderFor(width: number, height: number): NativeVideoRung[] {
  const w = width > 0 && height > 0 ? width : DEFAULT_SOURCE_BOX.width;
  const h = width > 0 && height > 0 ? height : DEFAULT_SOURCE_BOX.height;
  return LADDER.map((_, i) => rungGeometry(i + 1, w, h));
}

/** The ceiling as the helper takes it: an integer in [MIN_MAX_KBPS, MAX_MAX_KBPS]; anything else is the default. */
export function clampMaxKbps(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_MAX_KBPS;
  return Math.min(MAX_MAX_KBPS, Math.max(MIN_MAX_KBPS, Math.round(v)));
}

/** A pin as the helper takes it: an integer rung 1..6, or null. */
export function clampPin(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const r = Math.round(v);
  return r >= 1 && r <= LADDER.length ? r : null;
}

/** Mbps with one decimal, for the readouts. */
export const mbps = (kbps: number): string => `${(kbps / 1000).toFixed(1)} Mbps`;

/**
 * D10.5: the Match tab's readout: `Auto (rung 3: 1016x1080 at 60 fps, 7.8 Mbps)` or `Pinned to rung 2: …`, from the
 * rung in force for the peer we send to (the first peer with one) and the sent kbps when sending; the nominal kbps
 * otherwise. `Auto (rung 3 to start)` before the helper said anything.
 */
export function rungReadout(s: Pick<NativeVideoStatus, 'pin' | 'peers' | 'sending' | 'ladder'>): string {
  const mode = s.pin === null ? 'Auto' : `Pinned to rung ${s.pin}`;
  const peers = Object.values(s.peers);
  const inForce = peers.map((p) => p.rung).find((r) => r !== null) ?? null;
  const sent = s.sending ? (peers.map((p) => p.send).find((x) => x && x.width > 0) ?? null) : null;
  if (!inForce) {
    const g = s.ladder[2];
    return `${mode} (rung ${s.pin ?? 3} to start${g && s.pin === null ? `: ${g.width}x${g.height} at ${g.fps} fps` : ''})`;
  }
  const rate = sent ? mbps(sent.kbps) : `up to ${mbps(inForce.kbps)}`;
  const why = inForce.reason.startsWith('down:') ? `, stepped down on ${inForce.reason.slice(5)}` : inForce.reason === 'ceiling' ? ', at the ceiling' : '';
  return `${mode} (rung ${inForce.rung}: ${inForce.width}x${inForce.height} at ${sent ? sent.fps : inForce.fps} fps, ${rate}${why})`;
}

/**
 * D10.5: the headset panel's one line (`setVideoLine`): while sending, the rung in force and what goes out
 * (`video: rung 3 · 1016x1080@60 · 7.8 Mbps · rtt 41 ms`); while a picture arrives, what comes in
 * (`video: in 1016x1080 · 60 fps · 7.8 Mbps`); null when there is nothing to say.
 */
export function headsetVideoLine(s: Pick<NativeVideoStatus, 'helper' | 'sending' | 'peers'> & Partial<Pick<NativeVideoStatus, 'fallback'>>): string | null {
  if (s.helper !== 'ready' || s.fallback) return null;
  const peers = Object.values(s.peers);
  if (s.sending) {
    const r = peers.map((p) => p.rung).find((x) => x !== null) ?? null;
    const sent = peers.map((p) => p.send).find((x) => x && x.width > 0) ?? null;
    if (!r && !sent) return 'video: starting';
    const parts = [r ? `rung ${r.rung}` : null, sent ? `${sent.width}x${sent.height}@${sent.fps}` : r ? `${r.width}x${r.height}@${r.fps}` : null, sent ? mbps(sent.kbps) : null, sent?.rttMs != null ? `rtt ${Math.round(sent.rttMs)} ms` : null];
    return `video: ${parts.filter((x) => x).join(' · ')}`;
  }
  const inbound = peers.map((p) => p.recv).find((x) => x && x.width > 0 && x.fps > 0) ?? null;
  if (!inbound) return null;
  return `video: in ${inbound.width}x${inbound.height} · ${inbound.fps} fps · ${mbps(inbound.kbps)}`;
}

/**
 * I11.12 (2026-11-24): the players the native video reaches directly: its connection to them is up and the selected
 * pair has no relay candidate on either side (`srflx↔srflx`, `host↔host`, a `prflx` one). What the panel page takes
 * through `setVideoDirect`: while the helper holds such a pair, the two routers do let a direct connection through, so
 * the page must not say a TURN relay is needed for the voice to the same player (it said so for forty minutes on
 * 2026-11-24, beside a picture that went straight between the two PCs), and it keeps trying. A pair that is not known
 * yet, a connection the helper gave up on and a relayed one are not in it.
 */
export function videoDirectPeers(s: Pick<NativeVideoStatus, 'helper' | 'peers'>): MatchPlayerId[] {
  if (s.helper !== 'ready') return [];
  return Object.entries(s.peers)
    .filter(([, p]) => (p.ice === 'connected' || p.ice === 'completed') && !p.failed && typeof p.pair === 'string' && p.pair.includes('↔') && !/relay/i.test(p.pair))
    .map(([id]) => id)
    .sort();
}

/** Who makes the offer for a pair: the lexically smaller id (UTF-16 order, the same on every machine). */
export function initiates(localId: MatchPlayerId, remoteId: MatchPlayerId): boolean {
  return isPolite(localId, remoteId);
}

/**
 * The selected candidate pair for the Match tab's connectivity line: the helper sends a string (`"srflx<->host"`) or
 * an object with `local` / `remote` (each a string type or `{type}`); either becomes `local↔remote`. Null when none.
 */
export function pairWords(pair: unknown): string | null {
  // Types only: a string that carried an address would go to the Match tab and the log (`maskAddresses`).
  if (typeof pair === 'string') return pair.trim() ? maskAddresses(pair).replace(/<->|->|-/, '↔') : null;
  if (typeof pair !== 'object' || pair === null) return null;
  const p = pair as { local?: unknown; remote?: unknown };
  const side = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string' ? (v as { type: string }).type : null);
  const l = side(p.local);
  const r = side(p.remote);
  return l && r ? `${l}↔${r}` : null;
}

/** `iceServers()` from media-settings as the helper takes it (`urls` always a list). */
export function helperIceServers(servers: IceServer[]): VideoIceServer[] {
  return servers.map((s) => {
    const out: VideoIceServer = { urls: Array.isArray(s.urls) ? [...s.urls] : [s.urls] };
    if (s.username !== undefined) out.username = s.username;
    if (s.credential !== undefined) out.credential = s.credential;
    return out;
  });
}

/**
 * D10.3.8 (2026-11-07, the second 0.2.38 match): theater's picture source while this rig's sink is the layer's `recv`
 * ring: `ring` (the helper's decoded native frames) or `pipe` (the panel page's CVO2 frames, the Electron video). The
 * owner sat in theater `from the frame ring` while Chuck's native send delivered nothing and the Electron path was
 * decoding his picture 10 frames a second, which the layer drained unseen because the ring was named.
 */
export type { TheaterPath };
/** D10.3.8: in theater with no native frame from the player up for this long, the layer is pointed at the pipe frames. */
export const THEATER_RING_EMPTY_MS = 5_000;
/** D10.3.8: native frames flowing again for this long name the ring again. */
export const THEATER_RING_BACK_MS = 3_000;
export interface TheaterPathState {
  path: TheaterPath;
  /** When the evidence against the current path began (no frames on the ring; frames while on the pipe); null: none. */
  since: number | null;
}
export const THEATER_ON_RING: TheaterPathState = { path: 'ring', since: null };

/**
 * D10.3.8: one step of the theater-path watch, run once a second and at every mesh status. `theater`: the headset is in
 * theater with the ring as the sink; outside it the state is the ring again (each theater episode starts on the ring).
 * `fps`: the native receive from the player up (`peers[up].recv.fps`), null when there are no recv stats for them.
 */
export function theaterPathStep(st: TheaterPathState, i: { theater: boolean; fps: number | null; now: number }): { state: TheaterPathState; switched: boolean } {
  if (!i.theater) return { state: THEATER_ON_RING, switched: false };
  const frames = i.fps !== null && i.fps > 0;
  if (st.path === 'ring') {
    if (frames) return { state: THEATER_ON_RING, switched: false };
    const since = st.since ?? i.now;
    if (i.now - since >= THEATER_RING_EMPTY_MS) return { state: { path: 'pipe', since: null }, switched: true };
    return { state: { path: 'ring', since }, switched: false };
  }
  if (!frames) return { state: { path: 'pipe', since: null }, switched: false };
  const since = st.since ?? i.now;
  if (i.now - since >= THEATER_RING_BACK_MS) return { state: THEATER_ON_RING, switched: true };
  return { state: { path: 'pipe', since }, switched: false };
}

export interface VideoRungs {
  max_kbps: number;
  /** 1..6 pins the rung; null or absent: the helper's controller chooses. */
  pin?: number | null;
}

export interface VideoMeshOptions {
  helper: VideoHelper;
  localId: MatchPlayerId;
  /** The `video` side of `splitSignalling`: what goes out as MEDIA_SIGNAL `{to, channel: 'video', ...}`. */
  sendSignal: (to: MatchPlayerId, signal: MediaSignal) => void;
  log: (line: string) => void;
  /** Tests: the clock behind the connect timeout. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  /** I11.5.2: a player's name for the log (`video: pup from <name> …`); the id when absent. */
  name?: (id: MatchPlayerId) => string;
  /** Tests: the clock behind the PuP log line; default `Date.now`. */
  now?: () => number;
}

export interface VideoMesh {
  /** The roster without this player: a helper peer per id, closed when an id leaves. */
  setPeers(ids: MatchPlayerId[]): void;
  /** A `channel: 'video'` signal from `from`, relayed to the helper's peer for them. */
  onSignal(from: MatchPlayerId, signal: MediaSignal): void;
  /** This rig is the player up: the encoder runs and the video sender is active. */
  setSending(on: boolean): void;
  setSource(source: VideoSource): void;
  setSink(sink: VideoSink): void;
  /** I11.5.2: the window sent on a PuP track, the backglass by default (sent only while `setSending(true)`, by the helper's own rule). */
  setPupSource(source: PupSource, track?: PupTrack): void;
  /** I11.5.2: where that track's frames that arrive go. */
  setPupSink(sink: PupSink, track?: PupTrack): void;
  /** I11.5.2: the turn (the grant) now: a PuP picture from a player is logged once per turn. */
  setTurn(turn: string | null): void;
  /** The ICE servers for every peer made after this (media-settings `iceServers()`), at start and on change. */
  setIce(servers: IceServer[]): void;
  setRungs(rungs: VideoRungs): void;
  status(): NativeVideoStatus;
  onStatus(cb: (s: NativeVideoStatus) => void): () => void;
  /** Close every peer, stop sending, clear the source and sink, stop listening to the helper. */
  close(): void;
}

type PeerView = NativeVideoStatus['peers'][string];

const statsOf = (e: VideoStatsEvent): NativeVideoStats => ({
  fps: num(e.fps),
  kbps: num(e.kbps),
  width: num(e.width),
  height: num(e.height),
  ...(e.rtt_ms !== undefined ? { rttMs: e.rtt_ms } : {}),
  ...(e.loss_pct !== undefined ? { lossPct: e.loss_pct } : {}),
  ...(e.bwe_kbps !== undefined ? { bweKbps: e.bwe_kbps } : {}),
  ...(e.quality_limitation !== undefined ? { qualityLimitation: e.quality_limitation } : {}),
  ...(typeof e.rung === 'number' ? { rung: e.rung } : {}),
  ...(typeof e.ctrl === 'string' ? { ctrl: e.ctrl } : {}),
});
const emptyPeer = (): PeerView => ({ ice: 'new', pair: null, send: null, recv: null, rung: null, failed: false });
const restartWords = (n: unknown): string => (typeof n === 'number' && Number.isFinite(n) ? `${n} restart${n === 1 ? '' : 's'}` : 'restarts exhausted');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const NO_PUP = JSON.stringify({ kind: 'none' });
const TRACKS: readonly PupTrack[] = ['backglass', 'dmd'];
/** The word of a track in the log: `pup` (the backglass, as in 0.3.0's lines) or `dmd`. */
const trackWord = (t: PupTrack): string => (t === 'dmd' ? 'dmd' : 'pup');
/** I11.5.2.5: per track, what is wanted, what the helper was told, what it said, and the log of pictures from players. */
interface TrackState {
  wantSource: PupSource;
  wantSink: PupSink;
  toldSource: string;
  toldSink: string;
  sourceSaid: string | null;
  sinkSaid: string | null;
  runs: Map<MatchPlayerId, { since: number; last: number }>;
  logged: Set<MatchPlayerId>;
}
const freshTrack = (): TrackState => ({ wantSource: { kind: 'none' }, wantSink: { kind: 'none' }, toldSource: NO_PUP, toldSink: NO_PUP, sourceSaid: null, sinkSaid: null, runs: new Map(), logged: new Set() });
const pupWords = (s: PupSource | PupSink): string => {
  if (s.kind === 'wgc') return `wgc (${s.titles.join(', ')}) in a ${s.width}x${s.height} box at ${s.fps} fps`;
  if (s.kind === 'ring') return 'ring';
  if (s.kind === 'window') return `window${s.over ? ` over ${s.over.join(', ')}` : ''}`;
  return 'none';
};
const sourceBox = (s: VideoSource): { width: number; height: number; fps: number } => (s.kind === 'none' ? { width: 0, height: 0, fps: 0 } : { width: s.width, height: s.height, fps: s.fps });

export function createVideoMesh(o: VideoMeshOptions): VideoMesh {
  const { helper, localId } = o;
  // No address in companion.log: these lines carry what the native helper's events say (a pair, a reason).
  const log = (line: string): void => o.log(maskAddresses(line));
  const later = o.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = o.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const now = o.now ?? Date.now;
  const nameOf = (id: MatchPlayerId): string => o.name?.(id) ?? id;
  const listeners = new Set<(s: NativeVideoStatus) => void>();
  /** D10.3.6: one connect timeout per told peer, cleared when it connects or goes. */
  const connectTimers = new Map<MatchPlayerId, unknown>();
  const dropTimer = (id: MatchPlayerId): void => {
    const t = connectTimers.get(id);
    if (t === undefined) return;
    connectTimers.delete(id);
    cancel(t);
  };
  const armTimer = (id: MatchPlayerId): void => {
    dropTimer(id);
    connectTimers.set(id, later(() => {
      connectTimers.delete(id);
      if (closed || fallback || !toldPeers.has(id)) return;
      const v = peerViews.get(id);
      if (v && (v.ice === 'connected' || v.ice === 'completed')) return;
      fallBack(`media: native video has not connected to ${id} in ${CONNECT_TIMEOUT_MS / 1000} s; the Electron video serves this match`);
      emit();
    }, CONNECT_TIMEOUT_MS));
  };
  // ---- wanted ----
  const wantPeers = new Set<MatchPlayerId>();
  let wantSending = false;
  let wantSource: VideoSource = { kind: 'none' };
  let wantSink: VideoSink = { kind: 'none' };
  let wantIce: VideoIceServer[] = [];
  let wantRungs: VideoRungs = { max_kbps: DEFAULT_MAX_KBPS };
  /** I11.5.2 / I11.5.2.5: the backglass and DMD tracks (a fresh helper has no PuP source or sink: `none` is what it was told). */
  const tracks: Record<PupTrack, TrackState> = { backglass: freshTrack(), dmd: freshTrack() };
  // ---- told to the running helper (null: not told since the generation `syncedGeneration` came up) ----
  const toldPeers = new Set<MatchPlayerId>();
  let toldSending: boolean | null = null;
  let toldSource: string | null = null;
  let toldSink: string | null = null;
  let toldIce: string | null = null;
  let toldRungs: string | null = null;
  /** I11.5.2: the helper answered a PuP command with `bad_command` (one from before the PuP track): nothing PuP is said again. */
  let pupUnknown = false;
  let turn: string | null = null;
  /** D10.3.4: the helper generation (`VideoHelperStatus.generation`) the told state belongs to; null: none synced yet. */
  let syncedGeneration: number | null = null;
  // ---- what the helper says ----
  const peerViews = new Map<MatchPlayerId, PeerView>();
  const held = new Map<MatchPlayerId, MediaSignal[]>();
  let sourceState: { state: 'ok' | 'missing' | 'dead'; fpsIn: number; window: string | null } | null = null;
  let helperStatus: VideoHelperStatus = helper.status();
  /** D10.3.6: the Electron video serves the rest of this match (set once; the mesh dies with the match). */
  let fallback = false;
  let closed = false;
  let current: NativeVideoStatus | null = null;

  const computed = (): NativeVideoStatus => ({
    helper: helperStatus.helper,
    reason: helperStatus.reason,
    encoder: helperStatus.encoder,
    decoder: helperStatus.decoder,
    sending: wantSending,
    source: { kind: wantSource.kind, ...sourceBox(wantSource), state: sourceState?.state ?? null, fpsIn: sourceState?.fpsIn ?? null, window: sourceState?.window ?? null },
    sink: wantSink.kind,
    ladder: ladderFor(wantSource.kind === 'none' ? 0 : wantSource.width, wantSource.kind === 'none' ? 0 : wantSource.height),
    maxKbps: wantRungs.max_kbps,
    pin: wantRungs.pin ?? null,
    fallback,
    peers: Object.fromEntries([...wantPeers].map((id) => [id, peerViews.get(id) ?? emptyPeer()])),
  });
  /** D10.3.6: once per match; `why` is the log line (null: the helper said its own). */
  const fallBack = (why: string | null): void => {
    if (fallback) return;
    fallback = true;
    if (why) log(why);
  };
  /** The helper's state died (it is gone, or a new generation came up): nothing is told, its views are gone. */
  const forget = (): void => {
    toldPeers.clear();
    toldSending = null;
    toldSource = null;
    toldSink = null;
    toldIce = null;
    toldRungs = null;
    for (const t of TRACKS) {
      const k = tracks[t];
      k.toldSource = NO_PUP;
      k.toldSink = NO_PUP;
      k.sourceSaid = null;
      k.sinkSaid = null;
      k.runs.clear();
    }
    peerViews.clear();
    sourceState = null;
    for (const id of [...connectTimers.keys()]) dropTimer(id);
  };
  const emit = (): void => {
    const s = computed();
    if (current && JSON.stringify(s) === JSON.stringify(current)) return;
    current = s;
    for (const l of [...listeners]) l(s);
  };

  const signalToHelper = (from: MatchPlayerId, s: MediaSignal): void => {
    const kind = s.kind as VideoSignalKind;
    helper.send({ cmd: 'signal', id: from, kind, ...(s.sdp !== undefined ? { sdp: s.sdp } : {}), ...(s.candidate ? { candidate: { ...s.candidate } } : {}) });
  };

  /** The difference between what the helper was told and what is wanted, in the order the helper needs it. */
  const sync = (): void => {
    if (helperStatus.helper !== 'ready') return;
    const ice = JSON.stringify(wantIce);
    if (ice !== toldIce && helper.send({ cmd: 'ice', servers: wantIce })) toldIce = ice;
    const src = JSON.stringify(wantSource);
    if (src !== toldSource && helper.send({ cmd: 'source', ...wantSource })) toldSource = src;
    const sink = JSON.stringify(wantSink);
    if (sink !== toldSink && helper.send({ cmd: 'sink', ...wantSink })) toldSink = sink;
    if (!pupUnknown) {
      for (const t of TRACKS) {
        const k = tracks[t];
        const tag = t === 'dmd' ? { track: t } : {};
        const src = JSON.stringify(k.wantSource);
        if (src !== k.toldSource && helper.send({ cmd: 'pupsource', ...tag, ...k.wantSource })) k.toldSource = src;
        const snk = JSON.stringify(k.wantSink);
        if (snk !== k.toldSink && helper.send({ cmd: 'pupsink', ...tag, ...k.wantSink })) k.toldSink = snk;
      }
    }
    const rungs = JSON.stringify(wantRungs);
    if (rungs !== toldRungs && helper.send({ cmd: 'rungs', max_kbps: wantRungs.max_kbps, ...(wantRungs.pin !== undefined ? { pin: wantRungs.pin } : {}) })) toldRungs = rungs;
    if (wantSending !== toldSending && helper.send({ cmd: 'send', on: wantSending })) toldSending = wantSending;
    for (const id of [...toldPeers]) {
      if (wantPeers.has(id)) continue;
      helper.send({ cmd: 'close', id });
      toldPeers.delete(id);
      dropTimer(id);
      peerViews.delete(id);
      held.delete(id);
    }
    for (const id of wantPeers) {
      if (toldPeers.has(id)) continue;
      const initiator = initiates(localId, id);
      if (!helper.send({ cmd: 'peer', id, initiator })) continue;
      toldPeers.add(id);
      armTimer(id);
      log(`video: peer ${id}: ${initiator ? 'offering' : 'waiting for their offer'}`);
      for (const s of held.get(id) ?? []) signalToHelper(id, s);
      held.delete(id);
    }
  };

  /**
   * D10.3.4: a helper seen ready, from its status or its `ready` event (the status is current at both): a generation
   * not synced yet (the first, or a restart) knows nothing and is told it all; one synced already is a no-op.
   */
  const onReady = (): void => {
    helperStatus = helper.status();
    if (helperStatus.helper !== 'ready' || helperStatus.generation === syncedGeneration) return;
    forget();
    syncedGeneration = helperStatus.generation;
    sync();
  };

  const onEvent = (e: VideoHelperEvent): void => {
    switch (e.event) {
      case 'ready':
        onReady();
        break;
      case 'signal': {
        if (typeof e.id !== 'string' || !wantPeers.has(e.id)) return;
        if (e.kind !== 'offer' && e.kind !== 'answer' && e.kind !== 'ice') return;
        const out: MediaSignal = { kind: e.kind };
        if (typeof e.sdp === 'string') out.sdp = e.sdp;
        if (e.candidate && typeof e.candidate.candidate === 'string') out.candidate = { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid ?? null, sdpMLineIndex: e.candidate.sdpMLineIndex ?? null };
        o.sendSignal(e.id, out);
        return;
      }
      case 'peer': {
        if (typeof e.id !== 'string' || !toldPeers.has(e.id)) return;
        const was = peerViews.get(e.id);
        const pair = e.pair === undefined ? (was?.pair ?? null) : pairWords(e.pair);
        const ice = typeof e.ice === 'string' ? e.ice : 'new';
        // D10.3.6: `failed` with the helper's restarts exhausted is final for this peer; a connection later clears the mark.
        const gaveUp = ice === 'failed' && e.restarts_exhausted === true;
        const failed = gaveUp || ((was?.failed ?? false) && ice !== 'connected' && ice !== 'completed');
        peerViews.set(e.id, { ...(was ?? emptyPeer()), ice, pair, failed });
        if (ice === 'connected' || ice === 'completed') dropTimer(e.id);
        const after = (ice === 'connected' || ice === 'completed') && typeof e.restarts === 'number' && e.restarts > 0 ? ` after ${restartWords(e.restarts)}` : '';
        if (was?.ice !== ice || was?.pair !== pair) log(`video: peer ${e.id}: ice ${ice}${pair ? ` (${pair})` : ''}${after}`);
        if (gaveUp) fallBack(`media: native video failed to connect (peer ${e.id}, ${restartWords(e.restarts)}); the Electron video serves this match`);
        break;
      }
      case 'stats': {
        if (typeof e.id !== 'string' || !toldPeers.has(e.id)) return;
        const was = peerViews.get(e.id) ?? emptyPeer();
        peerViews.set(e.id, { ...was, [e.dir === 'recv' ? 'recv' : 'send']: statsOf(e) });
        notePupStats(e.id, 'backglass', e.pup);
        notePupStats(e.id, 'dmd', e.dmd);
        break;
      }
      case 'pupsource': {
        // I11.5.2 (§4): one line per change of what is captured (the helper says it once a second while set).
        const state = e.state === 'ok' || e.state === 'missing' || e.state === 'none' ? e.state : 'ok';
        const win = state === 'ok' && typeof e.window === 'string' && e.window ? ` ${e.window}` : '';
        const box = state === 'ok' && num(e.width) > 0 && num(e.height) > 0 ? ` ${num(e.width)}x${num(e.height)}` : '';
        const k = tracks[e.track === 'dmd' ? 'dmd' : 'backglass'];
        const line = `video: ${trackWord(e.track === 'dmd' ? 'dmd' : 'backglass')} source ${state}${win}${box}`;
        if (line !== k.sourceSaid) log(line);
        k.sourceSaid = line;
        return;
      }
      case 'pupsink': {
        const state = e.state === 'open' || e.state === 'closed' || e.state === 'hidden' ? e.state : 'open';
        const k = tracks[e.track === 'dmd' ? 'dmd' : 'backglass'];
        const line = `video: ${trackWord(e.track === 'dmd' ? 'dmd' : 'backglass')} sink ${typeof e.kind === 'string' ? e.kind : '?'} ${state}`;
        if (line !== k.sinkSaid) log(line);
        k.sinkSaid = line;
        return;
      }
      case 'error': {
        // I11.5.2: a helper from before the PuP track answers `unknown cmd pupsource` / `pupsink`; the manager has
        // logged the error itself. Said once; nothing PuP is sent to it again in this match.
        if (pupUnknown || e.code !== 'bad_command' || typeof e.text !== 'string' || !/\bpup(source|sink)\b/.test(e.text)) return;
        pupUnknown = true;
        log('video: this video helper does not know the PuP track (a build from before it): no backglass, PuP or DMD picture is sent or shown in this match; the main video is unchanged');
        return;
      }
      case 'rung': {
        // D10.5: the rung the helper applies to the frames sent to that peer (the controller's, the pin's or the ceiling's).
        if (typeof e.id !== 'string' || !toldPeers.has(e.id)) return;
        const was = peerViews.get(e.id) ?? emptyPeer();
        const rung: NativeVideoRungState = { rung: num(e.rung), width: num(e.width), height: num(e.height), fps: num(e.fps), kbps: num(e.kbps), reason: typeof e.reason === 'string' ? e.reason : '' };
        peerViews.set(e.id, { ...was, rung });
        log(`video: peer ${e.id}: rung ${rung.rung} (${rung.width}x${rung.height} at ${rung.fps} fps, ${mbps(rung.kbps)}): ${rung.reason}`);
        break;
      }
      case 'source': {
        const state = e.state === 'ok' || e.state === 'missing' || e.state === 'dead' ? e.state : 'ok';
        const next = { state, fpsIn: num(e.fps_in), window: typeof e.window === 'string' && e.window ? e.window : null };
        // D10.6: a wgc source names the window it captures; its `missing` means no VPX window to capture (yet, or any more).
        const why = state === 'ok' ? (next.window ? ` (${next.window})` : '') : e.kind === 'wgc' ? ' (no VPX window to capture)' : ' (the ring is not being filled)';
        if (sourceState?.state !== next.state || sourceState.window !== next.window) log(`video: source ${e.kind}: ${state}${why}`);
        sourceState = next;
        break;
      }
      default:
        return;
    }
    emit();
  };

  /**
   * I11.5.2 (§4, §7): `video: pup from <name> <w>x<h> <fps> fps <kbps> kbps` (the backglass; `video: dmd from …` the
   * DMD), once per turn per player and track, after `PUP_LOG_AFTER_MS` of that track's frames from them (a gap of
   * `PUP_GAP_MS`, or a second with none, starts that over).
   */
  const notePupStats = (id: MatchPlayerId, track: PupTrack, p: VideoStatsEvent['pup']): void => {
    if (!p || typeof p !== 'object' || p.dir !== 'recv') return;
    const k = tracks[track];
    const t = now();
    if (!(num(p.fps) > 0)) {
      k.runs.delete(id);
      return;
    }
    const run = k.runs.get(id);
    const cur = run && t - run.last <= PUP_GAP_MS ? { since: run.since, last: t } : { since: t, last: t };
    k.runs.set(id, cur);
    if (k.logged.has(id) || t - cur.since < PUP_LOG_AFTER_MS) return;
    k.logged.add(id);
    log(`video: ${trackWord(track)} from ${nameOf(id)} ${num(p.width)}x${num(p.height)} ${num(p.fps)} fps ${num(p.kbps)} kbps`);
  };

  const offEvent = helper.onEvent(onEvent);
  const offStatus = helper.onStatus((s) => {
    helperStatus = s;
    if (s.helper === 'ready') onReady();
    else {
      // The helper is gone (or going): its peers are gone with it; the next generation is told it all again.
      forget();
      // D10.3.6: gone for good (the helper logged why): the Electron video serves the rest of the match.
      if (s.helper === 'unavailable') fallBack(null);
    }
    emit();
  });
  // A helper that is ready already (a second match in one run, or one that came up before the mesh): told the whole
  // (empty) state now, once for its generation (its `ready` event, if it still follows, is a no-op); the match host's
  // own settings follow as single commands. One that is unavailable: the Electron video serves this match.
  onReady();
  if (helperStatus.helper === 'unavailable') fallBack(null);

  return {
    setPeers(ids) {
      const next = new Set(ids.filter((id) => id !== localId));
      let changed = false;
      for (const id of [...wantPeers]) {
        if (next.has(id)) continue;
        wantPeers.delete(id);
        held.delete(id);
        changed = true;
      }
      for (const id of next) {
        if (wantPeers.has(id)) continue;
        wantPeers.add(id);
        changed = true;
      }
      if (!changed) return;
      sync();
      emit();
    },
    onSignal(from, signal) {
      if (closed || from === localId) return;
      if (signal.kind !== 'offer' && signal.kind !== 'answer' && signal.kind !== 'ice') return;
      if (wantPeers.has(from) && toldPeers.has(from) && helperStatus.helper === 'ready') {
        signalToHelper(from, signal);
        return;
      }
      const q = held.get(from);
      if (!q && held.size >= MAX_HELD_SENDERS) return;
      const list = q ?? [];
      if (list.length < MAX_HELD_SIGNALS) list.push(signal);
      held.set(from, list);
    },
    setSending(on) {
      if (wantSending === on) return;
      wantSending = on;
      sync();
      emit();
    },
    setSource(source) {
      if (JSON.stringify(source) === JSON.stringify(wantSource)) return;
      wantSource = source;
      sourceState = null;
      log(`video: source ${source.kind === 'none' ? 'none' : source.kind === 'wgc' ? `wgc "${source.title}" (pid ${source.pid}) in a ${source.width}x${source.height} box at ${source.fps} fps` : `${source.kind} ${source.width}x${source.height} at ${source.fps} fps`}`);
      sync();
      emit();
    },
    setSink(sink) {
      if (JSON.stringify(sink) === JSON.stringify(wantSink)) return;
      wantSink = sink;
      log(`video: sink ${sink.kind}`);
      sync();
      emit();
    },
    setPupSource(source, track = 'backglass') {
      const k = tracks[track];
      if (JSON.stringify(source) === JSON.stringify(k.wantSource)) return;
      k.wantSource = source.kind === 'wgc' ? { ...source, titles: [...source.titles] } : { kind: 'none' };
      if (!pupUnknown) log(`video: ${trackWord(track)} source wanted: ${pupWords(source)}`);
      sync();
    },
    setPupSink(sink, track = 'backglass') {
      const k = tracks[track];
      if (JSON.stringify(sink) === JSON.stringify(k.wantSink)) return;
      k.wantSink = sink;
      if (!pupUnknown) log(`video: ${trackWord(track)} sink ${pupWords(sink)}`);
      sync();
    },
    setTurn(next) {
      if (next === turn) return;
      turn = next;
      for (const t of TRACKS) {
        tracks[t].logged.clear();
        tracks[t].runs.clear();
      }
    },
    setIce(servers) {
      const next = helperIceServers(servers);
      if (JSON.stringify(next) === JSON.stringify(wantIce)) return;
      wantIce = next;
      sync();
    },
    setRungs(rungs) {
      const pin = clampPin(rungs.pin);
      const next: VideoRungs = { max_kbps: clampMaxKbps(rungs.max_kbps), ...(pin !== null ? { pin } : {}) };
      if (JSON.stringify(next) === JSON.stringify(wantRungs)) return;
      wantRungs = next;
      log(`video: rungs: ceiling ${next.max_kbps} kbps, ${pin !== null ? `pinned to rung ${pin}` : 'auto'}`);
      sync();
      emit();
    },
    status: () => current ?? (current = computed()),
    onStatus(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    close() {
      if (closed) return;
      wantPeers.clear();
      held.clear();
      wantSending = false;
      wantSource = { kind: 'none' };
      wantSink = { kind: 'none' };
      for (const t of TRACKS) {
        tracks[t].wantSource = { kind: 'none' };
        tracks[t].wantSink = { kind: 'none' };
      }
      sync();
      closed = true;
      for (const id of [...connectTimers.keys()]) dropTimer(id);
      offEvent();
      offStatus();
      emit();
      listeners.clear();
    },
  };
}
