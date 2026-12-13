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
const { createGhostHost, findGhostTable, ghostFileName, recordedBallLine, NO_BALL_ENDS, NO_BUILD_TO_RECORD, NOT_ALONE, RECORDING_FILE } = await import('./ghost-host.js');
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
  let attached = false;
  let vr = false;
  const source = { onFrame: () => () => undefined };
  const media = {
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
  return { media: media as unknown as NonNullable<Opts['media']>, voice };
}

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
function recorderFactory() {
  const made: Array<{ port: number; partCount: number; hash: string; tableFile: string; file: string; stops: number }> = [];
  const make: NonNullable<GhostHostOptions['recorder']> = (o) => {
    const mine = { port: o.port, partCount: o.partCount, hash: o.hash, tableFile: o.tableFile, file: o.file, stops: 0 };
    made.push(mine);
    mkdirSync(dirname(o.file), { recursive: true });
    copyFileSync(FIXTURE, o.file);
    const wallMs = Date.now();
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
  const replay: GhostReplayLike = {
    prepare: () => Promise.resolve({ port: REPLAY_PORT, turns: TURNS.map((t) => ({ startUs: t.startUs, endUs: t.endUs })), info: { protocol: 1, partCount: STREAM.partCount, hash: STREAM.hash, tableFile: 'Test Table.vpx', build: STREAM.build }, durationUs: 2_000_021, problem: null }),
    startTurn: (i) => fake.startTurn(i),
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
  const rec = recorderFactory();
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
async function packageIn(s: Seat, over: Partial<GhostManifestDraft> = {}): Promise<string> {
  const keys = generateKeys();
  const d = draft(over);
  const { bytes } = await packageBytes({ manifest: { ...d, player: { ...d.player, publicKey: keys.publicKeyB64 } }, members: [bytesMember(GAME_NAME, readFileSync(FIXTURE))], privateKey: keys.privateKey });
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

    // The challenger plays first (ADR 0016 decision 2).
    await s.mh.start();
    await until(() => upMe(s, 1));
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
