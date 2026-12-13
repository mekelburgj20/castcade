/**
 * Ghost match in the app (ADR 0016, docs/design/ghost-match.md §3, §5; WORK A19.6): `main/ghost-host.ts` with the
 * real match host (Electron stubbed: the cue window only), the real state stream shell on a loopback control port
 * with a scripted control client for the Castcade VPX build, and fakes for what is outside this process: the replay
 * (`FakeReplay` on a clock the test moves), the recorder (it answers every boundary), the panel page, the video
 * helper, the tunnel, the dialogs. A rig the test drives stands for the table (`gameStart`, `ball`, `gameEnd`).
 *
 * Play a ghost: the package is built here from the recorded fixture, opened, started; the ghost takes its place;
 * the challenger and the ghost alternate to the result. Pinned on the way: no voice, video or tunnel connection is
 * ever asked for towards the ghost; no status (the ghost's or the match's) and no log line holds a score of the ghost
 * before its turn replayed it; Skip; the headset's view (nothing over the table in 3D, the scoreboard when the ghost's
 * table cannot be shown); a second real member is refused; the table cannot be changed; closing gives everything
 * back; the restart record never holds a ghost lobby.
 *
 * Record a ghost: armed, a game, its turns, the pending folder, Save, and the package read back; each refusal.
 *
 * Sound (WORK A19.5): a fake of the panel page's recorders and player (`soundPage`: every take answers at once, with
 * a wall clock the test sets, and hands over two pieces of each file). Recording: a file per turn and track with its
 * offset, the tap held on and nothing muted, a turn that was never finished, a track that fails, a PC that cannot
 * record, the voice left out at Save. Playing: each recorded turn's files handed to the page where the turn's clock
 * stands, stopped at the turn's end and at Skip, and this PC's own table muted while the ghost is up.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GhostRecorderLike } from '../ghost/ghost-recording.js';
import type { GhostManifestDraft } from '../ghost/package.js';
import type { RecorderResult } from '../ghost/recorder-io.js';
import type { GhostTurn } from '../ghost/types.js';
import type { GhostPlayOrder, GhostRecordEvent, GhostSoundKind, GhostSoundPort } from '../media/ghost-sound.js';
import type { PanelMenu, TableAudioFlags } from '../media/match-media-types.js';
import type { GhostHostOptions, GhostReplayLike } from './ghost-host.js';
import type { Stream3dHost } from './stream3d-host.js';
import type { ScriptedFork as Fork } from './stream3d.test-support.js';

vi.mock('electron', () => {
  class BrowserWindow {
    webContents = { once: (_e: string, cb: () => void) => cb(), send: () => undefined };
    isDestroyed(): boolean {
      return false;
    }
    loadFile(): Promise<void> {
      return Promise.resolve();
    }
    destroy(): void {}
  }
  return { BrowserWindow, ipcMain: { on: () => undefined } };
});

const { createMatchHost, radioView, LOCAL_LOBBY_TABLE_FIXED } = await import('./match-host.js');
const { matchSignalling, parseMatchIdentity } = await import('./match-setup.js');
const { RESUME_FILE } = await import('./match-resume.js');
const { createStream3dHost } = await import('./stream3d-host.js');
const { ScriptedFork, TunnelHub, until } = await import('./stream3d.test-support.js');
const { createGhostHost, findGhostTable, ghostFileName, recordedBallLine, soundNote, NO_BALL_ENDS, NO_BUILD_TO_RECORD, NO_SOUND_HERE, NO_TABLE_SOUND, NO_VOICE_RECORDED, NOT_ALONE, RECORDING_FILE } = await import('./ghost-host.js');
const { GAME_NAME, bytesMember, packageBytes, readPackage } = await import('../ghost/package.js');
const { FakeReplay } = await import('../ghost/fake-replay.test-support.js');
const { ghostPlayerId } = await import('../ghost/ghost-player.js');
const { ManualClock } = await import('../match/clock.js');
const { ClientMatch } = await import('../match/client.js');
const { generateKeys } = await import('../match/keys.js');
const { MemoryBus } = await import('../match/transport.js');

type MatchHost = ReturnType<typeof createMatchHost>;
type Opts = Parameters<typeof createMatchHost>[0];
type WitnessHost = Opts['witness'];
type Logger = Opts['log'];
type WStatus = ReturnType<WitnessHost['status']>;
type Listener = Parameters<WitnessHost['onEvent']>[0];
type Feed = Parameters<Listener>[0];
type GhostHost = ReturnType<typeof createGhostHost>;

const VPX = String.raw`C:\vpx\VPinballX_GL64.exe`;
const FORK = String.raw`C:\vpx\VPinballX_GL64_castcade.exe`;
const SHA = 'ab'.repeat(32);
/** What `ScriptedFork.hello` says of its table and build by default. */
const STREAM = { protocol: 1, partCount: 617, hash: '9f3a61c2d4e5b701', build: '10.8.0.2078.castcade' };
const REPLAY_PORT = 50_777;
const VPX_PID = 4242;
const FIXTURE = fileURLToPath(new URL('../../../fixtures/ghost/nudge-test.castrec', import.meta.url));
const GHOST_UUID = '6f1c2c1e-8f0a-4a57-9f0e-2a4f6f0f3c11';
const GHOST = ghostPlayerId(GHOST_UUID);

/** The recorded game: two balls. Its scores are numbers nothing else in a test produces. */
const TURNS: GhostTurn[] = [
  { ballNumber: 1, shootAgain: false, finalScore: 7_111_117, startUs: 21, endUs: 1_000_021, scores: [[0, 0], [400, 7_111_117]] },
  { ballNumber: 2, shootAgain: false, finalScore: 9_345_679, startUs: 1_000_021, endUs: 2_000_021, scores: [[0, 7_111_117], [300, 9_345_679]] },
];
const GHOST_SCORES = ['7111117', '9345679'];
const holds = (x: unknown, score: string): boolean => JSON.stringify(x).includes(score);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const dirs: string[] = [];
const hosts: MatchHost[] = [];
const ghosts: GhostHost[] = [];
const streams: Stream3dHost[] = [];
const forks: Fork[] = [];
afterEach(async () => {
  for (const f of forks.splice(0)) f.close();
  for (const g of ghosts.splice(0)) await g.stop();
  for (const h of hosts.splice(0)) await h.stop();
  for (const s of streams.splice(0)) await s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A rig: VPX with a table open and the hook journaling; the test is the player. */
function rig(o: { ballEnds?: boolean } = {}) {
  const eventCbs = new Set<Listener>();
  let inGame = false;
  const say = (ev: Feed): void => {
    if (ev.kind === 'game_start') inGame = true;
    else if (ev.kind === 'game_end' || ev.kind === 'game_abandoned') inGame = false;
    for (const cb of [...eventCbs]) cb(ev, { backlog: false, mark: { path: '/journal/table.jsonl', session: 's1', loaded: 50, offset: 100 } });
  };
  const status = (): WStatus =>
    ({
      paired: false,
      currentTable: 'Test Table',
      currentIdentity: { sha256: SHA, tableInfo: null, filePath: String.raw`C:\tables\Test Table.vpx`, vpsGame: { id: 'vpsTEST', name: 'Test Table', manufacturer: null, year: null } },
      currentAttestation: null,
      captureMode: 'live',
      note: null,
      ...(o.ballEnds === false ? { ballEnds: false, ballEndsNote: 'this machine does not say when a ball ends' } : {}),
    }) as unknown as WStatus;
  const w = {
    status,
    sampleVr: async () => null,
    liveGame: () => ({ table: 'Test Table', inGame, scores: [], player: null, ball: null }),
    onEvent: (cb: Listener) => (eventCbs.add(cb), () => eventCbs.delete(cb)),
    onStatus: () => () => undefined,
    journalMark: () => null,
    // The VPX the table sound is muted and tapped on.
    vpxPid: () => VPX_PID,
  } as unknown as WitnessHost;
  return {
    w,
    gameStart: (players = 1) => say({ kind: 'game_start', t: 0, players } as Feed),
    ball(ball: number, score: number) {
      say({ kind: 'current_scores', t: 0, scores: [score], player: 1, ball } as Feed);
      say({ kind: 'ball_end', t: 0, player: 1, ball, extraBalls: 0 } as Feed);
      say({ kind: 'current_scores', t: 0, scores: [score], player: 1, ball } as Feed);
    },
    gameEnd: (score: number) => say({ kind: 'game_end', t: 0, scores: [score], players: 1 } as Feed),
    inGame: () => inGame,
  };
}

/** The panel page, recording the voice peers it was told to open and close. */
function page() {
  const voice: string[] = [];
  /** The in-game menu as the page was told to draw it; null: no menu. */
  const menus: Array<PanelMenu | null> = [];
  /** What the page was told of the table sound: send, hear, and record for a ghost. */
  const tableFlags: TableAudioFlags[] = [];
  let attached = false;
  let vr = false;
  const source = { onFrame: () => () => undefined };
  const media = {
    setTableAudio: (f: TableAudioFlags) => void tableFlags.push({ ...f }),
    setMenu: (m: PanelMenu | null) => void menus.push(m),
    async attach() {
      attached = true;
    },
    addPeer: (p: string) => void voice.push(`addPeer ${p}`),
    removePeer: (p: string) => void voice.push(`removePeer ${p}`),
    setSending: () => undefined,
    setPanelState: () => undefined,
    setMuted: () => undefined,
    status: () => ({ attached, sending: false, peers: {}, mic: 'open', captureSource: null, lastError: null }),
    onStatus: () => () => undefined,
    frames: () => (attached && vr ? source : null),
    showPanel: () => undefined,
    async detach() {
      attached = false;
    },
    async setVr(r: { headsetPanel: boolean }) {
      vr = r.headsetPanel;
    },
  };
  return { media: media as unknown as NonNullable<Opts['media']>, voice, tableFlags, menus };
}

/** The table-sound helper, recording what it was told to mute and to tap. */
function tableSound() {
  const applied: Array<{ mutePid: number | null; tapPid: number | null }> = [];
  const helper = {
    start: () => undefined,
    apply: (w: { mutePid: number | null; tapPid: number | null }) => void applied.push({ ...w }),
    level: () => undefined,
    unlevel: () => undefined,
    status: () => ({ helper: 'ready', reason: null }),
    onStatus: () => () => undefined,
    onFrame: () => () => undefined,
    stop: async () => undefined,
  };
  return { helper: helper as unknown as NonNullable<Opts['tableAudio']>, applied };
}

/**
 * The panel page's recorders and player for a ghost's sound (`GhostSoundPort`). A take answers at once: its table
 * recorder started at `wall.now`, its voice recorder 3 ms later. Each file is handed over in two pieces: one at the
 * take's start, one when the take ends (a moment after the stop, as the page's last piece), then the file's end.
 */
function soundPage(o: { can?: boolean | null; tableFails?: number[]; voiceFails?: number[]; voiceEndsWith?: string } = {}) {
  const cbs = new Set<(e: GhostRecordEvent) => void>();
  const takes: Array<{ take: number; voice: boolean }> = [];
  const plays: GhostPlayOrder[] = [];
  const wall = { now: 1_800_000_000_000 };
  let stops = 0;
  let stopPlays = 0;
  let running: { take: number; kinds: GhostSoundKind[] } | null = null;
  const say = (e: GhostRecordEvent): void => {
    for (const cb of [...cbs]) cb(e);
  };
  const end = (): void => {
    const r = running;
    running = null;
    if (!r) return;
    queueMicrotask(() => {
      for (const kind of r.kinds) {
        say({ type: 'data', take: r.take, kind, bytes: Buffer.from(`its end.`) });
        say({ type: 'end', take: r.take, kind, error: kind === 'voice' ? (o.voiceEndsWith ?? null) : null });
      }
    });
  };
  const port: GhostSoundPort = {
    canRecord: () => (o.can === undefined ? true : o.can),
    recordStart(a) {
      end();
      const n = takes.length;
      takes.push({ ...a });
      const table = o.tableFails?.includes(n) ? null : wall.now;
      const voice = a.voice && !o.voiceFails?.includes(n) ? wall.now + 3 : null;
      const kinds: GhostSoundKind[] = [...(table !== null ? (['table'] as const) : []), ...(voice !== null ? (['voice'] as const) : [])];
      running = { take: a.take, kinds };
      for (const kind of kinds) say({ type: 'data', take: a.take, kind, bytes: Buffer.from(`${kind} of turn ${n + 1}: its start, `) });
      return Promise.resolve({ take: a.take, table, voice, error: table === null ? 'the table sound player did not start' : null });
    },
    recordStop() {
      stops++;
      end();
    },
    onRecord: (cb) => (cbs.add(cb), () => void cbs.delete(cb)),
    play: (order) => void plays.push(order),
    stopPlay: () => void stopPlays++,
  };
  return { port, takes, plays, wall, listeners: () => cbs.size, stops: () => stops, stopPlays: () => stopPlays };
}
type SoundPage = ReturnType<typeof soundPage>;

/** The OpenXR layer as the match host sees it: the modes it was given are what the headset shows. */
function headset() {
  const modes: string[] = [];
  let state: 'stopped' | 'showing' = 'stopped';
  const layer = {
    async start() {
      state = 'showing';
      return { state, reason: null };
    },
    async stop() {
      state = 'stopped';
    },
    status: () => ({ state, reason: null }),
    onStatus: () => () => undefined,
    setMode: (m: string) => void modes.push(m),
  };
  return { layer: layer as unknown as NonNullable<Opts['vrLayer']>, modes };
}

/** The video helper, recording whether it was started and every command. */
function videoHelper() {
  const sent: Array<Record<string, unknown>> = [];
  let starts = 0;
  const helper = {
    start: () => void starts++,
    stop: async () => undefined,
    send(cmd: Record<string, unknown>) {
      sent.push(cmd);
      return true;
    },
    onEvent: () => () => undefined,
    status: () => ({ helper: 'ready' as const, reason: null, version: '1', encoder: 'h264_nvenc', decoder: 'nvdec', generation: 1 }),
    onStatus: () => () => undefined,
  };
  return { helper: helper as unknown as NonNullable<Opts['nativeVideo']>['helper'], sent, starts: () => starts };
}

/** A recorder that is started at once, answers every turn boundary a second of stream apart, and writes the fixture as its file. */
function recorderFactory(wall: () => number = Date.now) {
  const made: Array<{ port: number; partCount: number; hash: string; tableFile: string; file: string; stops: number }> = [];
  const make: NonNullable<GhostHostOptions['recorder']> = (o) => {
    const mine = { port: o.port, partCount: o.partCount, hash: o.hash, tableFile: o.tableFile, file: o.file, stops: 0 };
    made.push(mine);
    mkdirSync(dirname(o.file), { recursive: true });
    copyFileSync(FIXTURE, o.file);
    // (With a sound page: the first picture is in the file 40 ms after the recorder was made.)
    const wallMs = wall() + (wall === Date.now ? 0 : 40);
    let boundaries = 0;
    let ended: RecorderResult | null = null;
    const endedCbs = new Set<(r: RecorderResult) => void>();
    const recorder: GhostRecorderLike = {
      started: Promise.resolve({ firstChunkWallMs: wallMs, usedArrivalTime: false, build: STREAM.build }),
      turnBoundary: () => Promise.resolve({ startUs: ++boundaries * 1_000_000 }),
      stop() {
        mine.stops++;
        if (!ended) {
          ended = { how: 'stopped', reason: null, bytes: 299_890, chunks: 551, frames: 549, durationUs: (boundaries + 1) * 1_000_000, maxGapUs: 7000, maxArrivalGapMs: 7, heldBytes: 0, turns: [], repairs: 0, connectionsLost: 0, lostFrames: 0, timesHeld: 0, usedArrivalTime: false, firstChunkWallMs: wallMs } as RecorderResult;
          for (const cb of [...endedCbs]) cb(ended);
        }
        return Promise.resolve(ended);
      },
      onProblem: () => () => undefined,
      onEnded: (cb) => (endedCbs.add(cb), () => void endedCbs.delete(cb)),
    };
    return recorder;
  };
  return { make, made };
}

interface SeatOptions {
  /** A headset on Virtual Desktop's OpenXR runtime, or a desktop PC (the default). */
  vr?: boolean;
  ballEnds?: boolean;
  /** The panel page's recorders and player for a ghost's sound; absent: no sound, as before A19.5. */
  sound?: SoundPage;
  /** "Record my voice too" as this PC has it. */
  voice?: boolean;
  /** Extra options for the ghost host. */
  ghost?: Partial<GhostHostOptions>;
}

/** A Castcade on a rig, with its ghost host. The lobby's start counts down 20 ms (5 s in the app). */
function seat(name: string, o: SeatOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), `castcade-ghost-${name}-`));
  dirs.push(dir);
  const lines: string[] = [];
  const push = (l: string): void => void lines.push(l);
  const log = { info: push, warn: push, error: push, debug: push, file: '' } as unknown as Logger;
  const r = rig({ ballEnds: o.ballEnds });
  const hub = new TunnelHub();
  const saved: { text: string | null } = { text: null };
  let port = 53_000 + Math.floor(Math.random() * 500) * 10;
  const stream3d = createStream3dHost({
    log: { info: push, warn: push },
    logsDir: join(dir, 'logs'),
    pageDir: dir,
    vpxExe: () => VPX,
    exists: async (p) => p === VPX || p === FORK,
    iceServers: () => [],
    tunnel: (opts) => hub.make(opts),
    freePort: async () => ++port,
    ports: { read: () => saved.text, write: (text) => void (saved.text = text) },
  });
  streams.push(stream3d);
  const p = page();
  const hs = headset();
  const video = videoHelper();
  const audio = tableSound();
  const voiceSetting = { on: o.voice === true };
  const keys = new Map<string, () => void>();
  const mh = createMatchHost({
    file: join(dir, 'match.json'),
    keysFile: join(dir, 'match-keys.json'),
    witness: r.w,
    // The name this PC has in a lobby when none was ever typed.
    device: () => ({ deviceId: `dev-${name}`, deviceLabel: name === 'friend' ? 'Friend' : 'Owner' }),
    appVersion: '0.2.55',
    disconnectGraceMs: 0,
    log,
    publicIp: () => Promise.resolve('127.0.0.1'),
    lockFile: join(dir, 'lock', 'turn.lock'),
    listenAddress: '127.0.0.1',
    ephemeralPort: true,
    lobby: { countdownMs: 20 },
    openPort: null,
    media: p.media,
    tableAudio: audio.helper,
    // The global keys of the in-game menu, as the test presses them.
    shortcuts: { register: (acc: string, cb: () => void) => (keys.set(acc, cb), true), unregister: (acc: string) => void keys.delete(acc) },
    ...(o.vr ? { vrLayer: hs.layer } : {}),
    rig: async () => (o.vr ? { rig: 'vr_headset' as const, reason: 'test', runtime: 'virtual-desktop' as const } : { rig: 'pc' as const, reason: 'test', runtime: null }),
    signalling: (role, id) => matchSignalling(role, id),
    stream3d,
    nativeVideo: { helper: video.helper, sendRing: `send-${name}`, recvRing: `recv-${name}` },
  });
  hosts.push(mh);

  // What the ghost host says to the match host and to the stream about the members inside this process.
  const localMembers: string[][] = [];
  const localPeers: Array<[string, number | null]> = [];
  const clock = new ManualClock();
  const fake = new FakeReplay(clock, TURNS);
  let replayClosed = 0;
  let replaysMade = 0;
  /** `started`: called when the replay has started a turn, before anybody who waited for it goes on. */
  const hooks: { started: ((index: number) => void) | null } = { started: null };
  const replay: GhostReplayLike = {
    prepare: () => Promise.resolve({ port: REPLAY_PORT, turns: TURNS.map((t) => ({ startUs: t.startUs, endUs: t.endUs })), info: { protocol: 1, partCount: STREAM.partCount, hash: STREAM.hash, tableFile: 'Test Table.vpx', build: STREAM.build }, durationUs: 2_000_021, problem: null }),
    startTurn: (i) => fake.startTurn(i).then(() => hooks.started?.(i)),
    positionMs: () => fake.positionMs(),
    onTurnEnded: (cb) => fake.onTurnEnded(cb),
    skip: () => fake.skip(),
    close: () => fake.close(),
    closed: () => {
      replayClosed++;
      fake.close();
      return Promise.resolve();
    },
  };
  const bus = new MemoryBus();
  const sound = o.sound;
  const rec = recorderFactory(sound ? () => sound.wall.now : Date.now);
  const dialog = { open: null as string | null, save: null as string | null, saveAsked: [] as string[] };
  const pendingDir = join(dir, 'ghosts', 'pending');
  const ghostOptions = (): GhostHostOptions => ({
    match: {
      ...mh,
      setLocalMembers: (ids) => {
        localMembers.push([...ids]);
        mh.setLocalMembers(ids);
      },
    },
    stream3d: {
      forkFacts: () => stream3d.forkFacts(),
      setLocalPeer: (id, peer) => {
        localPeers.push([id, peer ? peer.port : null]);
        stream3d.setLocalPeer(id, peer);
      },
    },
    witness: r.w,
    identity: () => {
      const id = parseMatchIdentity(existsSync(join(dir, 'match-keys.json')) ? readFileSync(join(dir, 'match-keys.json'), 'utf8') : null);
      return id ? { displayName: 'Owner', keys: id.keys } : null;
    },
    pendingDir,
    dialogs: {
      openGhost: async () => dialog.open,
      saveGhost: async (defaultName) => {
        dialog.saveAsked.push(defaultName);
        return dialog.save;
      },
    },
    tables: async () => [{ tableId: 'Test Table', vpxPath: String.raw`C:\tables\Test Table.vpx`, infoName: null, rom: 'tt_10', sha256: SHA, imported: true, lastPlayedAt: null, patchedAt: null }],
    replay: () => {
      replaysMade++;
      return replay;
    },
    recorder: rec.make,
    ...(sound ? { sound: sound.port } : {}),
    recordVoice: { get: () => voiceSetting.on, set: (on) => void (voiceSetting.on = on) },
    bus: () => bus,
    settleMs: 30,
    appVersion: '0.2.55',
    log: { info: push, warn: push },
    ...o.ghost,
  });
  const gh = createGhostHost(ghostOptions());
  ghosts.push(gh);
  return {
    mh,
    gh,
    r,
    dir,
    lines,
    voice: p.voice,
    tableFlags: p.tableFlags,
    menus: p.menus,
    keys,
    applied: audio.applied,
    voiceSetting,
    modes: hs.modes,
    video,
    hub,
    stream3d,
    clock,
    fake,
    bus,
    rec,
    dialog,
    pendingDir,
    localMembers,
    localPeers,
    hooks,
    replayClosed: () => replayClosed,
    replaysMade: () => replaysMade,
    /** A second ghost host over the same folders: Castcade started again. */
    again: () => {
      const g = createGhostHost(ghostOptions());
      ghosts.push(g);
      return g;
    },
    id: () => mh.status().localId as string,
  };
}
type Seat = ReturnType<typeof seat>;

/** The Castcade VPX build of the seat's table on its control port, through its hello; it answers every watch and play by itself. */
async function forkOf(s: Seat): Promise<Fork> {
  const f = await ScriptedFork.connect(await s.stream3d.controlPort());
  forks.push(f);
  f.hello();
  await until(() => s.stream3d.forkFacts() !== null);
  return f.obey();
}

function draft(over: Partial<GhostManifestDraft> = {}): GhostManifestDraft {
  return {
    format: 1,
    ghostId: GHOST_UUID,
    recordedAt: '2026-12-10T20:00:00.000Z',
    player: { displayName: 'Krobs', publicKey: '' },
    table: { title: 'Test Table', fileName: 'Test Table.vpx', fileHash: SHA, vpsGame: null, rom: null, stream: { ...STREAM } },
    ballsPerGame: 2,
    turns: TURNS,
    finalScore: 9_345_679,
    audio: {},
    witness: { scoreRef: null },
    ...over,
  };
}

/** A `.castghost` in the seat's folder, signed with a key of its own (the recorded player's). */
async function packageIn(s: Seat, over: Partial<GhostManifestDraft> = {}, soundFiles: Record<string, string> = {}): Promise<string> {
  const keys = generateKeys();
  const d = draft(over);
  const members = [bytesMember(GAME_NAME, readFileSync(FIXTURE)), ...Object.entries(soundFiles).map(([name, text]) => bytesMember(name, Buffer.from(text)))];
  const { bytes } = await packageBytes({ manifest: { ...d, player: { ...d.player, publicKey: keys.publicKeyB64 } }, members, privateKey: keys.privateKey });
  const path = join(s.dir, 'Krobs - Test Table - 2026-12-10.castghost');
  writeFileSync(path, bytes);
  return path;
}

const upMe = (s: Seat, ball: number): boolean => s.mh.status().panel?.myTurn === true && s.mh.status().panel?.ball === ball && s.mh.status().locked === false;
const ghostUp = (s: Seat, ball: number): boolean => s.mh.status().panel?.playerUp === GHOST && s.mh.status().panel?.ball === ball && s.mh.status().panel?.phase === 'playing';
const ghostScore = (s: Seat): number | null => s.mh.status().panel?.players.find((p) => p.id === GHOST)?.score ?? null;
const names = (s: Seat): string[] => (s.mh.status().lobby?.members ?? []).map((m) => m.name);
/** Neither status nor any log line holds this score of the ghost. */
const nowhere = (s: Seat, score: string): boolean => !holds(s.mh.status(), score) && !holds(s.gh.status(), score) && !s.lines.some((l) => l.includes(score));

describe('the radio view (match-host.ts radioView)', () => {
  it('is the panel in place of a theater with nothing in it: only for a member inside this process, and only when 3D is not showing', () => {
    expect(radioView('theater', false, true)).toBe(true);
    // Their table is shown on this PC's own table in 3D: nothing over it.
    expect(radioView('theater', true, true)).toBe(false);
    // A player on another PC sends a picture: the theater is theirs.
    expect(radioView('theater', false, false)).toBe(false);
    // This player's own ball, a menu, an initials hold: whatever the turn made of it stays.
    expect(radioView('hidden', false, true)).toBe(false);
    expect(radioView('panel', false, true)).toBe(false);
  });
});

describe('the sentences and names', () => {
  it('whose recorded ball it is, and the default file name of a saved ghost', () => {
    expect(recordedBallLine('Krobs', 2)).toBe("Krobs' recorded ball 2");
    expect(recordedBallLine('Chuck', 1)).toBe("Chuck's recorded ball 1");
    expect(recordedBallLine('  ', null)).toBe("The ghost's recorded ball");
    expect(ghostFileName('Owner', 'Monster Bash (Williams 1998)', '2026-12-12T20:00:00.000Z')).toBe('Owner - Monster Bash (Williams 1998) - 2026-12-12.castghost');
    expect(ghostFileName('a/b:c', 'What? <Table>.', 'never')).toBe('a b c - What Table - undated.castghost');
  });

  it("this PC's table for a ghost: the recorded file before an imported copy of the game, a copy by name, or none", async () => {
    const t = (id: string, sha: string | null, imported: boolean) => ({ tableId: id, vpxPath: `C:\\t\\${id}.vpx`, infoName: null, rom: null, sha256: sha, imported, lastPlayedAt: null, patchedAt: null });
    const table = draft().table;
    expect(await findGhostTable(table, { tables: async () => [t('Test Table (mod)', 'cd'.repeat(32), true), t('Test Table', SHA, false)] })).toMatchObject({ name: 'Test Table', how: 'same_file' });
    expect(await findGhostTable(table, { tables: async () => [t('Test Table (mod)', 'cd'.repeat(32), true)] })).toMatchObject({ name: 'Test Table (mod)', how: 'same_name' });
    // A file nothing has hashed yet is hashed, and is then the recorded file.
    const hashed: string[] = [];
    const found = await findGhostTable(table, { tables: async () => [t('Test Table', null, false)], hashTable: async (p) => (hashed.push(p), SHA) });
    expect(found).toMatchObject({ how: 'same_file' });
    expect(hashed).toEqual(['C:\\t\\Test Table.vpx']);
    expect(await findGhostTable(table, { tables: async () => [t('Attack from Mars', 'cd'.repeat(32), true)] })).toBeNull();
  });
});

describe('play a ghost', () => {
  it('a file that is not a ghost, or one that was changed, is said in plain words and nothing is opened', async () => {
    const s = seat('bad');
    const path = await packageIn(s);
    const bytes = readFileSync(path);
    bytes[bytes.length - 2000] = bytes[bytes.length - 2000]! ^ 0xff;
    writeFileSync(path, bytes);
    s.dialog.open = path;
    const st = await s.gh.open();
    expect(st.play).toBeNull();
    expect(st.openErrors?.length).toBeGreaterThan(0);
    for (const line of st.openErrors ?? []) expect(line).toMatch(/[.!]$/);
    await expect(s.gh.start()).rejects.toThrow('Open a ghost first.');
    // A recording of a stream this app does not replay is said when it is opened, not at the first ball.
    const st2 = await s.gh.openFile(await packageIn(s, { table: { ...draft().table, stream: { ...STREAM, protocol: 9 } } }));
    expect(st2.play).toBeNull();
    expect(st2.openErrors).toEqual(['This ghost was recorded with a newer Castcade than yours: update Castcade to play against it.']);
    // Nothing picked in the dialog: nothing changes.
    s.dialog.open = null;
    expect((await s.gh.open()).openErrors).toEqual(st2.openErrors);
    expect(s.gh.dismiss().openErrors).toBeNull();
  });

  it('the whole match in 3D: the summary, a lobby of this PC alone, the ghost joins after the hello, the two alternate to the result; nothing is opened towards the ghost and no score of it is known before it is replayed', async () => {
    const s = seat('h', { vr: true });
    const opened = await s.gh.openFile(await packageIn(s, { audio: {} }));
    // The summary: who, which table, when, how many balls, a voice track or not, this PC's table. No score.
    expect(opened.play).toMatchObject({ state: 'opened', file: 'Krobs - Test Table - 2026-12-10.castghost', player: 'Krobs', table: 'Test Table', recordedAt: '2026-12-10T20:00:00.000Z', ballsPerGame: 2, voice: false, localTable: 'Test Table', joined: false });
    expect(opened.play?.tableLine).toBe('The table file this ghost was recorded on is on this PC: Test Table.');
    for (const score of GHOST_SCORES) expect(holds(opened, score)).toBe(false);

    const started = await s.gh.start();
    expect(started.play?.state).toBe('lobby');
    const st = s.mh.status();
    // A lobby of this PC alone: no invite, no listener, no path through ArcAid, never in the restart record.
    expect(st).toMatchObject({ role: 'host', phase: 'lobby', invite: null, directInvite: null, endpoint: null, port: null, portMapping: null });
    expect(s.mh.isLocalLobby()).toBe(true);
    expect(existsSync(join(s.dir, RESUME_FILE))).toBe(false);
    // The members inside this process and the replay's port were said before the ghost joined.
    expect(s.localMembers).toEqual([[GHOST]]);
    expect(s.localPeers).toEqual([[GHOST, REPLAY_PORT]]);
    expect(s.replaysMade()).toBe(1);
    // No Castcade VPX build has said hello: the ghost waits, and the tab says why with the way on.
    expect(names(s)).toEqual(['Owner']);
    expect(s.gh.status().play).toMatchObject({ joined: false, warning: { passed: false } });
    expect(s.gh.status().play?.warning?.message).toBe(
      "The table is not running in the Castcade VPX build yet: start it from Castcade, then play against the ghost. You can still play: the ghost's balls are then shown as scores on the scoreboard, without its table.",
    );

    // The build says hello with the recorded table and build: the preflight holds and the ghost takes its place.
    const f = await forkOf(s);
    await until(() => s.gh.status().play?.joined === true);
    expect(names(s)).toEqual(['Owner', 'Krobs (ghost)']);
    expect(s.gh.status().play).toMatchObject({ warning: null, waiting: null, problem: null });
    // The lobby's table cannot be changed, and a quit asks nothing about the ghost.
    expect(await s.mh.pickTable({ game: { ...s.mh.lobbyTable()!.game, tableName: 'Attack from Mars' }, objects: null })).toEqual({ kind: 'refused', sentence: LOCAL_LOBBY_TABLE_FIXED });
    expect(s.mh.quitQuestion()).toBeNull();

    // A second real member is refused as a full lobby is.
    const keys = generateKeys();
    const stranger = new ClientMatch({ transport: s.bus.transport('stranger'), keys, participant: { playerId: 'stranger', displayName: 'Cy', publicKey: keys.publicKeyB64, rig: 'pc' }, game: s.mh.lobbyTable()!.game, throwdownCode: st.code!, hostId: s.id(), lobby: { stance: 'play' } });
    stranger.join();
    await until(() => stranger.refused !== null);
    expect(stranger.refused).toMatchObject({ code: 'match_full', message: 'This lobby is full (2 people).' });
    stranger.close();
    expect(names(s)).toEqual(['Owner', 'Krobs (ghost)']);

    // A19.17: the ghost lobby put nothing over the table in the headset: not when it opened, not when the ghost took
    // its place. The menu key opens the panel, and Close menu clears the table again.
    expect(s.modes.at(-1)).toBe('hidden');
    expect(s.modes).not.toContain('panel');
    s.keys.get('Control+Alt+M')!();
    await until(() => s.menus.at(-1) != null && s.modes.at(-1) === 'panel');
    s.keys.get('Up')!();
    await until(() => s.menus.at(-1)!.items[s.menus.at(-1)!.index]!.label === 'Close menu');
    s.keys.get('Control+Alt+K')!();
    await until(() => s.menus.at(-1) === null && s.modes.at(-1) === 'hidden');
    const before = s.modes.length;

    // The challenger plays first (ADR 0016 decision 2).
    await s.mh.start();
    await until(() => upMe(s, 1));
    // A19.17: nor did the start's countdown bring the panel.
    expect(s.modes.slice(before)).not.toContain('panel');
    s.r.gameStart();
    s.r.ball(1, 500);

    // The ghost's recorded ball 1: the line on the tab and on the panel, this PC's VPX sent to the replay, nothing over the table.
    await until(() => ghostUp(s, 1) && s.gh.status().play?.turn !== null && s.fake.running === 0);
    expect(s.gh.status().play?.turn).toEqual({ line: "Krobs' recorded ball 1" });
    expect(s.mh.status().panel?.message).toBe("Krobs' recorded ball 1");
    expect(await f.next(/^watch /)).toBe(`watch 127.0.0.1:${REPLAY_PORT}`);
    await until(() => s.modes.at(-1) === 'hidden');
    expect(s.modes).not.toContain('theater');
    expect(s.fake.started).toEqual([0]);
    // Nothing of the ghost's game is known anywhere yet.
    for (const score of GHOST_SCORES) expect(nowhere(s, score)).toBe(true);
    // The replay reaches the first score: it is the lobby's from then on, and the second is still unknown.
    s.clock.advance(500);
    await until(() => ghostScore(s) === 7_111_117);
    expect(nowhere(s, GHOST_SCORES[1]!)).toBe(true);
    s.clock.advance(500);

    await until(() => upMe(s, 2));
    expect(s.gh.status().play?.turn).toBeNull();
    expect(s.mh.status().panel?.message).not.toBe("Krobs' recorded ball 1");
    s.r.ball(2, 900);
    s.r.gameEnd(900);

    // The ghost's ball 2 is skipped: it ends at once, at its recorded score.
    await until(() => ghostUp(s, 2) && s.fake.running === 1);
    expect(nowhere(s, GHOST_SCORES[1]!)).toBe(true);
    s.gh.skip();
    expect(s.fake.ended.at(-1)).toMatchObject({ index: 1, skipped: true });
    await until(() => s.mh.status().panel?.result != null);
    expect(s.mh.status().panel?.result?.map((r) => [r.name, r.score])).toEqual([
      ['Krobs (ghost)', 9_345_679],
      ['Owner', 900],
    ]);

    // Nothing was ever opened towards the ghost: no voice peer, no video helper and no mesh peer, no tunnel peer.
    expect(s.voice).toEqual([]);
    expect(s.video.starts()).toBe(0);
    expect(s.video.sent).toEqual([]);
    expect(s.hub.all.every((t) => t.opened.size === 0 && t.signalsIn.length === 0)).toBe(true);
    expect(s.lines.filter((l) => /connections? to Krobs/.test(l))).toEqual([]);
    // The restart record never held this lobby.
    expect(existsSync(join(s.dir, RESUME_FILE))).toBe(false);

    // Closing the lobby closes the ghost and the replay, and takes back what was said.
    await s.mh.leave();
    await until(() => s.gh.status().play === null);
    expect(s.replayClosed()).toBe(1);
    expect(s.fake.closed).toBe(true);
    expect(s.localPeers.at(-1)).toEqual([GHOST, null]);
    expect(s.localMembers.at(-1)).toEqual([]);
    expect(s.mh.status().role).toBe('none');
    expect(existsSync(join(s.dir, RESUME_FILE))).toBe(false);
  }, 30_000);

  it('without the Castcade VPX build: a warning before the first ball, one press to pass it, and the ghost`s balls are the scoreboard in the headset, never an empty theater', async () => {
    const s = seat('radio', { vr: true });
    await s.gh.openFile(await packageIn(s));
    await s.gh.start();
    // Nothing joins by itself, and a start is not possible: the warning is read first.
    await sleep(100);
    expect(names(s)).toEqual(['Owner']);
    expect(s.gh.status().play?.warning).toMatchObject({ passed: false });
    const passed = s.gh.playAnyway();
    expect(passed.play?.warning).toMatchObject({ passed: true });
    await until(() => s.gh.status().play?.joined === true);
    expect(names(s)).toEqual(['Owner', 'Krobs (ghost)']);

    await s.mh.start();
    await until(() => upMe(s, 1));
    s.r.gameStart();
    s.r.ball(1, 500);
    await until(() => ghostUp(s, 1) && s.fake.running === 0);
    // The radio view: the panel, not the theater.
    await until(() => s.modes.at(-1) === 'panel');
    expect(s.modes).not.toContain('theater');
    expect(s.lines.some((l) => l.includes('a recorded ball that is not shown in 3D: the scoreboard, no picture'))).toBe(true);
    // The turn never sticks: the replay's clock runs with nothing watching.
    s.clock.advance(1000);
    await until(() => upMe(s, 2));
    expect(ghostScore(s)).toBe(7_111_117);
    expect(s.voice).toEqual([]);
    expect(s.video.starts()).toBe(0);

    // Castcade quits in the ghost lobby: the lobby is closed, never kept, and the replay ends.
    await s.gh.stop();
    expect(s.replayClosed()).toBe(1);
    expect(s.localPeers.at(-1)).toEqual([GHOST, null]);
    await s.mh.stop();
    expect(existsSync(join(s.dir, RESUME_FILE))).toBe(false);
    expect(s.mh.status().role).toBe('none');
  }, 30_000);

  it('a recorded turn`s sound: each turn`s files go to the page when the replay has started the turn, with the turn`s clock; the turn`s end and Skip stop them; this PC`s own table is muted while the ghost is up', async () => {
    const sound = soundPage();
    const s = seat('heard', { sound });
    // Turn 1 has both tracks, turn 2 the table's sound only.
    const audio = { table: [{ file: 'table-01.webm', offsetMs: -12 }, { file: 'table-02.webm', offsetMs: 35 }], voice: [{ file: 'voice-01.webm', offsetMs: -9 }, null] };
    const opened = await s.gh.openFile(await packageIn(s, { audio }, { 'table-01.webm': 'table one', 'voice-01.webm': 'voice one', 'table-02.webm': 'table two' }));
    // The summary says there is a voice, and no longer that it is not played.
    expect(opened.play).toMatchObject({ voice: true });
    await s.gh.start();
    await forkOf(s);
    await until(() => s.gh.status().play?.joined === true);
    await s.mh.start();
    await until(() => upMe(s, 1));
    // My own ball: nothing of the ghost plays, and my table is not muted (it is tapped as on any ball of mine: "Send
    // my table's sound" is on, though nobody is there to hear it).
    expect(sound.plays).toEqual([]);
    expect(s.applied.at(-1)).toEqual({ mutePid: null, tapPid: VPX_PID });
    s.r.gameStart();
    s.r.ball(1, 500);

    // The ghost's ball 1: its two files, whole, with the manifest's offsets, and where the turn's clock stood.
    await until(() => ghostUp(s, 1) && sound.plays.length === 1);
    const first = sound.plays[0]!;
    expect(first).toMatchObject({ turn: 0, positionMs: 0, table: { offsetMs: -12 }, voice: { offsetMs: -9 } });
    expect(Buffer.from(first.table!.bytes).toString()).toBe('table one');
    expect(Buffer.from(first.voice!.bytes).toString()).toBe('voice one');
    expect(Math.abs(first.at - Date.now())).toBeLessThan(5_000);
    // While the ghost is up this PC's own table is silent (the policy of any other player's turn), and the page
    // plays "the other table": the ghost's.
    expect(s.applied.at(-1)).toEqual({ mutePid: VPX_PID, tapPid: null });
    expect(s.tableFlags.at(-1)).toMatchObject({ send: false, hear: true, record: false });
    const stopsBefore = sound.stopPlays();

    // The turn ends at its recorded end: the sound is stopped, and my own table is heard again on my ball.
    s.clock.advance(1000);
    await until(() => upMe(s, 2));
    expect(sound.stopPlays()).toBe(stopsBefore + 1);
    expect(s.applied.at(-1)).toEqual({ mutePid: null, tapPid: VPX_PID });
    expect(sound.plays.length).toBe(1);
    s.r.ball(2, 900);
    s.r.gameEnd(900);

    // The ghost's ball 2: its own file from its own start (no voice in this turn), then Skip stops it at once.
    await until(() => ghostUp(s, 2) && sound.plays.length === 2);
    const second = sound.plays[1]!;
    expect(second).toMatchObject({ turn: 1, positionMs: 0, table: { offsetMs: 35 }, voice: null });
    expect(Buffer.from(second.table!.bytes).toString()).toBe('table two');
    const beforeSkip = sound.stopPlays();
    s.gh.skip();
    expect(sound.stopPlays()).toBe(beforeSkip + 1);
    await until(() => s.mh.status().panel?.result != null);
    // No line about the sound holds a score, and nothing was recorded on this side.
    for (const score of GHOST_SCORES) expect(s.lines.filter((l) => l.includes('sound')).some((l) => l.includes(score))).toBe(false);
    expect(sound.takes).toEqual([]);

    // The lobby's end stops what may still play.
    const beforeLeave = sound.stopPlays();
    await s.mh.leave();
    await until(() => s.gh.status().play === null);
    expect(sound.stopPlays()).toBeGreaterThan(beforeLeave);
  }, 30_000);

  it('a ghost without sound files plays silently, a turn skipped while its files are read plays nothing, and the menu`s Skip this recorded ball is the tab`s Skip', async () => {
    const sound = soundPage();
    const s = seat('quiet', { sound });
    await s.gh.openFile(await packageIn(s, { audio: { table: [null, { file: 'table-02.webm', offsetMs: 0 }] } }, { 'table-02.webm': 'table two' }));
    expect(s.gh.status().play).toMatchObject({ voice: false });
    await s.gh.start();
    await forkOf(s);
    await until(() => s.gh.status().play?.joined === true);
    await s.mh.start();
    await until(() => upMe(s, 1));
    s.r.gameStart();
    // On my own ball the menu has no word of a recorded ball.
    s.keys.get('Control+Alt+M')!();
    await until(() => s.menus.at(-1) != null);
    expect(s.menus.at(-1)!.items.map((i) => i.label)).not.toContain('Skip this recorded ball');
    expect(s.menus.at(-1)!.items.map((i) => i.label)).toContain('End my ball');
    s.r.ball(1, 500);
    // Turn 1 has no sound file: the page is told nothing.
    await until(() => ghostUp(s, 1) && s.fake.running === 0);
    await sleep(50);
    expect(sound.plays).toEqual([]);
    // The in-game menu while the ghost is up: Skip this recorded ball, which asks once and then is the tab's Skip.
    await until(() => s.menus.at(-1)?.items.some((i) => i.label === 'Skip this recorded ball') === true);
    const at = s.menus.at(-1)!.items.findIndex((i) => i.label === 'Skip this recorded ball');
    while (s.menus.at(-1)!.index !== at) {
      const was = s.menus.at(-1)!.index;
      s.keys.get('Down')!();
      await until(() => s.menus.at(-1)!.index !== was);
    }
    s.keys.get('Control+Alt+K')!();
    await until(() => s.menus.at(-1)?.note === "Choose again to skip Krobs' recorded ball 1: it ends now, with the score it was recorded with");
    expect(s.fake.running).toBe(0);
    await sleep(500);
    s.keys.get('Control+Alt+K')!();
    await until(() => s.fake.ended.length === 1);
    expect(s.fake.ended[0]).toMatchObject({ index: 0, skipped: true });
    expect(s.lines.some((l) => l.includes('match: Skip this recorded ball chosen in the menu'))).toBe(true);
    await until(() => upMe(s, 2));
    expect(s.menus.at(-1)).toBeNull();
    s.r.ball(2, 900);
    s.r.gameEnd(900);
    // Turn 2 is skipped the moment the replay has started it, while its file is being read: nothing of it is played.
    s.hooks.started = (i) => {
      if (i === 1) setImmediate(() => s.fake.skip());
    };
    await until(() => s.fake.ended.length === 2);
    expect(s.fake.ended[1]).toMatchObject({ index: 1, skipped: true });
    await until(() => s.mh.status().panel?.result != null);
    await sleep(50);
    expect(sound.plays).toEqual([]);
  }, 30_000);

  it('a ghost recorded on another table file: said before the first ball, with the same one press', async () => {
    const s = seat('other');
    await s.gh.openFile(await packageIn(s, { table: { ...draft().table, stream: { ...STREAM, hash: '00000000000000ff' } } }));
    await s.gh.start();
    await forkOf(s);
    await until(() => s.gh.status().play?.warning != null);
    expect(s.gh.status().play?.warning?.message).toMatch(/^This ghost was recorded on another table file than the one you have open: a ghost replays only on the same table file\. You can still play/);
    expect(names(s)).toEqual(['Owner']);
    s.gh.playAnyway();
    await until(() => names(s).length === 2);
    // Not while a lobby is open: another ghost, or a real lobby.
    await expect(s.gh.openFile(join(s.dir, 'x.castghost'))).rejects.toThrow('Close the ghost lobby first.');
    await expect(s.mh.host({ port: 0, ballsPerGame: 3, displayName: 'Owner' })).rejects.toThrow('Leave the lobby you are in first');
  }, 30_000);

  it('a replay that cannot be prepared: the sentence, no lobby, and everything given back', async () => {
    const s = seat('noreplay', {
      ghost: {
        replay: () => ({
          prepare: () => Promise.reject(new Error('The recording cannot be replayed: its first turn has no picture.')),
          startTurn: () => Promise.resolve(),
          positionMs: () => 0,
          onTurnEnded: () => () => undefined,
          skip: () => undefined,
          close: () => undefined,
          closed: () => Promise.resolve(),
        }),
      },
    });
    await s.gh.openFile(await packageIn(s));
    await expect(s.gh.start()).rejects.toThrow('The recording cannot be replayed: its first turn has no picture.');
    expect(s.mh.status().role).toBe('none');
    expect(s.gh.status().play?.state).toBe('opened');
    expect(s.localPeers.at(-1)).toEqual([GHOST, null]);
  });
});

describe('record a ghost', () => {
  /** A lobby of this PC alone, opened the usual way, with the table in the Castcade VPX build. */
  async function alone(name: string, o: SeatOptions & { fork?: boolean } = {}): Promise<Seat> {
    const s = seat(name, o);
    await s.mh.host({ port: 0, ballsPerGame: 3, displayName: 'Owner' });
    if (o.fork !== false) await forkOf(s);
    return s;
  }
  const folders = (s: Seat): string[] => (existsSync(s.pendingDir) ? readdirSync(s.pendingDir) : []);

  it('armed, a game of three balls, the pending folder, Save ghost, and the package read back; the game stays the player`s own', async () => {
    const s = await alone('rec');
    expect(s.gh.status().record).toMatchObject({ offered: true, state: 'idle', ready: [] });
    expect(s.gh.arm(true).record.state).toBe('armed');
    // Nothing is recorded before the game starts (not at the table's load).
    expect(s.rec.made).toEqual([]);

    s.r.gameStart();
    expect(s.gh.status().record.state).toBe('recording');
    // (The recorder has its first picture a moment into ball 1.)
    await sleep(20);
    // The recorder reads the build's stream port, with the table as the build named it.
    expect(s.rec.made).toMatchObject([{ port: 50_001, partCount: STREAM.partCount, hash: STREAM.hash, tableFile: 'Test Table.vpx' }]);
    // The lobby of one is untouched: no match, the table unlocked.
    expect(s.mh.status()).toMatchObject({ phase: 'lobby', locked: false });

    for (const [ball, score] of [[1, 100], [2, 250], [3, 400]] as const) {
      s.r.ball(ball, score);
      await sleep(80);
    }
    s.r.gameEnd(400);
    await until(() => s.gh.status().record.ready.length === 1);
    const ready = s.gh.status().record;
    expect(ready).toMatchObject({ state: 'idle', failed: null, ready: [{ table: 'Test Table', ballsPerGame: 3 }] });
    const id = ready.ready[0]!.id;
    expect(folders(s)).toEqual([id]);
    expect(readdirSync(join(s.pendingDir, id)).sort()).toEqual([GAME_NAME, RECORDING_FILE].sort());
    expect(s.rec.made[0]!.stops).toBeGreaterThan(0);

    // After a restart of Castcade the recorded game still waits for Save ghost.
    const later = s.again();
    await until(() => later.status().record.ready.length === 1);
    expect(later.status().record.ready[0]!.id).toBe(id);

    // Save ghost: cancelled in the dialog, nothing happens; then saved, read back and verified.
    expect((await s.gh.save(id)).record.ready.length).toBe(1);
    expect(s.dialog.saveAsked[0]).toMatch(/^Owner - Test Table - \d{4}-\d{2}-\d{2}\.castghost$/);
    const out = join(s.dir, 'mine.castghost');
    s.dialog.save = out;
    const saved = await s.gh.save(id);
    expect(saved.record).toMatchObject({ saved: 'mine.castghost', ready: [] });
    expect(folders(s)).toEqual([]);
    const pkg = await readPackage(out);
    expect(pkg.ok).toBe(true);
    if (!pkg.ok) return;
    const keys = parseMatchIdentity(readFileSync(join(s.dir, 'match-keys.json'), 'utf8'))!.keys;
    expect(pkg.manifest).toMatchObject({
      ghostId: id,
      player: { displayName: 'Owner', publicKey: keys.publicKeyB64 },
      table: { title: 'Test Table', fileName: 'Test Table.vpx', fileHash: SHA, vpsGame: 'vpsTEST', rom: 'tt_10', stream: STREAM },
      ballsPerGame: 3,
      finalScore: 400,
      audio: {},
      witness: { scoreRef: null },
    });
    expect(pkg.manifest.turns.map((t) => [t.ballNumber, t.finalScore, t.shootAgain])).toEqual([
      [1, 100, false],
      [2, 250, false],
      [3, 400, false],
    ]);
    expect(pkg.manifest.turns.map((t) => t.startUs)).toEqual([0, 1_000_000, 2_000_000]);
    expect(Object.keys(pkg.members)).toEqual([GAME_NAME]);
    await expect(s.gh.save(id)).rejects.toThrow('That recorded game is not on this PC any more.');
  }, 30_000);

  const files = (s: Seat, id: string): string[] => readdirSync(join(s.pendingDir, id)).sort();
  const text = (s: Seat, id: string, name: string): string => readFileSync(join(s.pendingDir, id, name), 'utf8');
  /** A game of three balls from its start to its end; the wall clock of the page moves about a second a ball. */
  async function game(s: Seat, sound: SoundPage, balls = 3): Promise<void> {
    s.r.gameStart();
    await sleep(20);
    const steps = [990, 1010, 1000];
    for (let b = 1; b <= balls; b++) {
      sound.wall.now += steps[b - 1]!;
      s.r.ball(b, b * 100);
      await sleep(80);
    }
    s.r.gameEnd(balls * 100);
  }

  it('the sound of a recorded game: a file per turn and track with its offset, the tap held on and nothing muted, and Save ghost with the voice or without it', async () => {
    const sound = soundPage();
    const s = await alone('snd', { sound, voice: true });
    expect(s.gh.status().record).toMatchObject({ voice: true, recordingVoice: false });
    s.gh.arm(true);
    // Nothing is tapped in a lobby of one, and the page records nothing, before a game is recorded.
    expect(s.applied.some((w) => w.tapPid !== null)).toBe(false);
    expect(sound.takes).toEqual([]);

    const t0 = sound.wall.now;
    s.r.gameStart();
    // Turn 1's take, with the voice; the tap is on, the page is fed to record, and nothing is muted or sent.
    await until(() => s.gh.status().record.recordingVoice);
    expect(sound.takes).toEqual([{ take: 0, voice: true }]);
    expect(s.applied.at(-1)).toEqual({ mutePid: null, tapPid: VPX_PID });
    expect(s.tableFlags.at(-1)).toEqual({ send: false, hear: false, record: true });
    expect(s.lines.some((l) => l.includes('match: table sound: mute off, send off, recorded for a ghost'))).toBe(true);
    expect(s.gh.status().record).toMatchObject({ state: 'recording', recordingVoice: true });
    await sleep(20);
    sound.wall.now = t0 + 990;
    s.r.ball(1, 100);
    await sleep(80);
    sound.wall.now = t0 + 2000;
    s.r.ball(2, 250);
    await sleep(80);
    sound.wall.now = t0 + 3000;
    s.r.ball(3, 400);
    await sleep(80);
    s.r.gameEnd(400);
    await until(() => s.gh.status().record.ready.length === 1);

    // The recording is over: the tap is off again, the recorders were stopped, nobody listens to the page any more.
    expect(s.applied.at(-1)).toEqual({ mutePid: null, tapPid: null });
    expect(s.tableFlags.at(-1)).toMatchObject({ record: false });
    expect(sound.stops()).toBe(1);
    expect(sound.listeners()).toBe(0);
    expect(s.applied.some((w) => w.mutePid !== null)).toBe(false);
    const ready = s.gh.status().record;
    expect(ready).toMatchObject({ state: 'idle', recordingVoice: false, ready: [{ voice: true, sound: null }] });
    const id = ready.ready[0]!.id;
    // A file per turn and track; the take of a turn that only began (after the last ball) left none.
    expect(files(s, id)).toEqual([GAME_NAME, RECORDING_FILE, 'table-01.webm', 'table-02.webm', 'table-03.webm', 'voice-01.webm', 'voice-02.webm', 'voice-03.webm'].sort());
    expect(sound.takes).toEqual([{ take: 0, voice: true }, { take: 1, voice: true }, { take: 2, voice: true }]);
    // Each file whole, its pieces in order.
    expect(text(s, id, 'table-02.webm')).toBe('table of turn 2: its start, its end.');
    expect(text(s, id, 'voice-03.webm')).toBe('voice of turn 3: its start, its end.');

    // Save ghost: both tracks, a turn after the other, each entry with its offset: the recorder's start minus the
    // turn's KEYFRAME. The first picture came 40 ms after turn 1's take; each later KEYFRAME a second of stream on.
    const out = join(s.dir, 'voiced.castghost');
    s.dialog.save = out;
    // (Saved from a copy of the pending folder first, to save it a second time without the voice.)
    const keep = join(s.dir, 'keep');
    mkdirSync(keep);
    for (const f of files(s, id)) copyFileSync(join(s.pendingDir, id, f), join(keep, f));
    expect((await s.gh.save(id)).record).toMatchObject({ saved: 'voiced.castghost', ready: [] });
    expect(folders(s)).toEqual([]);
    const pkg = await readPackage(out);
    expect(pkg.ok).toBe(true);
    if (!pkg.ok) return;
    expect(pkg.manifest.audio).toEqual({
      table: [
        { file: 'table-01.webm', offsetMs: -40 },
        { file: 'table-02.webm', offsetMs: -50 },
        { file: 'table-03.webm', offsetMs: -40 },
      ],
      voice: [
        { file: 'voice-01.webm', offsetMs: -37 },
        { file: 'voice-02.webm', offsetMs: -47 },
        { file: 'voice-03.webm', offsetMs: -37 },
      ],
    });
    expect(Object.keys(pkg.members)).toEqual([GAME_NAME, 'table-01.webm', 'voice-01.webm', 'table-02.webm', 'voice-02.webm', 'table-03.webm', 'voice-03.webm']);
    expect(s.lines.some((l) => l.includes("the ghost was saved as voiced.castghost, with the player's voice"))).toBe(true);

    // The same game again (Castcade started again over the folder as it was), saved without the voice: no voice
    // entry, no voice file in the package, and the voice gone from this PC with the pending folder.
    mkdirSync(join(s.pendingDir, id), { recursive: true });
    for (const f of readdirSync(keep)) copyFileSync(join(keep, f), join(s.pendingDir, id, f));
    const later = s.again();
    await until(() => later.status().record.ready.length === 1);
    expect(later.status().record.ready[0]).toMatchObject({ id, voice: true });
    const bare = join(s.dir, 'bare.castghost');
    s.dialog.save = bare;
    await later.save(id, { voice: false });
    const pkg2 = await readPackage(bare);
    expect(pkg2.ok).toBe(true);
    if (!pkg2.ok) return;
    expect(pkg2.manifest.audio).toEqual({ table: pkg.manifest.audio.table });
    expect(Object.keys(pkg2.members)).toEqual([GAME_NAME, 'table-01.webm', 'table-02.webm', 'table-03.webm']);
    expect(folders(s)).toEqual([]);
    expect(s.lines.some((l) => l.includes("the ghost was saved as bare.castghost, without the player's voice"))).toBe(true);
  }, 30_000);

  it('the voice is recorded only when the player turned it on, and the choice is kept', async () => {
    const sound = soundPage();
    const s = await alone('novoice', { sound });
    expect(s.gh.status().record.voice).toBe(false);
    s.gh.arm(true);
    await game(s, sound);
    await until(() => s.gh.status().record.ready.length === 1);
    const id = s.gh.status().record.ready[0]!.id;
    expect(sound.takes.every((t) => !t.voice)).toBe(true);
    expect(s.gh.status().record.ready[0]).toMatchObject({ voice: false, sound: null });
    expect(files(s, id)).toEqual([GAME_NAME, RECORDING_FILE, 'table-01.webm', 'table-02.webm', 'table-03.webm'].sort());
    expect(JSON.parse(text(s, id, RECORDING_FILE)).audio).toEqual({ table: [expect.objectContaining({ file: 'table-01.webm' }), expect.objectContaining({ file: 'table-02.webm' }), expect.objectContaining({ file: 'table-03.webm' })] });
    // Ticked: kept where the app keeps it, and said in the status.
    expect(s.gh.setRecordVoice(true).record.voice).toBe(true);
    expect(s.voiceSetting.on).toBe(true);
    expect(s.gh.setRecordVoice(false).record.voice).toBe(false);
  }, 30_000);

  it('sound never fails a ghost: a turn whose table sound did not start, a voice that broke off, and a PC that cannot record at all', async () => {
    // Turn 2's table recorder does not start; the voice of every take ends with an error.
    const sound = soundPage({ tableFails: [1], voiceEndsWith: 'the recorder stopped' });
    const s = await alone('partial', { sound, voice: true });
    s.gh.arm(true);
    await game(s, sound);
    await until(() => s.gh.status().record.ready.length === 1);
    const r = s.gh.status().record;
    expect(r.failed).toBeNull();
    const id = r.ready[0]!.id;
    // What is whole is kept; what failed is deleted and said.
    expect(files(s, id)).toEqual([GAME_NAME, RECORDING_FILE, 'table-01.webm', 'table-03.webm'].sort());
    expect(r.ready[0]).toMatchObject({ voice: false, sound: `The table's sound of 1 of its 3 turns is missing from this ghost. ${NO_VOICE_RECORDED}` });
    s.dialog.save = join(s.dir, 'partial.castghost');
    await s.gh.save(id);
    const pkg = await readPackage(s.dialog.save);
    expect(pkg.ok).toBe(true);
    if (!pkg.ok) return;
    expect(pkg.manifest.audio).toEqual({ table: [expect.objectContaining({ file: 'table-01.webm' }), null, expect.objectContaining({ file: 'table-03.webm' })] });
    expect(Object.keys(pkg.members)).toEqual([GAME_NAME, 'table-01.webm', 'table-03.webm']);

    // A PC whose page cannot record: the ghost is recorded without sound, nothing is tapped, and the tab says why.
    const deaf = soundPage({ can: false });
    const d = await alone('deaf', { sound: deaf, voice: true });
    d.gh.arm(true);
    await game(d, deaf);
    await until(() => d.gh.status().record.ready.length === 1);
    expect(deaf.takes).toEqual([]);
    expect(d.applied.some((w) => w.tapPid !== null)).toBe(false);
    expect(d.gh.status().record).toMatchObject({ failed: null, recordingVoice: false, ready: [{ voice: false, sound: NO_SOUND_HERE }] });
    const did = d.gh.status().record.ready[0]!.id;
    expect(files(d, did)).toEqual([GAME_NAME, RECORDING_FILE].sort());
    d.dialog.save = join(d.dir, 'deaf.castghost');
    await d.gh.save(did);
    const silent = await readPackage(d.dialog.save);
    expect(silent.ok && silent.manifest.audio).toEqual({});

    // The sentences.
    expect(soundNote(3, { table: 0, voice: 0 }, true, true)).toBeNull();
    expect(soundNote(3, { table: 3, voice: 3 }, false, true)).toBe(NO_TABLE_SOUND);
    expect(soundNote(3, { table: 0, voice: 2 }, true, true)).toBe('Your voice is missing from 2 of its 3 turns.');
    expect(soundNote(3, { table: 0, voice: 3 }, false, true)).toBeNull();
    expect(soundNote(3, { table: 3, voice: 3 }, true, false)).toBe(NO_SOUND_HERE);
    expect(NO_SOUND_HERE).toBe('This ghost was recorded without sound: Castcade cannot record sound on this PC.');
  }, 30_000);

  it('a turn that began and was never finished leaves no sound file: the game ended on the table before its last ball', async () => {
    const sound = soundPage();
    const s = await alone('short', { sound, voice: true });
    s.gh.arm(true);
    // Two balls of three, then the table says the game is over: turn 3 had begun (its take was started) and never ended.
    await game(s, sound, 2);
    await until(() => s.gh.status().record.ready.length === 1 || s.gh.status().record.failed !== null);
    expect(s.gh.status().record.failed).toBeNull();
    expect(sound.takes.length).toBe(3);
    const id = s.gh.status().record.ready[0]!.id;
    expect(files(s, id)).toEqual([GAME_NAME, RECORDING_FILE, 'table-01.webm', 'table-02.webm', 'voice-01.webm', 'voice-02.webm'].sort());
    const kept = JSON.parse(text(s, id, RECORDING_FILE)) as { turns: unknown[]; audio: { table: unknown[]; voice: unknown[] } };
    expect(kept.turns.length).toBe(2);
    expect(kept.audio.table.length).toBe(2);
    expect(kept.audio.voice.length).toBe(2);
    expect(s.gh.status().record.ready[0]).toMatchObject({ voice: true, sound: null });
  }, 30_000);

  it('a game that is given up takes its sound files with it, and the tap goes off', async () => {
    const sound = soundPage();
    const s = await alone('gone', { sound, voice: true });
    s.gh.arm(true);
    s.r.gameStart();
    await sleep(20);
    s.r.ball(1, 100);
    await sleep(80);
    expect(sound.takes.length).toBe(2);
    expect(s.applied.at(-1)).toEqual({ mutePid: null, tapPid: VPX_PID });
    await s.mh.leave();
    await until(() => s.gh.status().record.failed !== null);
    expect(folders(s)).toEqual([]);
    expect(sound.stops()).toBe(1);
    expect(sound.listeners()).toBe(0);
    expect(s.tableFlags.at(-1)).toMatchObject({ record: false });
  }, 30_000);

  it('in the headset the lobby`s panel stays away from Record a ghost to the recorded game`s end, and comes back with the lobby`s changes after it (A19.17)', async () => {
    const s = await alone('quiet', { vr: true });
    // A lobby of one as it always was: the panel shows at each change, for 8 s.
    await until(() => s.modes.at(-1) === 'panel');
    s.gh.arm(true);
    await until(() => s.modes.at(-1) === 'hidden');
    const armedAt = s.modes.length;
    s.r.gameStart();
    expect(s.gh.status().record.state).toBe('recording');
    // (The recorder has its first picture a moment into ball 1.)
    await sleep(20);
    for (const [ball, score] of [[1, 100], [2, 250]] as const) {
      s.r.ball(ball, score);
      await sleep(80);
    }
    // The game's start and its balls changed the lobby (this player is in a game of their own), and nothing came
    // over the table.
    expect(s.gh.status().record.state).toBe('recording');
    expect(s.modes.slice(armedAt)).not.toContain('panel');
    // The menu key still opens the panel.
    s.keys.get('Control+Alt+M')!();
    await until(() => s.modes.at(-1) === 'panel');
    s.keys.get('Up')!();
    await until(() => s.menus.at(-1)!.items[s.menus.at(-1)!.index]!.label === 'Close menu');
    s.keys.get('Control+Alt+K')!();
    await until(() => s.modes.at(-1) === 'hidden');
    s.r.ball(3, 400);
    s.r.gameEnd(400);
    await until(() => s.gh.status().record.ready.length === 1);
    // The recording is over: the lobby is an ordinary one again, and shows itself as before.
    await until(() => s.modes.at(-1) === 'panel');
  });

  it('refused in plain words: no Castcade VPX build, ball ends that cannot be read, a game of two players; nothing is left on disk', async () => {
    const none = await alone('nofork', { fork: false });
    none.gh.arm(true);
    none.r.gameStart();
    expect(none.gh.status().record).toMatchObject({ state: 'idle', failed: NO_BUILD_TO_RECORD });
    expect(none.rec.made).toEqual([]);

    const blind = await alone('blind', { ballEnds: false });
    blind.gh.arm(true);
    blind.r.gameStart();
    expect(blind.gh.status().record).toMatchObject({ state: 'idle', failed: NO_BALL_ENDS });
    expect(blind.rec.made).toEqual([]);

    const two = await alone('two');
    two.gh.arm(true);
    two.r.gameStart(2);
    await until(() => two.gh.status().record.failed !== null);
    expect(two.gh.status().record).toMatchObject({ state: 'idle', failed: 'A ghost is recorded from a one-player game, and this game has 2 players.' });
    expect(folders(two)).toEqual([]);
    // The next game is not recorded unless it is armed again.
    two.r.gameEnd(0);
    two.r.gameStart();
    expect(two.rec.made.length).toBe(1);
  }, 30_000);

  it('a game that is not played to its end leaves no ghost, and says so', async () => {
    const s = await alone('left');
    s.gh.arm(true);
    s.r.gameStart();
    await sleep(20);
    s.r.ball(1, 100);
    await sleep(80);
    // The lobby is closed in the middle of the game.
    await s.mh.leave();
    await until(() => s.gh.status().record.failed !== null);
    expect(s.gh.status().record).toMatchObject({ state: 'idle', failed: 'The lobby was closed before the game ended, so it was not saved as a ghost.' });
    expect(folders(s)).toEqual([]);
  }, 30_000);

  it('only alone in a lobby of one`s own: not with no lobby, not with somebody else in it, not in a ghost lobby', async () => {
    const s = seat('who');
    expect(s.gh.status().record.offered).toBe(false);
    expect(() => s.gh.arm(true)).toThrow('Open a lobby of your own first: a ghost is recorded from a game you play alone in it.');
    const hs = await s.mh.host({ port: 0, ballsPerGame: 3, displayName: 'Owner' });
    expect(s.gh.arm(true).record.state).toBe('armed');
    // Somebody joins: the game would not be a game played alone any more.
    const friend = seat('friend');
    await friend.mh.join(hs.invite!, 'Krobs');
    await until(() => names(s).length === 2);
    expect(s.gh.status().record).toMatchObject({ offered: false, state: 'idle' });
    expect(() => s.gh.arm(true)).toThrow(NOT_ALONE);
    s.r.gameStart();
    expect(s.rec.made).toEqual([]);
    await friend.mh.leave();
    await s.mh.leave();

    // A ghost lobby is not a lobby to record in.
    await s.gh.openFile(await packageIn(s));
    await s.gh.start();
    expect(s.gh.status().record.offered).toBe(false);
    expect(() => s.gh.arm(true)).toThrow('Open a lobby of your own first');
  }, 30_000);
});
