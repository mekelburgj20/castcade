import { createHash } from 'node:crypto';
import { VPM_SCRIPT, crlf } from '../patcher/test-scripts.test-support.js';
import { ascii, buildVpx, codeRecord, concat, floatRecord, record, u32le } from './synth-vpx.test-support.js';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../match/clock.js';
import { ArcaidError, type AttemptStartAnswer, type FetchLike } from './arcaid-client.js';
import { MemoryFs } from './fs.js';
import { readJournalLines, replayJournal } from './journal-replay.js';
import { createMapCorpus } from './maps.js';
import { utcOffsetMinutes } from './midnight.js';
import { createStaticRegistry, NVRAM_DIRECTORY_VALUE, VPM_GLOBALS_KEY } from './nvram-dir.js';
import type { PadBatch } from './nudge.js';
import type { ProcessInfo } from './process-watch.js';
import { buildOwnerStyleVpx } from './synth-vpx.test-support.js';
import type { LastCapture, LiveGame, WitnessSettings, WitnessStatus, WitnessNotice } from './types.js';
import { createVpsIndex } from './vps-index.js';
import { POSTED_GAMES_FILE } from './posted-games.js';
import { attemptStartText, attemptStatusFor, createWitness, embeddedPatchNote, manifestDirFor, oldPatchNote, outcomeForWire, parseSessionStamp, quitWire, resolveTableName, versionOlder, type WitnessDeps } from './witness.js';
import { RECIPE_VERSION, classifyScript, manifestPathFor, renderRecipeA } from '../patcher/index.js';
import { JournalDetector, type GameEvent } from './journal-detector.js';
import type { CompiledMap } from './maps.js';
import { HiddenVpx } from './hidden-vpx.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const corpus = createMapCorpus(repo('fixtures/maps'));
const vpsIndex = createVpsIndex(repo('fixtures/vps'));

const MM_TABLE = 'Medieval Madness (Williams 1997) VPW v1.0.1';
const MM_PATH = `C:\\Tables\\${MM_TABLE}.vpx`;
/** A synthetic table file with the owner's MM TableInfo (VPW 1.1 in the file, v1.0.1 in the name, like the real one). */
const MM_VPX = buildOwnerStyleVpx({ tableName: 'Medieval Madness (Williams 1997)', author: 'VPW', version: '1.0.1', saveRev: '946' }, 6.5, { difficulty: 0.5, overridePhysics: 0, overrideFlippers: false });
/** Stand-ins for the binaries: no version resource, so only the hash and "not a known build" are attested. */
const EXE_BYTES = Uint8Array.from({ length: 4096 }, (_, i) => (i * 7) & 0xff);
const DLL_BYTES = Uint8Array.from({ length: 2048 }, (_, i) => (i * 13 + 1) & 0xff);
const DLL_PATH = 'C:\\VPX\\VPinMAME\\VPinMAME64.dll';
/** The owner's portable ini, cut to the keys that matter: no override in use, nudge strength set. */
const MAIN_INI = '[Player]\nNudgeStrength = 0.000800\nEnableLegacyNudge = 0\nPhysicsSetName0 = Mousing Around\nTablePhysicsMinSlope0 = 5.5\nTablePhysicsMaxSlope0 = 6\n';
/** The player raised the difficulty in the tweak menu, and set one table option. */
const MM_TABLE_INI = '[TableOverride]\nDifficulty = 0.750000\n[TableOption]\nOutlane Difficulty = 1.000000\n';
const RIG_REGISTRY = {
  'HKCR\\VPinMAME.Controller\\CLSID\\(Default)': '{F389C8B7-144F-4C63-A2E3-246D168F9D39}',
  'HKCR\\CLSID\\{F389C8B7-144F-4C63-A2E3-246D168F9D39}\\InprocServer32\\(Default)': DLL_PATH,
  'HKCU\\Software\\Freeware\\Visual PinMame\\mm_109c\\cheat': '0x1',
  'HKCU\\Software\\Freeware\\Visual PinMame\\default\\cheat': '0x0',
};
const MB_VPX = buildOwnerStyleVpx({ tableName: 'Monster Bash VPW Mod', author: 'VPW', version: '1.0', manufacturer: 'Williams', year: '1998' });
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
/** What ArcAid is sent: the name cut after the manufacturer/year parenthetical (catalogueTableName). */
const MM_WIRE = 'Medieval Madness (Williams 1997)';
const MM_CMD = `"C:\\VPX\\VPinballX64.exe" -Play "C:\\Tables\\${MM_TABLE}.vpx" -Minimized`;
const EXE = 'C:\\VPX\\VPinballX64.exe';
const GL_EXE = 'C:\\VPX\\VPinballX_GL64.exe';
/** What a VR/editor launch looks like on the owner's rig: the quoted exe and a trailing space. */
const GL_CMD = `"${GL_EXE}" `;
const MB_TITLE = 'Visual Pinball - [Monster Bash (Williams 1998) VPWmod v1.0]';
const MB_TABLE = 'Monster Bash (Williams 1998) VPWmod v1.0';
const MB_WIRE = 'Monster Bash (Williams 1998)';
/** ArcAid's P9b routing line as the check-in reply carries it. */
const SENDING_TO = 'Flippin Fear Fest / Flippin Fear Fest 26 · CHECKED IN · READY';

/** The MM fixture's final NVRAM (last game 1,089,510, one player, game over). */
let mmAfter: Uint8Array;
/** The same NVRAM as it would have been before that game: player 1 at 277,500 (the first game's total). */
let mmBefore: Uint8Array;
/** A two-player variant: player 2 at 123,450 and player_count 2. */
let mmTwoPlayers: Uint8Array;
/** A later one-player game: 500,000. */
let mmThird: Uint8Array;

beforeAll(async () => {
  const journal = replayJournal(readJournalLines(repo('fixtures/nvram/mm_109c/2026-10-17-1.jsonl.gz')));
  if (!journal.buffer) throw new Error('fixture has no buffer');
  mmAfter = journal.buffer;
  mmBefore = Uint8Array.from(mmAfter);
  mmBefore.set([0x00, 0x00, 0x27, 0x75, 0x00], 5792); // bcd 277500
  mmTwoPlayers = Uint8Array.from(mmAfter);
  mmTwoPlayers.set([0x00, 0x00, 0x12, 0x34, 0x50], 5798); // player 2: 123450
  mmTwoPlayers[5901] = 2;
  mmThird = Uint8Array.from(mmAfter);
  mmThird.set([0x00, 0x00, 0x50, 0x00, 0x00], 5792); // bcd 500000
  // Warm the shared corpus so the end-to-end flows below are driven by the manual clock alone.
  await corpus.mapFor('mm_109c');
  await corpus.romName('mm_109c');
});

interface Call {
  path: string;
  params: Record<string, string>;
  token: string | undefined;
}

function harness(settingsPatch: Partial<WitnessSettings> = {}, depsPatch: Partial<WitnessDeps> = {}) {
  // A15: a second witness on the same clock (a rebuild inside one run) passes the first one's.
  const clock = (depsPatch.clock as ManualClock | undefined) ?? new ManualClock(1_760_000_000_000);
  const fs = new MemoryFs(() => clock.now());
  const settings: WitnessSettings = {
    arcaidBaseUrl: 'https://arcaid.test',
    deviceId: 'dev-1',
    deviceLabel: 'OWNER-PC',
    token: 'tok',
    mapsDir: repo('fixtures/maps'),
    nvramDir: '/nv',
    dataDir: '/data',
    vpsDir: repo('fixtures/vps'),
    tablesDir: null,
    ...settingsPatch,
  };
  const store = {
    get: () => ({ ...settings }),
    set: async (patch: Partial<WitnessSettings>) => {
      Object.assign(settings, patch);
    },
  };
  let procs: ProcessInfo[] = [];
  const calls: Call[] = [];
  let respond: (path: string, params: Record<string, string>) => { status: number; body?: unknown } | Error = (path) =>
    path.endsWith('/score')
      ? { status: 200, body: { ok: true, status: 'ingested', game: 'Medieval Madness' } }
      : path.endsWith('/checkin')
        ? { status: 200, body: { ok: true, ts: '2026-10-18 12:00:00', sendingTo: SENDING_TO } }
        : { status: 200, body: { ok: true } };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const params = Object.fromEntries(url.searchParams);
    calls.push({ path: url.pathname, params, token: init.headers['x-witness-token'] });
    const r = respond(url.pathname, params);
    if (r instanceof Error) throw r;
    return { status: r.status, text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)) };
  };
  const statuses: WitnessStatus[] = [];
  const captures: LastCapture[] = [];
  const launches: { table: string | null; pid: number }[] = [];
  const exits: { table: string | null; durationSec: number }[] = [];
  const errors: string[] = [];
  const witness = createWitness(store, {
    clock,
    fs,
    fetch,
    corpus,
    vpsIndex,
    lister: { list: async () => procs.map((p) => ({ ...p })) },
    vrProbe: null,
    registry: createStaticRegistry({}),
    pollIntervalMs: 2000,
    heartbeatIntervalMs: 120_000,
    ...depsPatch,
  });
  witness.on('status', (s) => statuses.push(s));
  witness.on('capture', (c) => captures.push(c));
  witness.on('launch', (l) => launches.push({ table: l.table, pid: l.pid }));
  witness.on('exit', (e) => exits.push({ table: e.table, durationSec: e.durationSec }));
  witness.on('error', (m) => errors.push(m));
  const notices: WitnessNotice[] = [];
  witness.on('notice', (n) => notices.push(n));

  /** Let every pending promise chain run (microtasks and one macrotask turn per round). */
  const flush = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise<void>((r) => setImmediate(r));
      if (i % 2 === 1) await new Promise<void>((r) => setTimeout(r, 0));
    }
  };
  const paths = (suffix: string) => calls.filter((c) => c.path.endsWith(suffix));
  /**
   * H (2026-11-05): wait for a condition that a launch's chain reaches only after real I/O (the first read of the maps
   * corpus on a cold CI runner is a disk macrotask that `flush`'s fixed rounds can outrun: `witness.test.ts` failed on
   * ubuntu twice in three runs with `expected [] to have a length of 1`). Flushes until `pred` holds, with a short
   * real timer between rounds; throws after `maxMs` so a wrong expectation still fails fast.
   */
  const until = async (pred: () => boolean, maxMs = 5000): Promise<void> => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > maxMs) throw new Error(`until: the condition did not hold within ${maxMs} ms`);
      await flush();
      await new Promise<void>((r) => setTimeout(r, 5));
    }
  };
  return {
    clock,
    fs,
    settings,
    witness,
    calls,
    statuses,
    captures,
    launches,
    exits,
    errors,
    notices,
    flush,
    until,
    paths,
    setRespond(fn: typeof respond) {
      respond = fn;
    },
    /** The process appears; the next poll (2 s) sees it. */
    async launch(commandLine = MM_CMD, pid = 10, extra: Partial<ProcessInfo> = {}) {
      await flush();
      procs = [{ pid, exe: EXE, commandLine, startedAt: null, windowTitle: null, ...extra }];
      clock.advance(2000);
      await flush();
    },
    setTitle(title: string | null) {
      for (const p of procs) p.windowTitle = title;
    },
    /** I11.4.1: these processes, and only these, are running; the next poll (2 s) sees them. */
    async processes(list: ProcessInfo[]) {
      await flush();
      procs = list.map((p) => ({ ...p }));
      clock.advance(2000);
      await flush();
    },
    /** One poll interval. */
    async poll() {
      await flush();
      clock.advance(2000);
      await flush();
    },
    async playFor(ms: number) {
      await flush();
      clock.advance(ms);
      await flush();
    },
    /** Walk the clock forward in 1 s steps so the alive nvram poll and the settle window run. */
    async settle(ms: number) {
      for (let t = 0; t < ms; t += 1000) {
        // Only in-memory work happens here (the corpus is warm), so microtask rounds suffice.
        for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
        clock.advance(1000);
      }
      await flush();
    },
    /** The process is gone; the next poll (2 s) notices. */
    async exit() {
      await flush();
      procs = [];
      clock.advance(2000);
      await flush();
    },
  };
}

describe('createWitness: -Play sessions (capture at exit)', () => {
  it('E8 (ArcAid W99): a log request on the heartbeat answer is answered with one bundle, once per id; a failed upload is reported', async () => {
    const id = 'cd'.repeat(16);
    let built = 0;
    const logBundle = async () => {
      built++;
      return { tar: new Uint8Array(1024), files: [{ name: 'companion.log', bytes: 10 }] };
    };
    const h = harness({}, { logBundle });
    h.setRespond((path) => (path.endsWith('/heartbeat') ? { status: 200, body: { ok: true, logs: id } } : { status: 200, body: { ok: true } }));
    await h.witness.start();
    await h.flush();
    expect(h.calls.filter((c) => c.path === '/api/witness/logs').map((c) => c.params)).toEqual([{ device: 'dev-1', request: id }]);
    // The same id on the next heartbeat (ArcAid had not marked it ready yet): not built or sent again.
    h.clock.advance(120_000);
    await h.flush();
    expect(h.paths('/heartbeat').length).toBeGreaterThanOrEqual(2);
    expect(built).toBe(1);
    expect(h.paths('/witness/logs')).toHaveLength(1);
    expect(h.witness.status().lastError).toBeNull();
    await h.witness.stop();

    // The upload is refused: one `fail` with the reason, and the Witness status is untouched.
    const other = 'ef'.repeat(16);
    const f = harness({}, { logBundle });
    f.setRespond((path) =>
      path.endsWith('/heartbeat') ? { status: 200, body: { ok: true, logs: other } } : path.endsWith('/witness/logs') ? { status: 413, body: { code: 'TOO_LARGE' } } : { status: 200, body: { ok: true } },
    );
    await f.witness.start();
    await f.flush();
    expect(f.calls.filter((c) => c.path === '/api/witness/logs/fail').map((c) => c.params)).toEqual([{ device: 'dev-1', request: other, reason: 'upload_failed' }]);
    expect(f.witness.status().lastError).toBeNull();
    await f.witness.stop();

    // No bundle builder (a build before E8, tests): the request is ignored.
    const n = harness();
    n.setRespond((path) => (path.endsWith('/heartbeat') ? { status: 200, body: { ok: true, logs: id } } : { status: 200, body: { ok: true } }));
    await n.witness.start();
    await n.flush();
    expect(n.paths('/witness/logs')).toHaveLength(0);
    await n.witness.stop();
  });

  it('E8.3 (ArcAid W105): Send logs to Arcaid support reads the bundle, asks ArcAid for a request and uploads at once', async () => {
    const id = 'ab'.repeat(16);
    const order: string[] = [];
    const logBundle = async () => {
      order.push('bundle');
      return { tar: new Uint8Array(2048), files: [{ name: 'manifest.txt', bytes: 10 }, { name: 'companion.log', bytes: 10 }] };
    };
    const h = harness({}, { logBundle });
    h.setRespond((path) => {
      order.push(path);
      if (path.endsWith('/logs/request')) return { status: 200, body: { ok: true, status: 'requested', id } };
      return path.endsWith('/heartbeat') ? { status: 200, body: { ok: true, logs: id } } : { status: 200, body: { ok: true } };
    });
    // Two presses at once are one send.
    const [a, b] = await Promise.all([h.witness.sendLogsToSupport(), h.witness.sendLogsToSupport()]);
    expect(a).toEqual({ ok: true, text: 'Logs sent to Arcaid support: 2 files, 2 KB.' });
    expect(b).toEqual(a);
    expect(order).toEqual(['bundle', '/api/witness/logs/request', '/api/witness/logs']);
    expect(h.calls.map((c) => [c.path, c.params, c.token])).toEqual([
      ['/api/witness/logs/request', { device: 'dev-1' }, 'tok'],
      ['/api/witness/logs', { device: 'dev-1', request: id }, 'tok'],
    ]);
    // A heartbeat answer that still names the id (answered before ArcAid had the bundle): not sent a second time.
    await h.witness.start();
    await h.flush();
    expect(h.paths('/heartbeat').length).toBeGreaterThanOrEqual(1);
    expect(h.paths('/witness/logs')).toHaveLength(1);
    expect(h.witness.status().lastError).toBeNull();
    await h.witness.stop();
  });

  it('E8.3: a press that cannot send says why, and does not use up the one request ArcAid takes in 10 minutes', async () => {
    const id = 'cd'.repeat(16);
    const logBundle = async () => ({ tar: new Uint8Array(1024), files: [{ name: 'companion.log', bytes: 10 }] });
    const requested = (status: 'requested' | 'pending' = 'requested') => ({ status: 200, body: { ok: true, status, id } });

    // Not paired: nothing is asked.
    const u = harness({ token: null }, { logBundle });
    expect(await u.witness.sendLogsToSupport()).toMatchObject({ ok: false, text: expect.stringContaining('not paired') });
    expect(u.calls).toHaveLength(0);

    // The logs cannot be read: ArcAid is not asked (a request that fails counts against the 10 minutes).
    const c = harness(
      {},
      {
        logBundle: async () => {
          throw new Error('EBUSY companion.log');
        },
      },
    );
    expect(await c.witness.sendLogsToSupport()).toMatchObject({ ok: false, text: expect.stringContaining('EBUSY companion.log') });
    expect(c.calls).toHaveLength(0);

    // ArcAid's refusals of the request, each in its own words; the Witness status is untouched.
    const l = harness({}, { logBundle });
    l.setRespond(() => ({ status: 429, body: { ok: false, code: 'LIMITED' } }));
    expect((await l.witness.sendLogsToSupport()).text).toMatch(/one set of logs from a PC in 10 minutes/);
    l.setRespond(() => ({ status: 400, body: { ok: false, code: 'LOGS_UNSUPPORTED' } }));
    expect((await l.witness.sendLogsToSupport()).text).toMatch(/Unpair and pair it again/);
    l.setRespond(() => ({ status: 401, body: { ok: false } }));
    expect((await l.witness.sendLogsToSupport()).text).toMatch(/no longer knows this PC/);
    expect(l.paths('/witness/logs')).toHaveLength(0);
    expect(l.witness.status().lastError).toBeNull();

    // The upload dies on the network: no `fail`, so the request stays open at ArcAid and a second press sends to it.
    const n = harness({}, { logBundle });
    let down = true;
    n.setRespond((path) => (path.endsWith('/logs/request') ? requested(down ? 'requested' : 'pending') : path.endsWith('/witness/logs') && down ? new TypeError('fetch failed') : { status: 200, body: { ok: true } }));
    expect(await n.witness.sendLogsToSupport()).toEqual({ ok: false, text: 'Logs not sent: ArcAid unreachable: fetch failed. Press again when the connection is back.' });
    expect(n.paths('/logs/fail')).toHaveLength(0);
    down = false;
    expect((await n.witness.sendLogsToSupport()).ok).toBe(true);
    expect(n.paths('/witness/logs').map((x) => x.params)).toEqual([
      { device: 'dev-1', request: id },
      { device: 'dev-1', request: id },
    ]);

    // ... and while the witness runs, the next heartbeat that names the request sends it once more by itself.
    const r = harness({}, { logBundle });
    let asked = false;
    let failing = true;
    r.setRespond((path) => {
      if (path.endsWith('/logs/request')) {
        asked = true;
        return requested();
      }
      if (path.endsWith('/heartbeat')) return { status: 200, body: asked ? { ok: true, logs: id } : { ok: true } };
      return path.endsWith('/witness/logs') && failing ? new TypeError('fetch failed') : { status: 200, body: { ok: true } };
    });
    await r.witness.start();
    await r.flush();
    expect((await r.witness.sendLogsToSupport()).text).toMatch(/Castcade also tries once more by itself within two minutes\.$/);
    failing = false;
    r.clock.advance(120_000);
    await r.flush();
    expect(r.paths('/witness/logs')).toHaveLength(2);
    expect(r.paths('/logs/fail')).toHaveLength(0);
    await r.witness.stop();

    // ArcAid refuses the bundle itself: final, and reported to ArcAid as a cabinet would.
    const t = harness({}, { logBundle });
    t.setRespond((path) => (path.endsWith('/logs/request') ? requested() : path.endsWith('/witness/logs') ? { status: 413, body: { ok: false, code: 'TOO_LARGE' } } : { status: 200, body: { ok: true } }));
    expect(await t.witness.sendLogsToSupport()).toEqual({ ok: false, text: 'Logs not sent: ArcAid refused them (TOO_LARGE).' });
    expect(t.calls.filter((x) => x.path === '/api/witness/logs/fail').map((x) => x.params)).toEqual([{ device: 'dev-1', request: id, reason: 'upload_failed' }]);
  });

  it('heartbeats and checks in on start, opens the session at launch, closes it with the score on exit', async () => {
    const h = harness({}, { registry: createStaticRegistry(RIG_REGISTRY), env: {} });
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.fs.put('/nv/tftc_400.nv', Uint8Array.from([0]));
    h.fs.put(MM_PATH, MM_VPX);
    h.fs.put(EXE, EXE_BYTES);
    h.fs.put(DLL_PATH, DLL_BYTES);
    h.fs.put('C:\\VPX\\VPinballX.ini', new TextEncoder().encode(MAIN_INI));
    h.fs.put(`C:\\Tables\\${MM_TABLE}.ini`, new TextEncoder().encode(MM_TABLE_INI));

    await h.witness.start();
    await h.flush();
    expect(h.witness.status()).toMatchObject({ running: true, paired: true, nvramDir: '/nv', mapsVersion: 'f0c422099f0b50b69bfdf6d071a6653a8b25a6fd', lastError: null });
    expect(h.witness.status().vpsVersion).toMatch(/^[0-9a-f]{7,40}$/);
    // Idle at start: a heartbeat, then a check-in ("no table open here"), whose reply says where scores go; then the
    // open tables for the attempt controls (B37, read-only).
    expect(h.calls.map((c) => c.path)).toEqual(['/api/witness/heartbeat', '/api/witness/checkin', '/api/witness/tile']);
    expect(h.calls[0]?.token).toBe('tok');
    expect(h.calls[1]).toMatchObject({ token: 'tok', params: { device: 'dev-1' } });
    expect(h.witness.status().lastHeartbeatAt).toBe(new Date(h.clock.now()).toISOString());
    expect(h.witness.status()).toMatchObject({ lastCheckinAt: new Date(h.clock.now()).toISOString(), sendingTo: SENDING_TO });

    await h.launch();
    const launchedAt = h.clock.now();
    expect(h.launches).toEqual([{ table: MM_TABLE, pid: 10 }]);
    // 0.2.12: a table without a Castcade patch gets the "not patched" sentence as the status note (basic mode).
    expect(h.witness.status()).toMatchObject({ currentTable: MM_TABLE, vpxExe: EXE, note: expect.stringMatching(/not patched|no Castcade patch/) });
    // Identity from the -Play file: VPS game by name, the VPW table by TableInfo author + version, hash in the background.
    await h.flush();
    expect(h.witness.status().currentIdentity).toMatchObject({
      filePath: MM_PATH,
      vpsGame: { id: '-5yMpqSy', name: 'Medieval Madness' },
      vpsTable: { id: 'zbyQ01wi3L' },
      tableConfidence: 'exact',
      saveRev: 946,
      sha256: sha(MM_VPX),
      physics: { slopeMin: 6.5, slopeMax: 7.5, difficulty: 0.5, overridePhysicsSet: 0, overridePhysicsFlippers: false },
    });
    // Conditions measured with the identity: stock physics, the tweak-menu difficulty, the builds; the ROM-bound parts wait for capture.
    expect(h.witness.status().currentAttestation).toMatchObject({
      ini: {
        mainIni: 'C:\\VPX\\VPinballX.ini',
        tableIni: `C:\\Tables\\${MM_TABLE}.ini`,
        physicsSet: 0,
        stockPhysics: true,
        tableDifficulty: 0.5,
        difficultyOverride: 0.75,
        slope: { min: 6.5, max: 7.5, effective: 7.25 },
        tableOptions: { 'Outlane Difficulty': 1 },
      },
      build: { vpx: { path: EXE, sha256: sha(EXE_BYTES), known: null, version: null }, vpinmame: { path: DLL_PATH, sha256: sha(DLL_BYTES), known: null } },
      adjustments: null,
      vpmCheat: null,
      iniChanged: false,
    });

    await h.playFor(300_000);
    // A heartbeat went out during the game (120 s in); it did not check in (a table is open).
    expect(h.paths('/heartbeat')).toHaveLength(2);
    expect(h.paths('/checkin')).toHaveLength(1);
    // VPinMAME rewrites the .nv as the table closes, then the process disappears
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    const ended = h.clock.now(); // the .nv mtime is the game's end
    await h.exit();
    const exitedAt = h.clock.now();
    const dur = Math.round((ended - launchedAt) / 1000);

    expect(h.exits).toEqual([{ table: MM_TABLE, durationSec: Math.round((exitedAt - launchedAt) / 1000) }]);
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({
      table: MM_TABLE,
      rom: 'mm_109c',
      players: 1,
      score: 1089510,
      launchedAt: new Date(launchedAt).toISOString(),
      exitedAt: new Date(ended).toISOString(),
      outcome: 'ingested',
    });
    expect(h.captures[0]?.detail).toMatch(/table from -Play/);
    expect(h.captures[0]?.detail).toMatch(/captured at VPX exit/);
    expect(h.witness.status()).toMatchObject({ currentTable: null, lastCapture: h.captures[0], queued: 0, lastError: null, note: null });

    const posts = h.calls.filter((c) => !c.path.endsWith('/heartbeat') && !c.path.endsWith('/checkin') && !c.path.endsWith('/tile'));
    expect(posts.map((c) => c.path)).toEqual(['/api/witness/report', '/api/witness/report', '/api/witness/score']);
    for (const p of posts) expect(p.token).toBe('tok');
    // The launch report opens the session (no exit); the exit report closes it on the same key.
    expect(posts[0]?.params).toEqual({ device: 'dev-1', table: MM_WIRE, launch: String(Math.floor(launchedAt / 1000)) });
    expect(posts[1]?.params).toEqual({
      device: 'dev-1',
      table: MM_WIRE,
      launch: String(Math.floor(launchedAt / 1000)),
      exit: String(Math.floor(ended / 1000)),
      dur: String(dur),
    });
    const score = posts[2]?.params ?? {};
    expect(Object.keys(score).sort()).toEqual(['build', 'device', 'dur', 'ended', 'fingerprint', 'ini', 'quit', 'reason', 'rom', 'score', 'slug', 'started', 'table', 'table_save_rev', 'table_sha256', 'utc_offset', 'vps_game', 'vps_table']);
    expect(score['quit']).toBe('0'); // B16: the .nv says game over
    // F4: the playfield fingerprint rides beside the file hash.
    expect(score['fingerprint']).toMatch(/^pf1:[0-9a-f]{64}$/);
    expect(score).toMatchObject({
      device: 'dev-1',
      table: MM_WIRE,
      rom: 'mm_109c',
      slug: 'Medieval Madness', // the ROM's catalogue name (romnames.json) as the fallback key
      score: '1089510',
      started: String(Math.floor(launchedAt / 1000)),
      ended: String(Math.floor(ended / 1000)),
      dur: String(dur),
      reason: 'exit_sample',
      vps_game: '-5yMpqSy',
      vps_table: 'zbyQ01wi3L',
      table_sha256: sha(MM_VPX),
      table_save_rev: '946',
    });
    // Attestation (F2) rides along as compact JSON; no `adjustments` because the MM map has no adjustments block.
    expect(JSON.parse(score['ini'] ?? 'null')).toEqual({
      set: 0,
      set_name: null,
      flippers: false,
      stock: true,
      difficulty: 0.5,
      difficulty_override: 0.75,
      slope: 7.25,
      nudge: 0.0008,
      legacy_nudge: false,
      nudge_filter: null,
      nudge_sensitivity: null,
      accel: null,
      accel_gain_x: null,
      accel_gain_y: null,
      accel_max_x: null,
      accel_max_y: null,
      accel_velocity: null,
      analog_gain_x: null,
      analog_gain_y: null,
      tilt_sens: 400,
      tilt_sens_set: false,
      options: { 'Outlane Difficulty': 1 },
      overrides: [],
      table_ini: true,
    });
    expect(JSON.parse(score['build'] ?? 'null')).toEqual({
      vpx: { sha256: sha(EXE_BYTES), version: null, known: null, family: 'unknown' },
      vpinmame: { sha256: sha(DLL_BYTES), version: null, known: null, family: 'unknown' },
      cheat: true,
    });
    expect(h.captures[0]?.identity).toMatchObject({ vpsGame: { id: '-5yMpqSy' }, vpsTable: { id: 'zbyQ01wi3L' }, gameSource: 'rom' });
    expect(h.captures[0]?.attestation).toMatchObject({ vpmCheat: true, adjustments: null, iniChanged: false, ini: { stockPhysics: true } });
    expect(h.captures[0]?.detail).toMatch(/VPS game Medieval Madness \(-5yMpqSy\), table VPW 1\.0\.1/);
    expect(h.captures[0]?.detail).toMatch(/stock physics, difficulty override 75%, slope 7\.25°, 1 table option; no adjustments map for this ROM; VPX [0-9a-f]{12} \(unrecognised build\); VPinMAME [0-9a-f]{12} \(unrecognised build\)(;|$)/);
    // Sent (above) and kept on the capture, never worded for the player: it is VPinMAME's "Skip Pinball Startup Test".
    expect(h.captures[0]?.detail).not.toMatch(/cheat/i);
    expect(h.errors).toEqual([]);

    // VPX gone: checked in again right after the capture, and on every heartbeat tick while idle.
    const beats = () => h.paths('/heartbeat').length;
    const checkins = () => h.paths('/checkin').length;
    expect(checkins()).toBe(2);
    expect(h.calls.at(-1)?.path).toBe('/api/witness/checkin');
    expect(h.calls.at(-2)?.path).toBe('/api/witness/score'); // after the posts, not before
    h.clock.advance(120_000);
    await h.flush();
    expect(beats()).toBe(3);
    expect(checkins()).toBe(3);

    await h.witness.stop();
    expect(h.witness.status().running).toBe(false);
    h.clock.advance(1_000_000);
    await h.flush();
    expect(beats()).toBe(3);
    expect(checkins()).toBe(3);
  });

  it('VR (0.2.10): the probe sees OpenVR in the process and SteamVR running → play_device=vr_headset on the wire, in the conditions and the capture detail', async () => {
    const sampled: number[] = [];
    const h = harness({}, {
      vrProbe: {
        sample: async (pid) => {
          sampled.push(pid);
          return { inVr: true, runtimeLoaded: true, compositorRunning: true, vrCapableBuild: true, sampledAt: '2026-10-21T00:00:00.000Z' };
        },
      },
    });
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.fs.put(MM_PATH, MM_VPX);
    h.fs.put(EXE, EXE_BYTES);
    h.fs.put(DLL_PATH, DLL_BYTES);
    h.fs.put('C:\\VPX\\VPinballX.ini', new TextEncoder().encode(MAIN_INI));

    await h.witness.start();
    await h.flush();
    await h.launch();
    await h.flush();
    // Sampled once the table was known, against the VPX pid.
    expect(sampled).toContain(10);
    expect(h.witness.status().currentAttestation).toMatchObject({ vr: { inVr: true, runtimeLoaded: true, compositorRunning: true } });

    await h.playFor(300_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({ outcome: 'ingested', score: 1089510 });
    expect(h.captures[0]?.detail).toMatch(/played in a VR headset/);
    const score = h.paths('/score')[0]?.params ?? {};
    expect(score['play_device']).toBe('vr_headset');
  });

  it('F5 (B5.2): a sidecar that is not Castcade\'s is diffed against the embedded script and the report rides on the score', async () => {
    const h = harness({}, { registry: createStaticRegistry(RIG_REGISTRY), env: {} });
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.fs.put(MM_PATH, MM_VPX);
    // MM_VPX's embedded script is `Option Explicit` + `Const cGameName = "mb_106b"`; this sidecar adds a ball saver.
    h.fs.put(MM_PATH.replace(/\.vpx$/, '.vbs'), ascii('Option Explicit\r\nConst cGameName = "mb_106b"\r\nBallSaverTime = 999\r\n'));
    h.fs.put(EXE, EXE_BYTES);
    h.fs.put(DLL_PATH, DLL_BYTES);
    await h.witness.start();
    await h.flush();
    await h.launch();
    await h.flush();
    await h.playFor(300_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.detail).toMatch(/script: a sidecar \.vbs that is not Castcade's; 1 restricted vs the embedded script \(first restricted: touches ballsavertime\)/);
    const wire = JSON.parse(h.paths('/score')[0]?.params['script_diff'] ?? 'null');
    expect(wire).toMatchObject({ v: 1, ran: 'foreign', baseline: 'embedded', counts: { restricted: 1, allowed: 0, unknown: 0 }, hunks: [{ cls: 'restricted', add: ['ballsavertime = 999'] }] });
    // Flag only: the score still went in.
    expect(h.captures[0]).toMatchObject({ outcome: 'ingested', score: 1089510 });
  });

  it('F5 (B5.2): no sidecar means the embedded script ran, and no `script_diff` is sent', async () => {
    const h = harness({}, { registry: createStaticRegistry(RIG_REGISTRY), env: {} });
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.fs.put(MM_PATH, MM_VPX);
    await h.witness.start();
    await h.flush();
    await h.launch();
    await h.flush();
    await h.playFor(300_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.paths('/score')[0]?.params['script_diff']).toBeUndefined();
    expect(h.captures[0]?.detail).toMatch(/script: the table's own script, no change from the embedded script/);
  });

  it('VR (0.2.10): no sample → no play_device on the wire (ArcAid reads the monitor)', async () => {
    const h = harness({}, { vrProbe: { sample: async () => null } });
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.fs.put(MM_PATH, MM_VPX);
    h.fs.put(EXE, EXE_BYTES);
    h.fs.put(DLL_PATH, DLL_BYTES);
    await h.witness.start();
    await h.flush();
    await h.launch();
    await h.flush();
    expect(h.witness.status().currentAttestation).toMatchObject({ vr: null });
    await h.playFor(300_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures[0]).toMatchObject({ outcome: 'ingested' });
    expect(h.paths('/score')[0]?.params ?? {}).not.toHaveProperty('play_device');
    expect(h.captures[0]?.detail).not.toMatch(/played/);
  });

  it('a check-in that fails is an error, not a crash; a 401 reads "unpaired by ArcAid"; VPX open suppresses it', async () => {
    const h = harness({}, { nvSettleMs: 0 });
    await h.fs.mkdir('/nv');
    h.setRespond((path) => (path.endsWith('/checkin') ? { status: 401, body: { ok: false } } : { status: 200, body: { ok: true } }));
    await h.witness.start();
    await h.flush();
    expect(h.paths('/checkin')).toHaveLength(1);
    expect(h.witness.status()).toMatchObject({ lastCheckinAt: null, sendingTo: null, lastError: 'unpaired by ArcAid' });

    // ArcAid recovers while a table is open: the next heartbeat clears the error but does not check in.
    h.setRespond((path) => (path.endsWith('/checkin') ? { status: 200, body: { ok: true, ts: 't', sendingTo: 'Room / T' } } : { status: 200, body: { ok: true } }));
    await h.launch();
    h.clock.advance(120_000);
    await h.flush();
    expect(h.paths('/checkin')).toHaveLength(1);
    expect(h.witness.status().lastError).toBeNull();

    // ... and checks in once the table is gone, with the routing line.
    await h.exit();
    expect(h.paths('/checkin')).toHaveLength(2);
    expect(h.witness.status()).toMatchObject({ sendingTo: 'Room / T', lastCheckinAt: new Date(h.clock.now()).toISOString() });
  });

  it('skips a two-player game whole (report still posted), and an unchanged .nv as no new game', async () => {
    const h = harness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch();
    await h.playFor(100_000);
    h.fs.put('/nv/mm_109c.nv', mmTwoPlayers);
    await h.exit();
    expect(h.captures[0]).toMatchObject({ outcome: 'skipped', players: 2, score: 1089510, rom: 'mm_109c', detail: expect.stringMatching(/multi-player/) });
    expect(h.paths('/score')).toHaveLength(0);
    expect(h.paths('/report')).toHaveLength(2); // launch + exit

    // next session: VPinMAME rewrites the file (new mtime) but nobody played
    await h.launch(MM_CMD, 11);
    await h.playFor(100_000);
    h.fs.put('/nv/mm_109c.nv', mmTwoPlayers);
    await h.exit();
    expect(h.captures[1]).toMatchObject({ outcome: 'skipped', detail: expect.stringMatching(/no new game/) });
    expect(h.paths('/report')).toHaveLength(4);
  });

  it('B26.4: nothing is guessed from the clock: a game played across local midnight on a WPC machine with no count from the ROM is not flagged, and no setting is reported without a live table', async () => {
    const DAY = 86_400_000;
    // Whatever this machine's time zone, a clock that runs a whole day during the game passes a local midnight.
    const clock = new ManualClock(1_760_000_000_000);
    const logs: string[] = [];
    const h = harness({}, { clock, log: (l) => logs.push(l) });
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch();
    expect(h.witness.midnightSetting()).toBeNull();
    await h.playFor(DAY + 100_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures[0]).toMatchObject({ outcome: 'ingested', rom: 'mm_109c', score: 1089510 });
    expect(logs.some((l) => l.includes('Midnight Madness'))).toBe(false);
    expect(h.captures[0]?.detail).not.toContain('Midnight Madness');
    // B26.6: the companion still guesses nothing; it sends the clock's offset (basic mode too) and ArcAid applies the
    // tournament's rule. A machine without the mode sends no `midnight`.
    const params = h.paths('/score')[0]?.params ?? {};
    expect(Number(params['utc_offset'])).toBe(utcOffsetMinutes(1_760_000_000_000));
    expect('midnight' in params).toBe(false);
  });

  it('B26.7: basic mode on a ROM with the audit: a sitting in which the count did not move says the mode did not run; one in which it went up says so, without naming the game', async () => {
    // congo_21: game over at 135, players at 946, ball at 947, player 1's score (BCD) at 5792, audit B.4 31 at 6857, A.2 14 at 7265.
    const congoNv = (score: number, count: number): Uint8Array => {
      const b = new Uint8Array(0x3000);
      b[135] = 1;
      b[946] = 1;
      b[947] = 1;
      const digits = String(score).padStart(12, '0');
      for (let i = 0; i < 6; i++) b[5792 + i] = Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16);
      b[6859] = count;
      b[7266] = 1;
      return b;
    };
    const logs: string[] = [];
    const h = harness({}, { log: (l) => logs.push(l) });
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/congo_21.nv', congoNv(1_000_000, 3));
    await h.witness.start();
    await h.launch();
    await h.playFor(100_000);
    h.fs.put('/nv/congo_21.nv', congoNv(52_000_000, 3));
    await h.exit();
    expect(h.captures[0]).toMatchObject({ outcome: 'ingested', rom: 'congo_21', score: 52_000_000 });
    expect(JSON.parse(String(h.paths('/score')[0]?.params['midnight']))).toEqual({ setting: 'on', adjustment: 'A.2 14 Special Mode', ran: false });
    expect(h.captures[0]?.detail).not.toContain('Midnight Madness');

    await h.launch();
    await h.playFor(100_000);
    h.fs.put('/nv/congo_21.nv', congoNv(77_000_000, 4));
    await h.exit();
    expect(h.captures[1]).toMatchObject({ outcome: 'ingested', rom: 'congo_21', score: 77_000_000 });
    expect(JSON.parse(String(h.paths('/score')[1]?.params['midnight']))).toEqual({ setting: 'on', adjustment: 'A.2 14 Special Mode', ran_span: true });
    expect(h.captures[1]?.detail).toContain('Midnight Madness ran while this table was open');
    expect(logs.some((l) => l.includes('Congo') && l.includes('Midnight Madness ran while this table was open'))).toBe(true);
  });

  it('skips when no .nv changed (original table) and when the ROM has no map', async () => {
    const h = harness({}, { nvSettleMs: 0 });
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch('"C:\\VPX\\VPinballX64.exe" -Play "C:\\t\\Iron Maiden LOTB (Original 2020).vpx"');
    await h.playFor(60_000);
    await h.exit();
    expect(h.captures[0]).toMatchObject({ table: 'Iron Maiden LOTB (Original 2020)', rom: null, outcome: 'skipped', detail: expect.stringMatching(/no \.nv changed/) });

    await h.launch('"C:\\VPX\\VPinballX64.exe" -Play "C:\\t\\Mystery.vpx"', 12);
    await h.playFor(60_000);
    h.fs.put('/nv/zzz_999.nv', mmAfter);
    await h.exit();
    expect(h.captures).toHaveLength(2);
    expect(h.captures[1]).toMatchObject({ table: 'Mystery', rom: 'zzz_999', outcome: 'skipped', detail: expect.stringMatching(/no map for ROM zzz_999/) });
  });

  it('a 401 marks the capture rejected and the device "unpaired by ArcAid" but keeps the token', async () => {
    const h = harness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.setRespond(() => ({ status: 401, body: { ok: false } }));
    await h.witness.start();
    await h.launch();
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures[0]).toMatchObject({ outcome: 'rejected', score: 1089510, detail: expect.stringMatching(/unpaired by ArcAid/) });
    expect(h.witness.status().lastError).toBe('unpaired by ArcAid');
    expect(h.settings.token).toBe('tok');
    expect(h.witness.status().paired).toBe(true);
  });

  it('queues when ArcAid is unreachable and upgrades the capture when the retry lands', async () => {
    const h = harness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.setRespond(() => new TypeError('fetch failed'));
    await h.witness.start();
    await h.launch();
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures[0]).toMatchObject({ outcome: 'queued', score: 1089510 });
    expect(h.witness.status().queued).toBe(3); // launch report + exit report + score
    expect(h.fs.has('/data/witness-queue.jsonl')).toBe(true);

    h.setRespond((path) => (path.endsWith('/score') ? { status: 200, body: { ok: true, status: 'global' } } : { status: 200, body: { ok: true } }));
    // The launch report has been retrying since launch (backoff grown past 5 s); the cap is 10 min.
    h.clock.advance(10 * 60_000);
    await h.flush();
    expect(h.witness.status().queued).toBe(0);
    expect(h.captures).toHaveLength(2);
    expect(h.captures[1]).toMatchObject({ outcome: 'ingested', detail: expect.stringMatching(/Global Scoreboard/) });
    expect(h.witness.status().lastCapture?.outcome).toBe('ingested');
    expect(h.fs.has('/data/witness-queue.jsonl')).toBe(false);
  });

  it('pairs with a code (type=desktop), stores the token, then heartbeats; unpair forgets it', async () => {
    const h = harness({ token: null });
    await h.fs.mkdir('/nv');
    h.setRespond((path) => (path.endsWith('/pair') ? { status: 200, body: { ok: true, token: 'tok_new' } } : { status: 200, body: { ok: true } }));
    await h.witness.start();
    await h.flush();
    expect(h.calls).toHaveLength(0); // unpaired: no heartbeat
    expect(h.witness.status().paired).toBe(false);

    await h.witness.pair('abc234');
    await h.flush();
    expect(h.settings.token).toBe('tok_new');
    expect(h.witness.status().paired).toBe(true);
    expect(h.calls[0]).toMatchObject({ path: '/api/witness/pair', params: { code: 'ABC234', device: 'dev-1', username: 'OWNER-PC', type: 'desktop' }, token: undefined });
    expect(h.calls[1]).toMatchObject({ path: '/api/witness/heartbeat', token: 'tok_new' });
    expect(h.calls[2]).toMatchObject({ path: '/api/witness/checkin', token: 'tok_new' });
    // This server answered the check-in without a routing line: checked in, nothing to show.
    expect(h.witness.status()).toMatchObject({ sendingTo: null, lastCheckinAt: expect.any(String) });

    await h.witness.unpair();
    expect(h.settings.token).toBeNull();
    expect(h.witness.status().paired).toBe(false);
    h.clock.advance(120_000);
    await h.flush();
    expect(h.paths('/heartbeat')).toHaveLength(1);
  });

  it('rejects a bad pairing code with the server message and posts nothing while unpaired', async () => {
    const h = harness({ token: null });
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.setRespond((path) => (path.endsWith('/pair') ? { status: 400, body: { ok: false, error: 'That pairing code is not valid', code: 'CODE_INVALID' } } : { status: 200 }));
    await h.witness.start();
    await expect(h.witness.pair('nope')).rejects.toThrow('That pairing code is not valid');
    expect(h.witness.status().lastError).toMatch(/pairing failed: That pairing code is not valid/);

    await h.launch();
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures[0]).toMatchObject({ outcome: 'skipped', score: 1089510, detail: expect.stringMatching(/not paired with ArcAid/) });
    expect(h.calls.filter((c) => c.path.endsWith('/report') || c.path.endsWith('/score'))).toHaveLength(0);
  });

  it('resolves the nvram dir from the registry when there is no override', async () => {
    const registry = createStaticRegistry({ [`${VPM_GLOBALS_KEY}\\${NVRAM_DIRECTORY_VALUE}`.toLowerCase()]: 'C:\\VPM\\nvram' });
    const h = harness({ nvramDir: null }, { registry });
    await h.fs.mkdir('C:\\VPM\\nvram');
    await h.witness.start();
    expect(h.witness.status().nvramDir).toBe('C:\\VPM\\nvram');

    const none = harness({ nvramDir: null });
    await none.witness.start();
    expect(none.witness.status().nvramDir).toBeNull();
    await none.launch();
    await none.playFor(60_000);
    await none.exit();
    expect(none.captures[0]).toMatchObject({ outcome: 'skipped', detail: expect.stringMatching(/nvram directory not found/) });
  });

  it('maps ArcAid wire statuses onto capture outcomes', () => {
    expect(outcomeForWire('ingested').outcome).toBe('ingested');
    expect(outcomeForWire('global').outcome).toBe('ingested');
    expect(outcomeForWire('duplicate').outcome).toBe('duplicate');
    expect(outcomeForWire('global_duplicate').outcome).toBe('duplicate');
    expect(outcomeForWire('no_match').outcome).toBe('skipped');
    expect(outcomeForWire('invalid').outcome).toBe('rejected');
    expect(outcomeForWire(null).outcome).toBe('ingested');
  });

  it("B20: a play that went to Global says why it counted on no board, in ArcAid's words", () => {
    const global = outcomeForWire('global', { notCounted: 'no open game matched "Tron Legacy (Stern 2011)"' });
    expect(global.outcome).toBe('ingested');
    expect(global.detail).toBe('recorded on the Global Scoreboard; not counted for a board: no open game matched "Tron Legacy (Stern 2011)"');
    expect(outcomeForWire('global', { notCounted: '  ' }).detail).toBe('recorded on the Global Scoreboard');
    expect(outcomeForWire('no_match', { notCounted: 'played before "Tron" went up in "LA-T4" in Arcaid Witness Demo' }).detail)
      .toBe('ArcAid: no open game or catalogue entry matched this table: played before "Tron" went up in "LA-T4" in Arcaid Witness Demo');
    // An attempt refusal arrives as `not_sanctioned` too (ADR 0029): the text must not call it Sanctioned play.
    const refused = outcomeForWire('not_sanctioned', { reasons: ['no game start was reported for this score — import this table in Castcade so live mode can count attempts'], fallback: 'global' });
    expect(refused.detail).toBe('ArcAid: not counted for the tournament: no game start was reported for this score — import this table in Castcade so live mode can count attempts; recorded on the Global Scoreboard instead');
  });

  it('a Sanctioned refusal (ArcAid 2.165.0) is rejected with the reasons and says where the play went instead', () => {
    const held = outcomeForWire('not_sanctioned', { reasons: ['tilt sensitivity 10 is below the minimum 300'], fallback: 'global' });
    expect(held.outcome).toBe('rejected');
    expect(held.detail).toBe('ArcAid: not counted for the tournament: tilt sensitivity 10 is below the minimum 300; recorded on the Global Scoreboard instead');
    expect(outcomeForWire('not_sanctioned', { reasons: [], fallback: null }).detail).toBe('ArcAid: not counted for the tournament');
  });
});

describe('createWitness: editor-driven sessions (capture while VPX stays open)', () => {
  it("the owner's case: VR build without -Play, table loaded from the editor, two games, exit from the editor", async () => {
    const h = harness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    h.fs.put(`C:\\VPX\\tables\\${MB_TABLE}.vpx`, MB_VPX);
    await h.witness.start();

    // VPX has been open for an hour when the companion first sees it (process creation from CIM).
    const procStart = h.clock.now() - 3_600_000;
    await h.launch(GL_CMD, 22548, { exe: GL_EXE, startedAt: procStart, windowTitle: 'Visual Pinball' });
    expect(h.launches).toEqual([{ table: null, pid: 22548 }]);
    expect(h.witness.status()).toMatchObject({ currentTable: null, note: 'VPX is open; no table known yet', vpxExe: GL_EXE });

    h.setTitle(MB_TITLE);
    await h.poll();
    expect(h.witness.status()).toMatchObject({ currentTable: MB_TABLE, note: expect.stringMatching(/not patched|no Castcade patch/) });
    // The editor title named the table; its file was found beside the exe and identified.
    expect(h.witness.status().currentIdentity).toMatchObject({
      filePath: `C:\\VPX\\tables\\${MB_TABLE}.vpx`,
      vpsGame: { id: 'F1Skyh5h', name: 'Monster Bash' },
      vpsTable: { id: 'rxmbAdBi', label: 'VPW 1.0 · MOD, VR, FSS' },
      tableConfidence: 'exact',
      saveRev: 7,
      sha256: sha(MB_VPX),
    });

    // Player up (in-process), a game is played, the player closes: VPinMAME rewrites the .nv.
    h.setTitle('Visual Pinball Player');
    await h.poll();
    await h.playFor(120_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    const ended1 = h.clock.now();
    h.setTitle(MB_TITLE);
    await h.settle(12_000); // alive poll (3 s) notices, settle window (5 s) passes

    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({
      table: MB_TABLE,
      rom: 'mm_109c',
      players: 1,
      score: 1089510,
      launchedAt: new Date(procStart).toISOString(),
      exitedAt: new Date(ended1).toISOString(),
      outcome: 'ingested',
    });
    expect(h.captures[0]?.detail).toMatch(/table from the editor window title/);
    expect(h.captures[0]?.detail).toMatch(/captured when the player closed/);
    // The session opened in ArcAid when the editor title named the table, and closed with the capture.
    expect(h.paths('/report')[0]?.params).toEqual({ device: 'dev-1', table: MB_WIRE, launch: String(Math.floor(procStart / 1000)) });
    expect(h.paths('/report')[1]?.params).toMatchObject({ table: MB_WIRE, launch: String(Math.floor(procStart / 1000)), exit: String(Math.floor(ended1 / 1000)) });
    expect(h.paths('/report')).toHaveLength(2);
    expect(h.paths('/score')[0]?.params).toMatchObject({
      table: MB_WIRE,
      rom: 'mm_109c',
      score: '1089510',
      started: String(Math.floor(procStart / 1000)),
      ended: String(Math.floor(ended1 / 1000)),
      reason: 'exit_sample',
      // The fixture .nv is Medieval Madness's, so the ROM re-pins the game to MM while the file said Monster Bash:
      // the ROM wins (it is what actually ran), and the table is re-matched against MM's tables.
      vps_game: '-5yMpqSy',
      table_sha256: sha(MB_VPX),
      table_save_rev: '7',
    });
    expect(h.captures[0]?.identity).toMatchObject({ vpsGame: { id: '-5yMpqSy' }, gameSource: 'rom' });
    expect(h.witness.status()).toMatchObject({ currentTable: MB_TABLE, note: expect.stringMatching(/no Castcade patch|not patched/) }); // still open in the editor (basic mode: the note says so)

    // Nothing more happens while the editor idles.
    await h.settle(30_000);
    expect(h.captures).toHaveLength(1);

    // Second player session on the same table: started = the previous capture.
    h.setTitle('Visual Pinball Player');
    await h.poll();
    await h.playFor(90_000);
    h.fs.put('/nv/mm_109c.nv', mmThird);
    const ended2 = h.clock.now();
    h.setTitle(MB_TITLE);
    await h.settle(12_000);
    expect(h.captures).toHaveLength(2);
    expect(h.captures[1]).toMatchObject({
      score: 500000,
      launchedAt: new Date(ended1).toISOString(),
      exitedAt: new Date(ended2).toISOString(),
      outcome: 'ingested',
    });
    expect(h.paths('/score')[1]?.params).toMatchObject({ started: String(Math.floor(ended1 / 1000)), ended: String(Math.floor(ended2 / 1000)) });
    // The second player session was opened (player up again) on the key its capture then closed.
    expect(h.paths('/report')[2]?.params).toEqual({ device: 'dev-1', table: MB_WIRE, launch: String(Math.floor(ended1 / 1000)) });
    expect(h.paths('/report')[3]?.params).toMatchObject({ table: MB_WIRE, launch: String(Math.floor(ended1 / 1000)), exit: String(Math.floor(ended2 / 1000)) });
    // No check-in while VPX has been open (only the one at start).
    expect(h.paths('/checkin')).toHaveLength(1);

    // Quit VPX from the editor: exit event, no third capture, nothing more posted but the check-in.
    await h.exit();
    await h.settle(10_000);
    expect(h.exits).toEqual([{ table: MB_TABLE, durationSec: expect.any(Number) }]);
    expect(h.captures).toHaveLength(2);
    expect(h.paths('/score')).toHaveLength(2);
    expect(h.paths('/report')).toHaveLength(4);
    expect(h.paths('/checkin')).toHaveLength(2);
    expect(h.witness.status()).toMatchObject({ currentTable: null, note: null, sendingTo: SENDING_TO });
    expect(h.errors).toEqual([]);
  });

  it('a game captured while alive is not captured again at exit; exiting inside the settle window captures once', async () => {
    const h = harness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch(GL_CMD, 30, { exe: GL_EXE, windowTitle: MB_TITLE });
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.settle(3_000); // the alive poll has seen the change, the settle window is open
    expect(h.captures).toHaveLength(0);
    await h.exit(); // ... and VPX quits before it closes
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({ score: 1089510, outcome: 'ingested', detail: expect.stringMatching(/captured at VPX exit/) });
    await h.settle(15_000);
    expect(h.captures).toHaveLength(1);
    expect(h.paths('/score')).toHaveLength(1);
  });

  it('names the table from the ROM when neither the command line nor the title said', async () => {
    const h = harness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch(GL_CMD, 31, { exe: GL_EXE, windowTitle: 'Visual Pinball' });
    h.setTitle('Visual Pinball Player');
    await h.poll();
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    h.setTitle('Visual Pinball');
    await h.settle(12_000);
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({ table: 'Medieval Madness', rom: 'mm_109c', score: 1089510, outcome: 'ingested' });
    expect(h.captures[0]?.detail).toMatch(/derived from the ROM/);
    expect(h.paths('/score')[0]?.params).toMatchObject({ table: 'Medieval Madness', rom: 'mm_109c' });

    // An editor exit with nothing new and no table name produces an exit event and no capture.
    await h.exit();
    expect(h.exits).toEqual([{ table: null, durationSec: expect.any(Number) }]);
    expect(h.captures).toHaveLength(1);
  });

  /** B18: a TFTC install as the import leaves it (table, sidecar, manifest) and a VPX whose player is already up. */
  function playerUpHarness() {
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250 });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    const manifest = {
      tableId: TFTC_TABLE, vpxPath: TFTC_PATH, vpxSha256: null, vpxSize: MM_VPX.length, vpxMtimeMs: 0, scriptSha256: '0'.repeat(64),
      class: 'A', recipe: 'A', recipeVersion: RECIPE_VERSION, libVersion: '0.4.0', rom: 'tftc_400', sidecarPath: TFTC_SIDECAR,
      sidecarSha256: '0'.repeat(64), anchors: {}, warnings: [], renderedAt: '2026-10-29T00:00:00Z', verified: null,
    };
    h.fs.put(manifestPathFor(manifestDirFor('/data'), TFTC_TABLE), JSON.stringify(manifest));
    return h;
  }

  it('B18: started with the player already up, the table comes from the newest journal of this VPX process and live mode arms', async () => {
    const h = playerUpHarness();
    const now = h.clock.now();
    // The table loaded 30 s ago in a VPX started a minute ago (rig 2026-10-30T03:49Z: `launch null` until play ended).
    const loadedAt = now - 30_000;
    const journal = tftcJournalAt(loadedAt);
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.witness.start();
    await h.launch(`"${EXE}"`, 32, { startedAt: now - 60_000, windowTitle: 'Visual Pinball Player' });
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.launches).toEqual([{ table: TFTC_TABLE, pid: 32 }]);
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/score')[0]?.params).toMatchObject({
      table: 'Tales from the Crypt (Data East 1993)',
      rom: 'tftc_400',
      score: '2318430',
      reason: 'game_over',
      started: String(Math.floor((loadedAt + journal.gameStartT * 1000) / 1000)),
      table_sha256: sha(MM_VPX),
    });
    expect(h.captures[0]).toMatchObject({ table: TFTC_TABLE, mode: 'live', outcome: 'ingested' });
    expect(h.captures[0]?.detail).toMatch(/table from the hook's journal/);
    expect(h.errors).toEqual([]);

    // The exit line names the table too.
    await h.exit();
    await h.settle(8000);
    expect(h.exits).toEqual([{ table: TFTC_TABLE, durationSec: expect.any(Number) }]);
    expect(h.paths('/score')).toHaveLength(1);
  });

  it('B18: a journal from before this VPX process is not taken as its table', async () => {
    const h = playerUpHarness();
    const now = h.clock.now();
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(now - 24 * 3_600_000).text);
    await h.witness.start();
    await h.launch(`"${EXE}"`, 32, { startedAt: now - 60_000, windowTitle: 'Visual Pinball Player' });
    await h.poll();
    await h.flush();

    expect(h.launches).toEqual([{ table: null, pid: 32 }]);
    expect(h.witness.status()).toMatchObject({ currentTable: null, captureMode: 'basic' });
    expect(h.paths('/score')).toHaveLength(0);
    expect(h.errors).toEqual([]);
  });

  it('C14: started with a table running and no window title (VR, preview off), the table still comes from the journal', async () => {
    const h = playerUpHarness();
    const now = h.clock.now();
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(now - 30_000).text);
    await h.witness.start();
    await h.launch(`"${EXE}"`, 32, { startedAt: now - 60_000, windowTitle: '' });
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.launches).toEqual([{ table: TFTC_TABLE, pid: 32 }]);
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });
    expect(h.errors).toEqual([]);
  });

  it('C14: an editor window with no table open does not take a table from the journal', async () => {
    const h = playerUpHarness();
    const now = h.clock.now();
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(now - 30_000).text);
    await h.witness.start();
    await h.launch(`"${EXE}"`, 32, { startedAt: now - 60_000, windowTitle: 'Visual Pinball' });
    await h.poll();
    await h.flush();

    expect(h.launches).toEqual([{ table: null, pid: 32 }]);
    expect(h.errors).toEqual([]);
  });

  it('a file-association launch takes the table from the positional .vpx', async () => {
    const h = harness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch(`"${EXE}" "C:\\Tables\\${MM_TABLE}.vpx"`, 32, { windowTitle: 'Visual Pinball - [Other Name]' });
    expect(h.launches).toEqual([{ table: MM_TABLE, pid: 32 }]);
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures[0]).toMatchObject({ table: MM_TABLE, outcome: 'ingested', detail: expect.stringMatching(/table from the command line/) });
  });

  it('resolveTableName follows the documented priority', () => {
    expect(resolveTableName({ table: 'From Title', tableSource: 'title' }, 'Monster Bash', 'mb_106b')).toEqual({ table: 'From Title', source: 'title' });
    expect(resolveTableName({ table: null, tableSource: null }, 'Monster Bash', 'mb_106b')).toEqual({ table: 'Monster Bash', source: 'romname' });
    expect(resolveTableName({ table: null, tableSource: null }, null, 'mb_106b')).toEqual({ table: 'mb_106b', source: 'rom' });
    expect(resolveTableName({ table: null, tableSource: null }, null, null)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------ live mode --

const TFTC_TABLE = 'Tales from the Crypt (Data East 1993) VPW v1.22';
const TFTC_PATH = `C:\\Tables\\${TFTC_TABLE}.vpx`;
const TFTC_SIDECAR = `C:\\Tables\\${TFTC_TABLE}.vbs`;
const TFTC_CMD = `"C:\\VPX\\VPinballX64.exe" -Play "${TFTC_PATH}"`;
const TFTC_JOURNAL = '/journal/Tales_from_the_Crypt_Data_East_1993_VPW_v1.22.jsonl';
const TFTC_FIXTURE_STAMP = '"session":"2026-10-17T18:16:03"';
/** What a rendered sidecar's first lines look like: the marker the witness looks for is the `Castcade_Init` call. */
const SIDECAR_HEAD = `' --- Castcade (recipe A v0.2.0, lib 0.2.0) --- do not edit; delete this .vbs to revert to the embedded script\r\nOn Error Resume Next\r\nExecuteGlobal GetTextFile("castcade.vbs")\r\nCastcade_Init "${TFTC_TABLE}", "A", "0.2.0", "tftc_400"\r\n`;

/** The hook's local-time stamp for a clock instant (`Castcade_Stamp`). */
function hookStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** The TFTC fixture's journal with its session stamp moved to `atMs`, so it reads as this process's session. */
function tftcJournalAt(atMs: number): { text: string; gameStartT: number; gameEndT: number } {
  const lines = readJournalLines(repo('fixtures/nvram/tftc_400/2026-10-17-1.jsonl.gz'));
  const first = lines.findIndex((l) => l.includes('"event":"table_loaded"'));
  if (first < 0 || !lines[first]!.includes(TFTC_FIXTURE_STAMP)) throw new Error('fixture changed: table_loaded stamp not found');
  lines[first] = lines[first]!.replace(TFTC_FIXTURE_STAMP, `"session":"${hookStamp(atMs)}"`);
  // Ground truth for the timings comes from the detector itself (what check.py asserts in CI).
  const d = new JournalDetector({ mapFor: (rom) => (rom === 'tftc_400' ? tftcMap : null) });
  let gameStartT = -1;
  let gameEndT = -1;
  for (const l of lines) {
    for (const ev of d.feed(l)) {
      if (ev.kind === 'game_start') gameStartT = ev.t;
      if (ev.kind === 'game_end') gameEndT = ev.t;
    }
  }
  if (gameStartT < 0 || gameEndT < 0) throw new Error('fixture replay produced no game');
  return { text: lines.join('\n') + '\n', gameStartT, gameEndT };
}

/** The TFTC session cut on ball 2 and closed there (the player quit, B16): the journal ends with `table_exit`. */
function tftcQuitJournalAt(atMs: number): { text: string; quitBall: number } {
  const lines = tftcJournalAt(atMs).text.trimEnd().split('\n');
  const d = new JournalDetector({ mapFor: (rom) => (rom === 'tftc_400' ? tftcMap : null) });
  for (let i = 0; i < lines.length; i++) {
    const hit = d.feed(lines[i]!).find((ev) => ev.kind === 'current_scores' && ev.ball === 2 && (ev.scores[0] ?? 0) > 0);
    if (!hit) continue;
    const t = hit.t + 1;
    return { text: [...lines.slice(0, i + 1), `{"event":"table_exit","t":${t.toFixed(3)},"lines":${i + 2}}`].join('\n') + '\n', quitBall: 2 };
  }
  throw new Error('fixture replay never reached ball 2');
}

let tftcMap: CompiledMap;
beforeAll(async () => {
  const m = await corpus.mapFor('tftc_400');
  if (!m) throw new Error('no tftc_400 map in fixtures/maps');
  tftcMap = m;
});

describe('createWitness: live mode (a table with a Castcade sidecar posts every game from the journal)', () => {
  function liveHarness() {
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250 });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    return h;
  }

  it('arms when the Castcade block sits behind a long opening banner (AC/DC: the marker at byte 10,866)', async () => {
    const h = liveHarness();
    const banner = Array.from({ length: 200 }, () => "' ****************************************************************\r\n").join('');
    h.fs.put(TFTC_SIDECAR, banner + SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });
  });

  it('B12: a patched table whose ROM has no readable live score reads as basic on Status, with the reason', async () => {
    const h = liveHarness();
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    h.fs.put(TFTC_JOURNAL, `{"event":"table_loaded","t":0,"table":"T","recipe":"A","rom":"zz_999","lib":"0.4.0","session":"${hookStamp(h.clock.now())}","locked":false}\n`);
    await h.poll();
    await h.flush();
    const st = h.witness.status();
    expect(st.captureMode).toBe('basic');
    expect(st.note).toBe(`${TFTC_TABLE}: this machine's live score can't be read yet (no NVRAM map for this ROM). At most the last game of this session posts, when the table closes.`);
  });

  describe('C18: following a table is not reading its ball ends (Spider-Man Vault Edition, Stern SAM, the match of 2026-11-21)', () => {
    const SMAN_TABLE = 'Spider-Man Classic (Stern 2007) VPW Mod 2.1';
    const SMAN_PATH = `C:\\Tables\\${SMAN_TABLE}.vpx`;
    const SMAN_SIDECAR = `C:\\Tables\\${SMAN_TABLE}.vbs`;
    const SMAN_CMD = `"C:\\VPX\\VPinballX64.exe" -Play "${SMAN_PATH}"`;
    const SMAN_JOURNAL = '/journal/Spider-Man_Classic_Stern_2007_VPW_Mod_2.1.jsonl';
    const SMAN_STAMP = '"session":"2026-11-21T00:02:03"';
    const SAM_REASON = "on Stern SAM the end of a ball is read from the machine's balls-played audit, which this table's patch does not watch yet: Castcade finds it once the table has been played and closed once, then re-makes the patch (reopen the table). The scores and the end of the game are read; until then the host passes each turn by hand (Pass the turn)";

    /** The table as the import leaves it: the file, a sidecar, and (unless `manifest` is false) the manifest that names its ROM. */
    function smanHarness(manifest = true, logs: string[] = []) {
      const h = harness({}, { journalDir: '/journal', journalPollMs: 250, log: (line) => logs.push(line) });
      h.fs.put(SMAN_PATH, MM_VPX);
      h.fs.put(SMAN_SIDECAR, SIDECAR_HEAD.replace(TFTC_TABLE, SMAN_TABLE).replace('tftc_400', 'smanve_101') + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
      if (manifest) {
        h.fs.put(
          manifestPathFor(manifestDirFor('/data'), SMAN_TABLE),
          JSON.stringify({
            tableId: SMAN_TABLE, vpxPath: SMAN_PATH, vpxSha256: null, vpxSize: MM_VPX.length, vpxMtimeMs: 0, scriptSha256: '0'.repeat(64),
            class: 'A', recipe: 'A', recipeVersion: RECIPE_VERSION, libVersion: '0.6.0', rom: 'smanve_101', sidecarPath: SMAN_SIDECAR,
            sidecarSha256: '0'.repeat(64), anchors: {}, warnings: [], renderedAt: '2026-11-20T00:00:00Z', verified: null,
          }),
        );
      }
      return h;
    }

    /** The journal of the match night with its session stamp moved to `atMs`, so it reads as this process's session. */
    function smanJournalAt(atMs: number): string {
      const lines = readJournalLines(repo('fixtures/nvram/smanve_101/2026-11-21-1.jsonl.gz'));
      if (!lines[0]?.includes(SMAN_STAMP)) throw new Error('fixture changed: table_loaded stamp not found');
      lines[0] = lines[0].replace(SMAN_STAMP, `"session":"${hookStamp(atMs)}"`);
      return lines.join('\n');
    }

    it('the journal of that night: live, every score and the game end read, no ball end, and the status says so from the moment live mode arms', async () => {
      const logs: string[] = [];
      const h = smanHarness(true, logs);
      const events: GameEvent[] = [];
      h.witness.on('event', (ev) => events.push(ev));
      await h.witness.start();
      expect(h.witness.status()).toMatchObject({ captureMode: null, ballEnds: null, ballEndsNote: null });
      await h.launch(SMAN_CMD, 31);
      // Armed on the sidecar; VPX has written nothing yet. The lobby of a match is told at this moment (08:02:00 that
      // night, four seconds before `table_loaded`), and what it was told was "the table can report ball ends".
      await h.until(() => h.witness.status().captureMode === 'live');
      expect(h.witness.status()).toMatchObject({ currentTable: SMAN_TABLE, captureMode: 'live', ballEnds: false, ballEndsNote: SAM_REASON, note: null });

      h.fs.put(SMAN_JOURNAL, smanJournalAt(h.clock.now() + 4000));
      await h.poll();
      await h.until(() => h.captures.length === 1);
      // The game posts as it ends, as it did that night: this is live mode.
      expect(h.captures[0]).toMatchObject({ table: SMAN_TABLE, rom: 'smanve_101', players: 1, score: 10252590, mode: 'live' });
      expect(h.paths('/score')[0]?.params).toMatchObject({ rom: 'smanve_101', score: '10252590', reason: 'game_over', quit: '0' });
      // What a match heard from this table: a start, the scores, the end. Never a ball end, over three balls.
      expect([...new Set(events.map((e) => e.kind))]).toEqual(['game_start', 'current_scores', 'game_end']);
      expect(events.filter((e) => e.kind === 'ball_end')).toEqual([]);
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: false, ballEndsNote: SAM_REASON });
      expect(logs.filter((l) => l.includes("ball ends can't be read"))).toEqual([
        `witness: ${SMAN_TABLE}: ball ends can't be read on this machine (ROM smanve_101, Stern SAM: scores and the end-of-game record in NVRAM): every game posts as it ends; in a match each turn on it is passed by hand`,
      ]);
      expect(h.errors).toEqual([]);

      await h.exit();
      await h.settle(8000);
      expect(h.witness.status()).toMatchObject({ currentTable: null, captureMode: null, ballEnds: null, ballEndsNote: null });
    });

    it('without a manifest nothing is promised while the table loads: unknown until the hook names the ROM, then no', async () => {
      const h = smanHarness(false);
      await h.witness.start();
      await h.launch(SMAN_CMD, 31);
      await h.until(() => h.witness.status().captureMode === 'live');
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: null, ballEndsNote: null });
      h.fs.put(SMAN_JOURNAL, smanJournalAt(h.clock.now() + 4000).split('\n').slice(0, 4).join('\n') + '\n');
      await h.poll();
      await h.until(() => h.witness.status().ballEnds === false);
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: false, ballEndsNote: SAM_REASON });
    });

    /** C18.2: the manifest of a 0.3.3 patch that watches the ROM's balls-played audit (at 0x2440 on smanve_101). */
    function samBallManifest(h: ReturnType<typeof smanHarness>): void {
      const path = manifestPathFor(manifestDirFor('/data'), SMAN_TABLE);
      const m = JSON.parse(h.fs.text(path)!) as Record<string, unknown>;
      h.fs.put(path, JSON.stringify({ ...m, recipeVersion: '0.3.3', samBallCounter: 0x2440 }));
    }

    it('C18.2: a patch that watches the balls-played audit is promised ball ends when live mode arms and when it loads', async () => {
      const logs: string[] = [];
      const h = smanHarness(true, logs);
      samBallManifest(h);
      await h.witness.start();
      await h.launch(SMAN_CMD, 31);
      await h.until(() => h.witness.status().captureMode === 'live');
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: true, ballEndsNote: null });
      h.fs.put(SMAN_JOURNAL, smanJournalAt(h.clock.now() + 4000).replace('"recipe_version":"0.3.2"', '"recipe_version":"0.3.3"').split('\n').slice(0, 4).join('\n') + '\n');
      await h.poll();
      await h.until(() => logs.some((l) => l.includes('balls-played audit')));
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: true, ballEndsNote: null });
      // C18.4: a 0.3.3 patch journals no extra-balls audit, and the log of that load says what it costs.
      expect(logs.filter((l) => l.includes('balls-played audit'))).toEqual([
        `witness: ${SMAN_TABLE}: ball ends are read from the Stern SAM balls-played audit (ROM smanve_101, NVRAM offset 0x2440); this table loaded on a patch older than 0.3.4, which does not journal the extra-balls audit: a drain with an extra ball pending is still taken for a ball end until the table is opened again`,
      ]);
    });

    it('C18.4: a table that loads on a 0.3.4 patch says its extra balls are read', async () => {
      const logs: string[] = [];
      const h = smanHarness(true, logs);
      samBallManifest(h);
      await h.witness.start();
      await h.launch(SMAN_CMD, 31);
      await h.until(() => h.witness.status().captureMode === 'live');
      h.fs.put(SMAN_JOURNAL, smanJournalAt(h.clock.now() + 4000).replace('"recipe_version":"0.3.2"', '"recipe_version":"0.3.4"').split('\n').slice(0, 4).join('\n') + '\n');
      await h.poll();
      await h.until(() => logs.some((l) => l.includes('balls-played audit')));
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: true, ballEndsNote: null });
      expect(logs.filter((l) => l.includes('balls-played audit'))).toEqual([
        `witness: ${SMAN_TABLE}: ball ends are read from the Stern SAM balls-played audit (ROM smanve_101, NVRAM offset 0x2440); an extra ball is read from the audit after it: its drain is not a ball end`,
      ]);
    });

    it('C18.2: a table that loads on an older patch than its manifest is not promised ball ends (VPX ran the patch it had)', async () => {
      const h = smanHarness(true);
      samBallManifest(h);
      await h.witness.start();
      await h.launch(SMAN_CMD, 31);
      await h.until(() => h.witness.status().ballEnds === true);
      // The night's journal says recipe 0.3.2: that patch watches no audit, whatever the manifest says now.
      h.fs.put(SMAN_JOURNAL, smanJournalAt(h.clock.now() + 4000).split('\n').slice(0, 4).join('\n') + '\n');
      await h.poll();
      await h.until(() => h.witness.status().ballEnds === false);
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: false, ballEndsNote: SAM_REASON });
    });

    it('a machine whose ball is in NVRAM says yes (Data East), a table in basic mode says no, and its reason stays in the note', async () => {
      const h = liveHarness();
      await h.witness.start();
      await h.launch(TFTC_CMD, 31);
      // No manifest here: unknown until `table_loaded`.
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: null });
      h.fs.put(TFTC_JOURNAL, `{"event":"table_loaded","t":0,"table":"T","recipe":"A","recipe_version":"${RECIPE_VERSION}","rom":"tftc_400","lib":"0.6.0","session":"${hookStamp(h.clock.now())}","locked":false}\n`);
      await h.poll();
      await h.until(() => h.witness.status().ballEnds === true);
      expect(h.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: true, ballEndsNote: null });

      // A ROM the hook cannot read at all: basic mode, as before, with the B12 sentence in `note`.
      const b = liveHarness();
      await b.witness.start();
      await b.launch(TFTC_CMD, 31);
      b.fs.put(TFTC_JOURNAL, `{"event":"table_loaded","t":0,"table":"T","recipe":"A","rom":"zz_999","lib":"0.4.0","session":"${hookStamp(b.clock.now())}","locked":false}\n`);
      await b.poll();
      await b.until(() => b.witness.status().captureMode === 'basic');
      expect(b.witness.status()).toMatchObject({ captureMode: 'basic', ballEnds: false, ballEndsNote: null });
      expect(b.witness.status().note).toMatch(/this machine's live score can't be read yet/);

      // An original's script recipe journals its ball ends itself.
      const o = liveHarness();
      await o.witness.start();
      await o.launch(TFTC_CMD, 31);
      o.fs.put(TFTC_JOURNAL, `{"event":"table_loaded","t":0,"table":"T","recipe":"B","recipe_version":"${RECIPE_VERSION}","rom":"","lib":"0.6.0","session":"${hookStamp(o.clock.now())}","locked":false}\n`);
      await o.poll();
      await o.until(() => o.witness.status().ballEnds === true);
      expect(o.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: true, ballEndsNote: null });
    });

    describe('A17 step 3: `gamesSeen` is true only with evidence that a game on the open table would be seen (review of PR 137, finding 2)', () => {
      const loaded = (recipe: string, rom: string, atMs: number): string =>
        `{"event":"table_loaded","t":0,"table":"T","recipe":"${recipe}","recipe_version":"${RECIPE_VERSION}","rom":"${rom}","lib":"0.6.0","session":"${hookStamp(atMs)}","locked":false}\n`;
      /** The import's manifest for the original the Data East file stands in for: recipe B, whole or partial. */
      const originalManifest = (partial?: string[]): string =>
        JSON.stringify({
          tableId: TFTC_TABLE, vpxPath: TFTC_PATH, vpxSha256: null, vpxSize: MM_VPX.length, vpxMtimeMs: 0, scriptSha256: '0'.repeat(64),
          class: 'B', recipe: 'B', recipeVersion: RECIPE_VERSION, libVersion: '0.6.0', rom: null, sidecarPath: TFTC_SIDECAR,
          sidecarSha256: '0'.repeat(64), anchors: {}, warnings: [], renderedAt: '2026-11-20T00:00:00Z', verified: null, ...(partial ? { partial } : {}),
        });

      it('a machine followed without its ball ends (Stern SAM names a game start late): live, and not seen', async () => {
        const h = smanHarness(true);
        await h.witness.start();
        expect(h.witness.status()).toMatchObject({ gamesSeen: null, currentPid: null, currentVpxExe: null, vpxOpen: 0 });
        await h.launch(SMAN_CMD, 31);
        await h.until(() => h.witness.status().captureMode === 'live');
        expect(h.witness.status()).toMatchObject({ captureMode: 'live', gamesSeen: false, currentPid: 31, vpxOpen: 1 });
        h.fs.put(SMAN_JOURNAL, smanJournalAt(h.clock.now() + 4000).split('\n').slice(0, 4).join('\n') + '\n');
        await h.poll();
        await h.until(() => h.witness.status().ballEnds === false);
        expect(h.witness.status()).toMatchObject({ captureMode: 'live', gamesSeen: false });
      });

      it("a ROM machine whose ball is in NVRAM: not before this process's table_loaded was read, then yes; a journal session of an earlier process is no evidence", async () => {
        const h = liveHarness();
        await h.witness.start();
        await h.launch(TFTC_CMD, 31);
        expect(h.witness.status()).toMatchObject({ captureMode: 'live', gamesSeen: false });
        h.fs.put(TFTC_JOURNAL, loaded('A', 'tftc_400', h.clock.now()));
        await h.poll();
        await h.until(() => h.witness.status().ballEnds === true);
        expect(h.witness.status()).toMatchObject({ captureMode: 'live', gamesSeen: true, currentPid: 31, vpxOpen: 1 });
        // No table open: nothing to see.
        await h.exit();
        await h.settle(8000);
        expect(h.witness.status()).toMatchObject({ gamesSeen: null, currentPid: null, vpxOpen: 0 });

        // The journal's last table_loaded is an hour older than this VPX process: it is not this process's table.
        const old = harness({}, { journalDir: '/journal', journalPollMs: 250 });
        old.fs.put(TFTC_PATH, MM_VPX);
        old.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
        await old.witness.start();
        old.fs.put(TFTC_JOURNAL, loaded('A', 'tftc_400', old.clock.now() - 3_600_000));
        await old.launch(TFTC_CMD, 31, { startedAt: old.clock.now() });
        await old.poll();
        await old.flush();
        expect(old.witness.status()).toMatchObject({ captureMode: 'live', gamesSeen: false });
      });

      it('review of PR 139: `watching` is true only while the witness runs and has looked at the processes; while watching is paused no game is seen, and what the status names is what was open at the pause', async () => {
        const h = liveHarness();
        // A witness that was just made has looked at nothing: "no table, no VPX" is not something it knows yet.
        expect(h.witness.status()).toMatchObject({ watching: false, vpxOpen: 0 });
        expect(h.witness.watching()).toBe(false);
        await h.witness.start();
        await h.until(() => h.witness.status().watching === true);
        await h.launch(TFTC_CMD, 31);
        h.fs.put(TFTC_JOURNAL, loaded('A', 'tftc_400', h.clock.now()));
        await h.poll();
        await h.until(() => h.witness.status().gamesSeen === true);
        // The witness stopped (a restart, or Castcade quitting): the table is still named, and nothing says a game on it would be seen.
        const said: Array<boolean | null | undefined> = [];
        h.witness.on('status', (s) => said.push(s.gamesSeen));
        await h.witness.stop();
        expect(h.witness.status()).toMatchObject({ running: false, watching: false, gamesSeen: false, currentPid: 31, vpxOpen: 1 });
        expect(h.witness.status().currentTable).not.toBeNull();
        expect(said.at(-1)).toBe(false);
        expect([h.witness.watching(), h.witness.holdsVpx(31)]).toEqual([false, true]);
        // Watching again: only once it has looked.
        await h.witness.start();
        await h.until(() => h.witness.status().watching === true);
        await h.poll();
        await h.until(() => h.witness.status().gamesSeen === true);
        expect(h.witness.status()).toMatchObject({ watching: true, gamesSeen: true, currentPid: 31, vpxOpen: 1 });
      });

      it('an original: seen only when the import manifest says its patch is whole; partial, or no manifest at all, is not', async () => {
        // No manifest: the journal is read (live) and the ball ends are the recipe's, but nobody can say the patch is whole.
        const none = liveHarness();
        await none.witness.start();
        await none.launch(TFTC_CMD, 31);
        none.fs.put(TFTC_JOURNAL, loaded('B', '', none.clock.now()));
        await none.poll();
        await none.until(() => none.witness.status().ballEnds === true);
        expect(none.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: true, gamesSeen: false });

        const whole = liveHarness();
        whole.fs.put(manifestPathFor(manifestDirFor('/data'), TFTC_TABLE), originalManifest());
        await whole.witness.start();
        await whole.launch(TFTC_CMD, 31);
        // Armed, VPX has written nothing yet: still not seen.
        expect(whole.witness.status()).toMatchObject({ captureMode: 'live', gamesSeen: false });
        whole.fs.put(TFTC_JOURNAL, loaded('B', '', whole.clock.now()));
        await whole.poll();
        await whole.until(() => whole.witness.status().gamesSeen === true);
        expect(whole.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: true, gamesSeen: true });

        // A partial patch may journal no game start at all: live for the whole game, and none is ever seen.
        const partial = liveHarness();
        partial.fs.put(manifestPathFor(manifestDirFor('/data'), TFTC_TABLE), originalManifest(['no game start is journaled']));
        await partial.witness.start();
        await partial.launch(TFTC_CMD, 31);
        partial.fs.put(TFTC_JOURNAL, loaded('B', '', partial.clock.now()));
        await partial.poll();
        await partial.until(() => partial.witness.status().ballEnds === true);
        expect(partial.witness.status()).toMatchObject({ captureMode: 'live', ballEnds: true, gamesSeen: false });
      });

      it('basic mode is never seen; two VPX open are counted, and each exit names its process', async () => {
        const h = harness();
        const exits: Array<number | undefined> = [];
        /** What the witness says at the moment a process is seen gone: whether it still holds it, and how many VPX its status counts. */
        const atExit: Array<[boolean, number | undefined]> = [];
        h.witness.on('exit', (i) => {
          exits.push(i.pid);
          atExit.push([h.witness.holdsVpx(i.pid ?? -1), h.witness.status().vpxOpen]);
        });
        await h.witness.start();
        await h.launch(MM_CMD, 10);
        expect(h.witness.status()).toMatchObject({ captureMode: 'basic', gamesSeen: false, currentPid: 10, vpxOpen: 1 });
        expect([h.witness.holdsVpx(10), h.witness.holdsVpx(11)]).toEqual([true, false]);
        await h.processes([
          { pid: 10, exe: EXE, commandLine: MM_CMD, startedAt: null, windowTitle: null },
          { pid: 11, exe: EXE, commandLine: TFTC_CMD, startedAt: null, windowTitle: null },
        ]);
        expect(h.witness.status().vpxOpen).toBe(2);
        await h.processes([{ pid: 11, exe: EXE, commandLine: TFTC_CMD, startedAt: null, windowTitle: null }]);
        await h.settle(8000);
        expect(exits).toEqual([10]);
        // The process is let go of at once; the status follows when the close-time capture is done (it still counted two).
        expect(atExit).toEqual([[false, 2]]);
        expect(h.witness.status()).toMatchObject({ currentPid: 11, vpxOpen: 1 });
        // No list to compare a score with (no live table): not known, which is not "no".
        expect(h.witness.highScoreKnown(1_000_000)).toBeNull();
      });

      it("A17.14: `tableInEditor`: the journal's table_exit after this process's table_loaded puts the table in VPX's editor, the next table_loaded takes it out; basic mode, no table and a paused witness are not known", async () => {
        const h = liveHarness();
        await h.witness.start();
        expect(h.witness.status().tableInEditor).toBeNull();
        await h.launch(TFTC_CMD, 31);
        // Armed, this process's table_loaded not read yet: not known (a -Play start reads the journal before the hook writes it).
        expect(h.witness.status()).toMatchObject({ captureMode: 'live', tableInEditor: null });
        const first = loaded('A', 'tftc_400', h.clock.now());
        h.fs.put(TFTC_JOURNAL, first);
        await h.poll();
        await h.until(() => h.witness.status().tableInEditor === false);
        expect(h.witness.status()).toMatchObject({ captureMode: 'live', gamesSeen: true, tableInEditor: false, currentTable: TFTC_TABLE });
        // The player quits to the editor: the hook writes table_exit, and VPX stays open. The table is still named.
        const exit = '{"event":"table_exit","t":5.000,"lines":2,"nvram_callbacks":0,"blocked_keys":0}\n';
        h.fs.put(TFTC_JOURNAL, first + exit);
        await h.poll();
        await h.until(() => h.witness.status().tableInEditor === true);
        expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, currentPid: 31, vpxOpen: 1, captureMode: 'live', tableInEditor: true });
        // Play is pressed in the editor: a new load in the same process.
        h.fs.put(TFTC_JOURNAL, first + exit + loaded('A', 'tftc_400', h.clock.now() + 10_000));
        await h.poll();
        await h.until(() => h.witness.status().tableInEditor === false);
        expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, gamesSeen: true, tableInEditor: false });
        // Back in the editor, then watching is paused: not known.
        h.fs.put(TFTC_JOURNAL, first + exit + loaded('A', 'tftc_400', h.clock.now() + 10_000) + exit);
        await h.poll();
        await h.until(() => h.witness.status().tableInEditor === true);
        await h.witness.stop();
        expect(h.witness.status()).toMatchObject({ watching: false, tableInEditor: null });
        await h.witness.start();
        await h.until(() => h.witness.status().watching === true);
        await h.poll();
        await h.until(() => h.witness.status().tableInEditor === true);
        // VPX closes: no table, not known.
        await h.exit();
        await h.settle(8000);
        expect(h.witness.status()).toMatchObject({ currentTable: null, tableInEditor: null });

        // Basic mode (no hook journal): nobody knows.
        const b = harness();
        await b.witness.start();
        await b.launch(MM_CMD, 10);
        expect(b.witness.status()).toMatchObject({ captureMode: 'basic', tableInEditor: null });
      });
    });
  });

  it('B15: a table that loaded an older patch than this build says so once, and stays live', async () => {
    const h = liveHarness();
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    const line = (recipe: string, stamp: string) => `{"event":"table_loaded","t":0,"table":"T","recipe":"A","recipe_version":"${recipe}","rom":"tftc_400","lib":"0.4.0","session":"${stamp}","locked":false}\n`;
    h.fs.put(TFTC_JOURNAL, line('0.3.0', hookStamp(h.clock.now())));
    await h.poll();
    await h.flush();
    expect(h.witness.status().captureMode).toBe('live');
    expect(h.witness.status().note).toBe(oldPatchNote(TFTC_TABLE, '0.3.0'));
    expect(h.witness.status().note).toMatch(/older Castcade patch \(recipe 0\.3\.0; this build makes \d+\.\d+\.\d+\).*Close the table and open it again/);
    expect(h.notices.filter((n) => n.kind === 'old_patch')).toEqual([expect.objectContaining({ kind: 'old_patch', table: TFTC_TABLE, title: 'Castcade: reopen this table' })]);
  });

  it("C10: a table whose own script is Castcade's patch (the VPX editor saved it there) arms live mode without a sidecar, and the player is told once", async () => {
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250 });
    const script = crlf(VPM_SCRIPT);
    const patch = renderRecipeA(script, classifyScript(script), { tableId: TFTC_TABLE, rom: 'tftc_400', originalPath: TFTC_PATH, originalSize: 1, originalMtimeMs: 0, sidecarPath: TFTC_SIDECAR });
    h.fs.put(TFTC_PATH, buildVpx({ gameData: concat(record('LEFT', u32le(0)), floatRecord('GAVT', 1.75), codeRecord(patch.bytes), record('ENDB', new Uint8Array(0))) }));
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });
    expect(h.notices).toEqual([expect.objectContaining({ kind: 'embedded_patch', table: TFTC_TABLE, vpxPath: TFTC_PATH, title: 'Castcade: patch saved into the table', message: embeddedPatchNote(TFTC_TABLE) })]);
    expect(h.notices[0]?.message).toMatch(/the VPX editor saved it into the table. Games still post/);
    // The same table again this run: no second balloon.
    await h.exit();
    await h.launch(TFTC_CMD, 32);
    expect(h.notices).toHaveLength(1);
  });

  it('A6 (2026-10-31): VR is sampled again at table_loaded (the player started), and the attestation and status follow it', async () => {
    // The owner's rig: the table-known sample read "monitor" (OpenVR not up yet), the game then ran in the headset.
    const answers = [
      { inVr: false, runtimeLoaded: false, compositorRunning: true, vrCapableBuild: true, sampledAt: '2026-10-31T06:07:40.000Z' },
      { inVr: true, runtimeLoaded: true, compositorRunning: true, vrCapableBuild: true, sampledAt: '2026-10-31T06:07:47.000Z' },
    ];
    const sampled: number[] = [];
    const logs: string[] = [];
    const h = harness({}, {
      journalDir: '/journal',
      journalPollMs: 250,
      log: (l) => logs.push(l),
      vrProbe: {
        sample: async (pid) => {
          sampled.push(pid);
          return answers[Math.min(sampled.length - 1, answers.length - 1)]!;
        },
      },
    });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    await h.flush();
    expect(sampled).toEqual([31]);
    expect(h.witness.status().currentAttestation?.vr).toMatchObject({ inVr: false });

    const before = h.statuses.length;
    h.fs.put(TFTC_JOURNAL, `{"event":"table_loaded","t":0,"table":"T","recipe":"A","recipe_version":"${RECIPE_VERSION}","rom":"tftc_400","lib":"0.4.0","session":"${hookStamp(h.clock.now())}","locked":false}\n`);
    await h.poll();
    await h.flush();
    expect(sampled).toEqual([31, 31]);
    expect(h.witness.status().currentAttestation?.vr).toMatchObject({ inVr: true, runtimeLoaded: true });
    // The status listeners (the match host) heard it.
    expect(h.statuses.slice(before).some((s) => s.currentAttestation?.vr?.inVr === true)).toBe(true);
    expect(logs.filter((l) => l.startsWith('witness: play device'))).toEqual(['witness: play device vr_headset (vrclient loaded, compositor running)']);

    // The match host's own probe of the running process.
    await expect(h.witness.sampleVr()).resolves.toMatchObject({ inVr: true });
    expect(sampled).toEqual([31, 31, 31]);
  });

  it('A6 (2026-10-31): an unchanged answer at table_loaded logs nothing; sampleVr is null with no VPX open', async () => {
    const logs: string[] = [];
    const h = harness({}, {
      journalDir: '/journal',
      journalPollMs: 250,
      log: (l) => logs.push(l),
      vrProbe: { sample: async () => ({ inVr: true, runtimeLoaded: true, compositorRunning: true, vrCapableBuild: true, sampledAt: '2026-10-31T06:07:40.000Z' }) },
    });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    await h.witness.start();
    await expect(h.witness.sampleVr()).resolves.toBeNull();
    await h.launch(TFTC_CMD, 31);
    await h.flush();
    h.fs.put(TFTC_JOURNAL, `{"event":"table_loaded","t":0,"table":"T","recipe":"A","recipe_version":"${RECIPE_VERSION}","rom":"tftc_400","lib":"0.4.0","session":"${hookStamp(h.clock.now())}","locked":false}\n`);
    await h.poll();
    await h.flush();
    expect(h.witness.status().currentAttestation?.vr).toMatchObject({ inVr: true });
    expect(logs.filter((l) => l.startsWith('witness: play device'))).toEqual([]);
  });

  it('B15: a table on the current patch shows no note', async () => {
    const h = liveHarness();
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    h.fs.put(TFTC_JOURNAL, `{"event":"table_loaded","t":0,"table":"T","recipe":"A","recipe_version":"${RECIPE_VERSION}","rom":"tftc_400","lib":"0.4.0","session":"${hookStamp(h.clock.now())}","locked":false}\n`);
    await h.poll();
    await h.flush();
    expect(h.witness.status()).toMatchObject({ captureMode: 'live', note: null });
    expect(h.notices).toEqual([]);
  });

  it('D1.1: the game on screen follows the journal (table, start, scores with player and ball, end), and clears at exit', async () => {
    const h = liveHarness();
    const seen: (LiveGame | null)[] = [];
    h.witness.on('game', (g) => seen.push(g));
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(h.clock.now() + 4000).text);
    await h.poll();
    await h.flush();
    await h.flush();

    expect(seen[0]).toEqual({ table: TFTC_TABLE, inGame: false, scores: [], player: null, ball: null });
    expect(seen[1]).toEqual({ table: TFTC_TABLE, inGame: true, scores: [], player: null, ball: null });
    const during = seen.filter((g) => g?.inGame && g.scores.length > 0);
    expect(during.length).toBeGreaterThan(3);
    expect(during.every((g) => g!.player === 1 && g!.ball !== null && g!.ball >= 1)).toBe(true);
    const end = seen.find((g) => g && !g.inGame && g.scores.length > 0);
    expect(end?.scores[0]).toBe(2318430);
    expect(h.witness.liveGame()).toMatchObject({ inGame: false, scores: [2318430, 0, 0, 0] });

    await h.exit();
    await h.settle(8000);
    expect(seen.at(-1)).toBeNull();
    expect(h.witness.liveGame()).toBeNull();
  });

  it('arms on a sidecar, posts the game at game_end with the hook\'s own timing, and does not re-post the .nv at close', async () => {
    const h = liveHarness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });
    const launchedAt = h.clock.now(); // the watch saw the process on this poll; no creation time from the lister

    // The hook initialised a few seconds after the process appeared and wrote the whole session; the tail picks it up.
    const loadedAt = launchedAt + 4000;
    const journal = tftcJournalAt(loadedAt);
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.paths('/score')).toHaveLength(1);
    const started = Math.floor((loadedAt + journal.gameStartT * 1000) / 1000);
    const ended = Math.floor((loadedAt + journal.gameEndT * 1000) / 1000);
    expect(h.paths('/score')[0]?.params).toMatchObject({
      device: 'dev-1',
      table: 'Tales from the Crypt (Data East 1993)',
      rom: 'tftc_400',
      score: '2318430',
      reason: 'game_over',
      quit: '0',
      started: String(started),
      ended: String(ended),
      dur: String(ended - started),
    });
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({ table: TFTC_TABLE, rom: 'tftc_400', players: 1, score: 2318430, outcome: 'ingested', mode: 'live' });
    expect(h.captures[0]?.detail).toMatch(/live: game 1 of this session/);
    // Attestation ran at capture (the Data East map has no adjustments block, so that part is null by design).
    expect(h.captures[0]?.attestation).not.toBeNull();
    expect(h.captures[0]?.attestation?.adjustments).toBeNull();
    // The VPX session was opened once (launch report) and no score closed it yet.
    expect(h.paths('/report')).toHaveLength(1);
    expect(h.paths('/report')[0]?.params).not.toHaveProperty('exit');

    // The player closes the table: VPinMAME rewrites the .nv (the same last game). Live mode posted it already.
    h.fs.put('/nv/tftc_400.nv', mmAfter);
    await h.exit();
    await h.settle(8000);
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/report')).toHaveLength(2);
    expect(h.paths('/report')[1]?.params).toMatchObject({ table: 'Tales from the Crypt (Data East 1993)', launch: String(Math.floor(launchedAt / 1000)) });
    expect(h.paths('/report')[1]?.params).toHaveProperty('exit');
    expect(h.witness.status()).toMatchObject({ currentTable: null, captureMode: null });
    expect(h.errors).toEqual([]);
  });

  it('B16: a game quit mid-game posts with quit=1 and the ball it was quit on', async () => {
    const h = liveHarness();
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    const journal = tftcQuitJournalAt(h.clock.now() + 4000);
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.poll();
    await h.flush();
    await h.flush();
    await h.exit();
    await h.settle(8000);

    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/score')[0]?.params).toMatchObject({ reason: 'shutdown', quit: '1', quit_ball: String(journal.quitBall) });
    expect(h.captures[0]?.detail).toMatch(/abandoned on ball 2/);
  });

  it("C16.2: at a VPX exit the journal pipe is drained first, and the last lines it still held are read before anything acts on the exit", async () => {
    let land = (): void => undefined;
    const drained: string[] = [];
    const order: string[] = [];
    const h = harness({}, {
      journalDir: '/journal',
      journalPollMs: 250,
      journalDrain: async (path) => {
        drained.push(path);
        order.push('drain');
        land();
      },
    });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + 'Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n');
    h.witness.on('event', (ev) => order.push(ev.kind));
    h.witness.on('exit', () => order.push('exit'));
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    const journal = tftcQuitJournalAt(h.clock.now() + 4000);
    const all = journal.text.trimEnd().split('\n');
    // The player quits on ball 2: the last score change and `table_exit` are still in the pipe worker's queue (a slow
    // disk) when VPX is gone; they reach the file when the witness asks for the drain.
    h.fs.put(TFTC_JOURNAL, all.slice(0, -2).join('\n') + '\n');
    land = () => h.fs.put(TFTC_JOURNAL, journal.text);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(order).not.toContain('game_abandoned');
    await h.exit();
    await h.settle(8000);

    // One wait per exit (its bound is the whole wait), asked before anything else.
    expect(drained).toEqual([TFTC_JOURNAL]);
    // The held lines' game events, then the exit (the match hears `table_exit` after the game's end, not before it).
    const exitAt = order.indexOf('exit');
    expect(order.slice(order.indexOf('drain'), exitAt + 1)).toEqual(['drain', 'current_scores', 'game_abandoned', 'exit']);
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/score')[0]?.params).toMatchObject({ reason: 'shutdown', quit: '1', quit_ball: String(journal.quitBall) });
  });

  it('on a limited-attempts board the game start is reported at once with a key the score repeats, and the capture carries the attempt', async () => {
    const h = liveHarness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    h.setRespond((path) =>
      path.endsWith('/attempt')
        ? { status: 200, body: { ok: true, status: 'counted', game: 'Tales from the Crypt', attempt: 2, of: 5, remaining: 3, late: false } }
        : path.endsWith('/score')
          ? { status: 200, body: { ok: true, status: 'ingested', game: 'Tales from the Crypt', attempt: { n: 2, of: 5, remaining: 3 } } }
          : { status: 200, body: { ok: true } },
    );
    await h.witness.start();
    await h.launch(TFTC_CMD, 33);
    const loadedAt = h.clock.now() + 4000;
    const journal = tftcJournalAt(loadedAt);
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.paths('/attempt')).toHaveLength(1);
    const a = h.paths('/attempt')[0]!;
    expect(a.params).toMatchObject({
      device: 'dev-1',
      table: 'Tales from the Crypt (Data East 1993)',
      rom: 'tftc_400',
      started: String(Math.floor((loadedAt + journal.gameStartT * 1000) / 1000)),
      players: '1',
    });
    expect(a.params['key']).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}#\d+$/);
    expect(a.token).toBe('tok');
    // The attempt call went out BEFORE the score (the start, not the end, is what counts).
    const order = h.calls.map((c) => c.path).filter((p) => p.endsWith('/attempt') || p.endsWith('/score'));
    expect(order).toEqual(['/api/witness/attempt', '/api/witness/score']);
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/score')[0]?.params['attempt']).toBe(a.params['key']);
    expect(h.captures[0]).toMatchObject({ outcome: 'ingested', mode: 'live', attempt: { n: 2, of: 5, remaining: 3 } });
    expect(h.captures[0]?.detail).toMatch(/attempt 2 of 5/);
    // The Status page saw "Attempt 2 of 5" while the game ran, and nothing once it was captured.
    expect(h.statuses.some((s) => s.attempt?.state === 'counted' && s.attempt.text === 'Attempt 2 of 5')).toBe(true);
    expect(h.witness.status().attempt).toBeNull();
    expect(h.errors).toEqual([]);
  });

  it('B21: a start refused because Start attempts was not pressed says so on Status (needsStart), and the score still posts', async () => {
    const h = liveHarness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    h.setRespond((path) =>
      path.endsWith('/attempt')
        ? { status: 200, body: { ok: true, status: 'no_match', game: 'Tales from the Crypt', attempt: null, of: null, remaining: null, late: false, reason: 'you have not pressed Start attempts for this table on Arcaid yet — this play used no attempt' } }
        : { status: 200, body: { ok: true, status: 'global', game: 'Tales from the Crypt' } },
    );
    await h.witness.start();
    await h.launch(TFTC_CMD, 37);
    const loadedAt = h.clock.now() + 4000;
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(loadedAt).text);
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.paths('/attempt')).toHaveLength(1);
    const shown = h.statuses.find((s) => s.attempt?.needsStart);
    expect(shown?.attempt).toMatchObject({ state: 'no_match', needsStart: true, game: 'Tales from the Crypt', text: 'This table needs Start attempts: press the button on Status, then start a new game.' });
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.errors).toEqual([]);
  });

  it('B21: Start attempts with a live table loaded sends the identity its game start would send', async () => {
    const logs: string[] = [];
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250, log: (l) => logs.push(l) });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    h.setRespond((path) =>
      path.endsWith('/attempt-start')
        ? { status: 200, body: { ok: true, status: 'started', started: [{ game: 'Tales from the Crypt', gameId: 'g1', tournamentId: 't1', startedTs: 1, alreadyStarted: false }], sendingTo: 'Room / Event · 5 OF 5 ATTEMPTS LEFT' } }
        : { status: 200, body: { ok: true } },
    );
    await h.witness.start();
    await h.launch(TFTC_CMD, 38);
    h.fs.put(TFTC_JOURNAL, `{"event":"table_loaded","t":0,"table":"T","recipe":"A","rom":"tftc_400","lib":"0.4.0","session":"${hookStamp(h.clock.now())}","locked":false}\n`);
    await h.poll();
    await h.flush();

    const st = await h.witness.startAttempts();
    expect(h.paths('/attempt-start')).toHaveLength(1);
    expect(h.paths('/attempt-start')[0]).toMatchObject({ token: 'tok', params: { device: 'dev-1', table: 'Tales from the Crypt (Data East 1993)', rom: 'tftc_400', vps_game: 'fXaQ33KC' } });
    expect(st.attemptStart).toMatchObject({ status: 'started', text: 'Start attempts pressed for Tales from the Crypt' });
    expect(st.sendingTo).toBe('Room / Event · 5 OF 5 ATTEMPTS LEFT');
    expect(logs.filter((l) => l.startsWith('witness: start attempts'))).toEqual(['witness: start attempts for Tales from the Crypt (Data East 1993): started (Start attempts pressed for Tales from the Crypt)']);
  });

  it("B19: the game start carries the ROM's VPS game, not the file's: the identity is pinned at table_loaded", async () => {
    // The file at TFTC_PATH is MM_VPX, whose TableInfo says Medieval Madness: resolved from the file alone the
    // identity is MM (-5yMpqSy), the ROM in the journal says Tales from the Crypt (fXaQ33KC). Krobs' Tron did
    // the same with VPS's 2016 original, and ArcAid matched the start to nothing (2026-10-29).
    const logs: string[] = [];
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250, log: (l) => logs.push(l) });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    h.setRespond((path) =>
      path.endsWith('/attempt')
        ? { status: 200, body: { ok: true, status: 'counted', game: 'Tales from the Crypt', attempt: 1, of: 5, remaining: 4, late: false } }
        : { status: 200, body: { ok: true, status: 'ingested', game: 'Tales from the Crypt' } },
    );
    await h.witness.start();
    await h.launch(TFTC_CMD, 36);
    const loadedAt = h.clock.now() + 4000;
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(loadedAt).text);
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.paths('/attempt')).toHaveLength(1);
    expect(h.paths('/attempt')[0]?.params).toMatchObject({ rom: 'tftc_400', vps_game: 'fXaQ33KC' });
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/score')[0]?.params['vps_game']).toBe('fXaQ33KC');
    expect(h.captures[0]?.identity).toMatchObject({ vpsGame: { id: 'fXaQ33KC' }, gameSource: 'rom' });
    expect(logs).toContain('witness: identity pinned by ROM tftc_400: Tales from the Crypt (fXaQ33KC), was -5yMpqSy');
    expect(h.errors).toEqual([]);
  });

  it('hook 0.4.0 engine lines ride on the score as `engine`, and an in-game change is named in the capture detail', async () => {
    const h = liveHarness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    await h.witness.start();
    await h.launch(TFTC_CMD, 34);
    const loadedAt = h.clock.now() + 4000;
    const journal = tftcJournalAt(loadedAt);
    const eng = (t: number, reason: string, difficulty: number, tilt: number) =>
      `{"event":"engine","t":${t},"reason":"${reason}","difficulty":${(difficulty * 100).toFixed(4)},"slope_min":6.5000,"slope_max":6.5000,"physics_set":0,"gravity":0.9700,"friction":0.0750,"elasticity":0.2500,"elasticity_falloff":0.0000,"scatter":0.0000,"nudge_time":5.0000,"nudge":{"xmax":700,"ymax":700,"xgain":115,"ygain":115,"dead_zone":0,"tilt":${tilt}}}`;
    const lines = journal.text.split('\n');
    const tOf = (l: string) => Number(/"t":([\d.]+)/.exec(l)?.[1] ?? 'NaN');
    const mid = (journal.gameStartT + journal.gameEndT) / 2;
    const out: string[] = [];
    let placedInit = false;
    let placedChange = false;
    for (const l of lines) {
      if (!placedInit && l.includes('"event":"table_loaded"')) {
        out.push(l, eng(0.5, 'init', 0.2, 400));
        placedInit = true;
        continue;
      }
      if (!placedChange && Number.isFinite(tOf(l)) && tOf(l) > mid) {
        out.push(eng(mid, 'key', 0.8, 400));
        placedChange = true;
      }
      out.push(l);
    }
    expect(placedInit && placedChange).toBe(true);
    h.fs.put(TFTC_JOURNAL, out.join('\n'));
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.paths('/score')).toHaveLength(1);
    const wire = JSON.parse(h.paths('/score')[0]?.params['engine'] ?? 'null') as { start: { difficulty: number; nudge: { tilt: number } } | null; changes: { t: number; difficulty: number }[] };
    expect(wire.start).toMatchObject({ difficulty: 0.2, nudge: { tilt: 400 } });
    expect(wire.changes).toHaveLength(1);
    expect(wire.changes[0]).toMatchObject({ difficulty: 0.8 });
    expect(h.captures[0]?.attestation?.engine?.changes).toHaveLength(1);
    expect(h.captures[0]?.detail).toMatch(/CHANGED DURING THE GAME \(1 change, last at \+\d+ s\): difficulty 20% → 80%/);
    expect(h.errors).toEqual([]);
  });

  /** B7.3: a live harness whose controller the test plays; `pads` are the readers started. */
  function padHarness(ini = '[Player]\nInputApi = 1\n') {
    const pads: { on: (b: PadBatch) => void; end: (why: string) => void; stopped: boolean }[] = [];
    const h = harness({}, {
      journalDir: '/journal',
      journalPollMs: 250,
      padReader: (on, end) => {
        const pad = { on, end, stopped: false };
        pads.push(pad);
        return { stop: () => void (pad.stopped = true) };
      },
    });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + 'Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n');
    h.fs.put('C:\\VPX\\VPinballX.ini', ini);
    return { h, pads };
  }
  /** The journal up to its game's start, and the rest of it. */
  const splitAtStart = (journal: { text: string; gameStartT: number }) => {
    const lines = journal.text.split('\n');
    const cut = lines.findIndex((l) => Number(/"t":([\d.]+)/.exec(l)?.[1] ?? 'NaN') > journal.gameStartT);
    return lines.slice(0, cut).join('\n') + '\n';
  };

  it('B7.3: a tilt held during the game rides on the score as `nudge`, and the reader stops with the table', async () => {
    const { h, pads } = padHarness();
    await h.fs.mkdir('/nv');
    await h.witness.start();
    await h.launch(TFTC_CMD, 34);
    const loadedAt = h.clock.now() + 4000;
    const journal = tftcJournalAt(loadedAt);
    h.fs.put(TFTC_JOURNAL, splitAtStart(journal));
    await h.poll();
    await h.flush();
    expect(pads).toHaveLength(1);
    const start = loadedAt + journal.gameStartT * 1000;
    const end = loadedAt + journal.gameEndT * 1000;
    for (let t = start - 1000; t < end + 1000; t += 250) {
      const held = t >= start + 5000 && t < start + 9000;
      pads[0]!.on({ t: t + 250, connected: true, samples: [{ t, lx: 0, ly: held ? 20000 : 0, rx: 0, ry: 0, buttons: (t / 250) & 1, lt: 0, rt: 0 }] });
    }
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.paths('/score')).toHaveLength(1);
    const wire = JSON.parse(h.paths('/score')[0]?.params['nudge'] ?? 'null') as { seen: number; holds: number; held: number; flag: string };
    expect(wire).toMatchObject({ v: 1, state: 'measured', seen: 1, holds: 1 });
    expect(wire.held).toBeCloseTo(4, 0);
    expect(h.captures[0]?.detail).toMatch(/HELD TILT: controller held tilted once on ball 1, 4\.\d s in all/);
    expect(h.captures[0]?.attestation?.tilt?.holds).toHaveLength(1);
    expect(h.captures[0]?.outcome).toBe('ingested');
    await h.exit();
    await h.settle(8000);
    expect(pads[0]!.stopped).toBe(true);
    expect(h.errors).toEqual([]);
  });

  it('B7.3: a controller VPX does not read through XInput is not followed, and the score says so', async () => {
    const { h, pads } = padHarness('[Player]\nInputApi = 0\n');
    await h.fs.mkdir('/nv');
    await h.witness.start();
    await h.launch(TFTC_CMD, 34);
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(h.clock.now() + 4000).text);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(pads).toHaveLength(0);
    expect(JSON.parse(h.paths('/score')[0]?.params['nudge'] ?? 'null')).toMatchObject({ state: 'unsupported' });
  });

  it('B7.3: a reader that stops is started again twice, then the score says it was not read', async () => {
    const { h, pads } = padHarness();
    await h.fs.mkdir('/nv');
    await h.witness.start();
    await h.launch(TFTC_CMD, 34);
    const journal = tftcJournalAt(h.clock.now() + 4000);
    h.fs.put(TFTC_JOURNAL, splitAtStart(journal));
    await h.poll();
    for (let n = 0; n < 4; n++) {
      pads.at(-1)!.end('exit 1');
      await h.settle(6000);
    }
    expect(pads).toHaveLength(3);
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(JSON.parse(h.paths('/score')[0]?.params['nudge'] ?? 'null')).toEqual({ v: 1, state: 'failed', why: 'the controller reader stopped' });
  });

  it('B6.1: how the score moved rides on the score as `score_plausibility` (facts, no flag on a clean game)', async () => {
    const h = liveHarness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    await h.witness.start();
    await h.launch(TFTC_CMD, 34);
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(h.clock.now() + 4000).text);
    await h.poll();
    await h.flush();
    await h.flush();

    expect(h.paths('/score')).toHaveLength(1);
    const wire = JSON.parse(h.paths('/score')[0]?.params['score_plausibility'] ?? 'null') as { samples: number; step: number; off_step: number; largest: { points: number; ball: number }; flag: string | null };
    expect(wire).toMatchObject({ step: 10, off_step: 0, flag: null, largest: { points: 600000, ball: 3 } });
    expect(wire.samples).toBeGreaterThan(0);
    expect(h.captures[0]?.detail).toMatch(/score plausibility: \d+ changes, largest jump \+600,000 on ball 3, all in steps of 10/);
    expect(h.errors).toEqual([]);
  });

  it('a second table loaded from the editor in the same VPX process arms its own live mode; its sidecar is not judged by the first table\'s manifest', async () => {
    // 2026-10-26 on the owner's rig: AC/DC played and posted, then Walking Dead opened from the editor. The
    // AC/DC session kept its live state, Walking Dead's hash was checked against AC/DC's manifest, and its
    // good sidecar was renamed .stale; its game was then dropped as "AC/DC: .nv rewritten, not re-posting".
    const drained: string[] = [];
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250, journalDrain: async (p) => drained.push(p) });
    const tftcPath = `C:\\VPX\\tables\\${TFTC_TABLE}.vpx`;
    const mbPath = `C:\\VPX\\tables\\${MB_TABLE}.vpx`;
    h.fs.put(tftcPath, MM_VPX);
    h.fs.put(tftcPath.replace(/\.vpx$/, '.vbs'), SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    h.fs.put(mbPath, MB_VPX);
    h.fs.put(mbPath.replace(/\.vpx$/, '.vbs'), SIDECAR_HEAD.replace(TFTC_TABLE, MB_TABLE) + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    // The first table's manifest pins its own file (the import wrote it); the second table's file differs.
    h.fs.put('/data/tables/Tales_from_the_Crypt_Data_East_1993_VPW_v1.22.json', JSON.stringify({
      tableId: TFTC_TABLE, vpxPath: tftcPath, vpxSha256: sha(MM_VPX), vpxSize: MM_VPX.length, vpxMtimeMs: 0, scriptSha256: 'x', class: 'A',
      recipe: 'A', recipeVersion: '0.3.1', libVersion: '0.4.0', rom: 'tftc_400', sidecarPath: tftcPath.replace(/\.vpx$/, '.vbs'), sidecarSha256: 'x',
      anchors: {}, warnings: [], renderedAt: '2026-10-26T00:00:00Z', verified: null,
    }));
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    await h.witness.start();
    await h.launch(GL_CMD, 54240, { exe: GL_EXE, startedAt: h.clock.now() - 60_000, windowTitle: 'Visual Pinball' });

    h.setTitle(`Visual Pinball - [${TFTC_TABLE}]`);
    await h.poll();
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(h.clock.now() + 1000).text);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(h.paths('/score')).toHaveLength(1);

    h.setTitle(MB_TITLE);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(h.witness.status()).toMatchObject({ currentTable: MB_TABLE, captureMode: 'live' });
    // C16.2: the first table's journal was drained once, at the switch, before it was read to its end.
    expect(drained).toEqual([TFTC_JOURNAL]);
    expect(h.fs.has(mbPath.replace(/\.vpx$/, '.vbs'))).toBe(true);
    expect(h.fs.has(mbPath.replace(/\.vpx$/, '.vbs.stale'))).toBe(false);
    expect(h.errors).toEqual([]);

    // Back to the first table: its journal is tailed from the top again, and the game it already posted stays posted once.
    h.setTitle(`Visual Pinball - [${TFTC_TABLE}]`);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.errors).toEqual([]);
  });

  it('ignores an earlier session left in the same journal file, and falls back to basic mode when no game follows', async () => {
    const h = liveHarness();
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    // Residue from yesterday's session (a whole game) is already in the file when the table launches.
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(h.clock.now() - 24 * 3_600_000).text);
    await h.witness.start();
    await h.launch(TFTC_CMD, 32);
    await h.poll();
    await h.flush();
    expect(h.witness.status().captureMode).toBe('live');
    expect(h.paths('/score')).toHaveLength(0);

    // Nothing live was captured, so the .nv at close is still the one capture (basic mode as before).
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    await h.settle(8000);
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/score')[0]?.params).toMatchObject({ reason: 'exit_sample', score: '1089510' });
    expect(h.captures[0]?.mode).toBe('basic');
  });

  /** B17: the first run posts the journal's game for a VPX process that started a minute ago; returns what a restart needs. */
  async function firstRunPosts() {
    const h = liveHarness();
    const startedAt = h.clock.now() - 60_000;
    const loadedAt = h.clock.now() - 30_000;
    const journal = tftcJournalAt(loadedAt);
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.witness.start();
    await h.launch(TFTC_CMD, 32, { startedAt });
    await h.poll();
    await h.flush();
    await h.flush();
    expect(h.paths('/score')).toHaveLength(1);
    const key = `${TFTC_TABLE}@${hookStamp(loadedAt)}#${Math.round(journal.gameStartT * 1000)}`;
    expect(h.fs.text('/data/' + POSTED_GAMES_FILE)).toContain(JSON.stringify(key));
    // Castcade closes; VPX stays open.
    await h.witness.stop();
    return { h, startedAt, journal };
  }

  it('B17: a Castcade restart while VPX stays open does not re-post the games an earlier run posted; a new session still posts', async () => {
    const { h, startedAt, journal } = await firstRunPosts();

    // The restart: a new witness over the same files, the same VPX process (pid and creation time).
    const h2 = harness({}, { fs: h.fs, journalDir: '/journal', journalPollMs: 250 });
    await h2.witness.start();
    await h2.launch(TFTC_CMD, 32, { startedAt });
    await h2.poll();
    await h2.flush();
    await h2.flush();
    expect(h2.paths('/score')).toHaveLength(0);
    expect(h2.witness.status().captureMode).toBe('live');

    // The player opens the table again in the same process: a new session in the same file posts.
    const loadedAt2 = h2.clock.now();
    const next = tftcJournalAt(loadedAt2);
    h.fs.put(TFTC_JOURNAL, journal.text + next.text);
    await h2.poll();
    await h2.flush();
    await h2.flush();
    expect(h2.paths('/score')).toHaveLength(1);
    const started = Math.floor((loadedAt2 + next.gameStartT * 1000) / 1000);
    const ended = Math.floor((loadedAt2 + next.gameEndT * 1000) / 1000);
    expect(h2.paths('/score')[0]?.params).toMatchObject({
      device: 'dev-1',
      table: 'Tales from the Crypt (Data East 1993)',
      rom: 'tftc_400',
      score: '2318430',
      reason: 'game_over',
      started: String(started),
      ended: String(ended),
    });
    expect(h2.errors).toEqual([]);
    await h2.witness.stop();
  });

  it('B17: after a restart that replayed only posted games, the .nv rewrite at close does not post the last one either', async () => {
    const { h, startedAt } = await firstRunPosts();
    const h2 = harness({}, { fs: h.fs, journalDir: '/journal', journalPollMs: 250 });
    await h.fs.mkdir('/nv');
    // Explicit mtimes: the shared fs would stamp both writes with the first run's stopped clock.
    h.fs.put('/nv/mm_109c.nv', mmBefore, h2.clock.now());
    await h2.witness.start();
    await h2.launch(TFTC_CMD, 32, { startedAt });
    await h2.poll();
    await h2.flush();
    await h2.playFor(60_000);
    // VPinMAME rewrites the .nv as the table closes: the game the earlier run posted, again.
    h.fs.put('/nv/mm_109c.nv', mmAfter, h2.clock.now());
    await h2.exit();
    await h2.settle(8000);
    expect(h2.paths('/score')).toHaveLength(0);
    await h2.witness.stop();
  });

  it('B17: a game that was never posted (Castcade was not running) still posts after a restart', async () => {
    const h = liveHarness();
    const startedAt = h.clock.now() - 60_000;
    // VPX ran and the game was played while no Castcade was running: the journal holds it, the posted file does not.
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(h.clock.now() - 30_000).text);
    expect(h.fs.text('/data/' + POSTED_GAMES_FILE)).toBeNull();
    await h.launch(TFTC_CMD, 32, { startedAt });
    await h.witness.start();
    await h.poll();
    await h.flush();
    await h.flush();
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/score')[0]?.params).toMatchObject({ table: 'Tales from the Crypt (Data East 1993)', score: '2318430', reason: 'game_over' });
    await h.witness.stop();
  });

  /** A15: the TFTC session cut in the middle of ball 2 (no table_exit: the game goes on), and the whole of it. */
  function tftcMidGameAt(atMs: number): { head: string; full: string } {
    const full = tftcJournalAt(atMs).text;
    const lines = full.trimEnd().split('\n');
    const d = new JournalDetector({ mapFor: (rom) => (rom === 'tftc_400' ? tftcMap : null) });
    for (let i = 0; i < lines.length; i++) {
      if (d.feed(lines[i]!).some((ev) => ev.kind === 'current_scores' && ev.ball === 2 && (ev.scores[0] ?? 0) > 0)) return { head: lines.slice(0, i + 1).join('\n') + '\n', full };
    }
    throw new Error('fixture replay never reached ball 2');
  }

  it('A15: a witness rebuilt in the middle of a game (a settings change) delivers no game event a second time, and the game posts once', async () => {
    const h = liveHarness();
    const startedAt = h.clock.now() - 60_000;
    const journal = tftcMidGameAt(h.clock.now() - 30_000);
    h.fs.put(TFTC_JOURNAL, journal.head);
    const first: GameEvent[] = [];
    h.witness.on('event', (ev) => first.push(ev));
    await h.witness.start();
    await h.launch(TFTC_CMD, 32, { startedAt });
    await h.poll();
    await h.flush();
    await h.flush();
    expect(first.filter((ev) => ev.kind === 'game_start')).toHaveLength(1);
    expect(first.filter((ev) => ev.kind === 'ball_end').map((ev) => ev.ball)).toEqual([1]);
    const mark = h.witness.journalMark();
    expect(mark).toMatchObject({ path: TFTC_JOURNAL, offset: expect.any(Number) });

    // The settings change: the witness host stops this witness and builds another over the same files and clock.
    await h.witness.stop();
    const h2 = harness({}, { fs: h.fs, clock: h.clock, journalDir: '/journal', journalPollMs: 250, resume: mark });
    const second: GameEvent[] = [];
    h2.witness.on('event', (ev) => second.push(ev));
    await h2.witness.start();
    await h2.launch(TFTC_CMD, 32, { startedAt });
    await h2.poll();
    await h2.flush();
    await h2.flush();
    // The journal was read again from the top: the game is on screen again, and none of it was announced again.
    expect(h2.witness.liveGame()).toMatchObject({ inGame: true, ball: 2 });
    expect(second).toEqual([]);
    expect(h2.witness.journalMark()).toEqual(mark);

    // The game goes on to its end: what is new is delivered once, and the score is posted once (not by the old witness too).
    h.fs.put(TFTC_JOURNAL, journal.full);
    await h2.poll();
    await h2.flush();
    await h2.flush();
    expect(second.some((ev) => ev.kind === 'game_start')).toBe(false);
    expect(second.filter((ev) => ev.kind === 'ball_end').map((ev) => ev.ball)).toEqual([2, 3]);
    expect(second.filter((ev) => ev.kind === 'game_end')).toHaveLength(1);
    expect(h.paths('/score').length + h2.paths('/score').length).toBe(1);
    expect(first.filter((ev) => ev.kind === 'ball_end')).toHaveLength(1);
    expect(h2.paths('/score')[0]?.params).toMatchObject({ score: '2318430', reason: 'game_over' });
    expect(h2.captures[0]?.detail).toMatch(/live: game 1 of this session/);
    expect(h2.errors).toEqual([]);
    await h2.witness.stop();
  });

  it('A15: without a mark (Castcade itself restarted) the game in progress is announced from its start, as before', async () => {
    const h = liveHarness();
    const startedAt = h.clock.now() - 60_000;
    h.fs.put(TFTC_JOURNAL, tftcMidGameAt(h.clock.now() - 30_000).head);
    const seen: GameEvent[] = [];
    const backlog: boolean[] = [];
    h.witness.on('event', (ev) => {
      seen.push(ev);
      backlog.push(h.witness.deliveringBacklog());
    });
    await h.witness.start();
    await h.launch(TFTC_CMD, 32, { startedAt });
    await h.poll();
    await h.flush();
    await h.flush();
    expect(seen.filter((ev) => ev.kind === 'game_start')).toHaveLength(1);
    // Everything so far was in the journal before this witness read it; what the hook writes from now on is not.
    expect(backlog.length).toBeGreaterThan(0);
    expect(backlog.every((b) => b)).toBe(true);
    expect(h.witness.deliveringBacklog()).toBe(false);
    const before = seen.length;
    h.fs.put(TFTC_JOURNAL, tftcMidGameAt(h.clock.now() - 30_000).full);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(seen.length).toBeGreaterThan(before);
    expect(backlog.slice(before).some((b) => b)).toBe(false);
    await h.witness.stop();
  });

  it('A15: a mark from another load of the table silences nothing', async () => {
    const h = liveHarness();
    const startedAt = h.clock.now() - 60_000;
    h.fs.put(TFTC_JOURNAL, tftcMidGameAt(h.clock.now() - 30_000).head);
    const h2 = harness({}, { fs: h.fs, clock: h.clock, journalDir: '/journal', journalPollMs: 250, resume: { path: TFTC_JOURNAL, session: hookStamp(h.clock.now() - 45_000), loaded: 0, offset: 1_000_000_000 } });
    const seen: GameEvent[] = [];
    h2.witness.on('event', (ev) => seen.push(ev));
    await h2.witness.start();
    await h2.launch(TFTC_CMD, 32, { startedAt });
    await h2.poll();
    await h2.flush();
    await h2.flush();
    expect(seen.filter((ev) => ev.kind === 'game_start')).toHaveLength(1);
    await h2.witness.stop();
  });

  it("A16.2: the open table's high-score list: a score is compared with it, and a journaled write of its bytes is announced (highScores), not as a game event", async () => {
    const logs: string[] = [];
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250, log: (l) => logs.push(l) });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    const startedAt = h.clock.now() - 60_000;
    const head = tftcMidGameAt(h.clock.now() - 30_000).head;
    expect(h.witness.highScoreQualifies(999_999_999_999)).toBe(false); // no table open
    h.fs.put(TFTC_JOURNAL, head);
    const games: GameEvent[] = [];
    const writes: { kind: string; entries: { initials: string | null; score: number | null }[] }[] = [];
    h.witness.on('event', (ev) => games.push(ev));
    h.witness.on('highScores', (ev) => writes.push(ev));
    await h.witness.start();
    await h.launch(TFTC_CMD, 32, { startedAt });
    await h.poll();
    await h.flush();
    await h.flush();
    expect(writes).toEqual([]);
    expect(h.witness.highScoreQualifies(999_999_999_999)).toBe(true);
    expect(h.witness.highScoreQualifies(1)).toBe(false);
    expect(logs.some((l) => /score 999999999999 makes the machine's high-score list \(lowest entry \d+\)/.test(l))).toBe(true);
    // The machine writes the first entry's initials (0x175A..0x175C): one delta line, as a 0.3.2 patch journals it.
    const before = games.length;
    h.fs.put(TFTC_JOURNAL, head + JSON.stringify({ event: 'nvram_delta', t: 9000, n: 3, d: [[0x175a, 0x4a, 0], [0x175b, 0x54, 0], [0x175c, 0x4d, 0]] }) + '\n');
    await h.poll();
    await h.flush();
    await h.flush();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ kind: 'high_scores_changed' });
    expect(writes[0]!.entries[0]).toMatchObject({ initials: 'JTM' });
    expect(games).toHaveLength(before);
    expect(logs.some((l) => l.includes('the machine wrote its high-score list (JTM '))).toBe(true);
    await h.witness.stop();
  });

  /** A Congo journal (congo_21: game over at 135, player 946, ball 947, player 1's score at 5792; audit B.4 31 at 6857, A.2 14 at 7265). */
  const congo = (stampMs: number, opts: { count: number; setting: number }) => {
    const buf = new Uint8Array(0x3000);
    buf[135] = 1;
    buf[6859] = opts.count;
    buf[7266] = opts.setting;
    const line = (o: object): string => JSON.stringify(o) + '\n';
    const delta = (t: number, ...d: [number, number][]): string => line({ event: 'nvram_delta', t, n: d.length, d: d.map(([i, v]) => [i, v, 0]) });
    const bcd = (score: number): [number, number][] => {
      const s = String(score).padStart(12, '0');
      return [0, 1, 2, 3, 4, 5].map((i): [number, number] => [5792 + i, Number.parseInt(s.slice(i * 2, i * 2 + 2), 16)]);
    };
    return {
      head: line({ event: 'table_loaded', t: 0, table: 'Congo', recipe: 'A', recipe_version: RECIPE_VERSION, rom: 'congo_21', lib: '0.5.1', session: hookStamp(stampMs), locked: false }) + line({ event: 'nvram_full', t: 0.5, n: buf.length, bytes: [...buf] }),
      /** One one-ball game from `t` to `score`; `count`: the audit's new value, written in the middle of it. */
      game: (t: number, score: number, count: number | null): string =>
        delta(t, [135, 0], [946, 1], [947, 1], ...bcd(0)) + delta(t + 1, ...bcd(score / 2)) + (count !== null ? delta(t + 2, [6859, count]) : '') + delta(t + 3, ...bcd(score)) + delta(t + 4, [135, 1]),
    };
  };

  it('B28: a table opened and closed with only the boot\'s false start sends no attempt and no score', async () => {
    const h = liveHarness();
    const games: GameEvent[] = [];
    h.witness.on('event', (ev) => games.push(ev));
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    const j = congo(h.clock.now(), { count: 3, setting: 1 });
    const line = (o: object): string => JSON.stringify(o) + '\n';
    const settle = async (): Promise<void> => {
      await h.poll();
      for (let i = 0; i < 6; i++) await h.flush();
    };
    // The last game's score is still in the NVRAM; then the boot of 2026-11-30T18:19:38, line for line.
    let text = j.head + line({ event: 'nvram_delta', t: 0.6, n: 1, d: [[5794, 0x86, 0]] });
    text += line({ event: 'nvram_delta', t: 2.953, n: 1, d: [[135, 85, 1]] });
    text += line({ event: 'nvram_delta', t: 3.008, n: 5, d: [[946, 85, 1], [947, 85, 1], [948, 85, 0], [949, 85, 0], [135, 170, 85]] });
    text += line({ event: 'nvram_delta', t: 3.078, n: 5, d: [[946, 0, 85], [947, 0, 85], [948, 0, 85], [949, 0, 85], [135, 0, 170]] });
    h.fs.put(TFTC_JOURNAL, text);
    await settle();
    // The line that takes it back is late. The wait runs out, and the start is still not believed: no ball is up.
    for (let i = 0; i < 16; i++) await settle();
    text += line({ event: 'nvram_delta', t: 3.375, n: 3, d: [[135, 1, 0], [946, 1, 0], [947, 1, 0]] });
    h.fs.put(TFTC_JOURNAL, text);
    await settle();
    text += line({ event: 'table_exit', t: 13.422, lines: 9, nvram_callbacks: 1175, blocked_keys: 0 });
    h.fs.put(TFTC_JOURNAL, text);
    await settle();
    await h.exit();
    await h.settle(8000);
    expect(games.filter((e) => e.kind !== 'current_scores')).toEqual([]);
    expect(h.paths('/attempt')).toEqual([]);
    expect(h.paths('/score')).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('B28: a game slow to score is reported without another line, once, with the key and the time of its own start', async () => {
    const h = liveHarness();
    const games: GameEvent[] = [];
    h.witness.on('event', (ev) => games.push(ev));
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    const loadedAt = h.clock.now();
    const j = congo(loadedAt, { count: 3, setting: 1 });
    const settle = async (): Promise<void> => {
      await h.poll();
      for (let i = 0; i < 6; i++) await h.flush();
    };
    // No score to reset (the first game ever on this table): the machine writes nothing more until the first points.
    let text = j.head + JSON.stringify({ event: 'nvram_delta', t: 5, n: 3, d: [[135, 0, 1], [946, 1, 0], [947, 1, 0]] }) + '\n';
    h.fs.put(TFTC_JOURNAL, text);
    await settle();
    expect(h.paths('/attempt')).toEqual([]);
    for (let i = 0; i < 16 && h.paths('/attempt').length === 0; i++) await settle();
    expect(h.paths('/attempt')).toHaveLength(1);
    expect(h.paths('/attempt')[0]?.params['key']).toBe(`${hookStamp(loadedAt)}#5000`);
    expect(h.paths('/attempt')[0]?.params['started']).toBe(String(Math.floor((Date.parse(hookStamp(loadedAt)) + 5000) / 1000)));
    // The first points do not report it a second time.
    text += JSON.stringify({ event: 'nvram_delta', t: 20, n: 1, d: [[5794, 0x10, 0]] }) + '\n';
    h.fs.put(TFTC_JOURNAL, text);
    await settle();
    expect(games.map((e) => e.kind)).toEqual(['game_start', 'current_scores']);
    expect(h.paths('/attempt')).toHaveLength(1);
    expect(h.errors).toEqual([]);
    await h.witness.stop();
  });

  it("B26.4: live mode on a ROM with the audit: the setting is read from the journal's NVRAM, a game in which the count goes up is flagged as a fact (log, capture detail, the midnightMadness event), a game without is not; nothing new on the wire", async () => {
    const logs: string[] = [];
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250, log: (l) => logs.push(l) });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    const ran: { kind: string; audit: string; from: number; to: number; ball: number | null }[] = [];
    const games: GameEvent[] = [];
    h.witness.on('midnightMadness', (ev) => ran.push(ev));
    h.witness.on('event', (ev) => games.push(ev));
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    expect(h.witness.midnightSetting()).toBeNull(); // the table has not loaded yet
    const j = congo(h.clock.now(), { count: 3, setting: 1 });
    const settle = async (): Promise<void> => {
      await h.poll();
      for (let i = 0; i < 6; i++) await h.flush();
    };
    let text = j.head;
    h.fs.put(TFTC_JOURNAL, text);
    const statuses = h.statuses.length;
    await settle();
    expect(h.witness.midnightSetting()).toEqual({ enabled: true, adjustment: 'A.2 14 Special Mode' });
    expect(h.statuses.length).toBeGreaterThan(statuses);
    expect(logs).toContain(`witness: ${TFTC_TABLE}: Midnight Madness is monitored on this machine (ROM congo_21, audit B.4 31 SPECIAL MODES); it is flagged when that count goes up during a game`);
    expect(logs).toContain(`witness: ${TFTC_TABLE}: Midnight Madness is ON on this table (adjustment A.2 14 Special Mode, read from the table's NVRAM)`);
    // Game 1: the count stays at 3.
    text += j.game(10, 1_000_000, null);
    h.fs.put(TFTC_JOURNAL, text);
    await settle();
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({ rom: 'congo_21', score: 1_000_000 });
    expect(h.captures[0]?.detail).not.toContain('Midnight Madness');
    expect(ran).toEqual([]);
    // Game 2: the ROM counts one during the ball.
    const before = games.length;
    text += j.game(30, 2_000_000, 4);
    h.fs.put(TFTC_JOURNAL, text);
    await settle();
    expect(ran).toEqual([{ kind: 'midnight_madness', t: 32, audit: 'B.4 31 SPECIAL MODES', from: 3, to: 4, player: 1, ball: 1 }]);
    expect(h.captures).toHaveLength(2);
    expect(h.captures[1]).toMatchObject({ rom: 'congo_21', score: 2_000_000 });
    expect(h.captures[1]?.detail).toContain('Midnight Madness ran during the game (counted by the ROM)');
    expect(logs).toContain(`witness: ${TFTC_TABLE}: Midnight Madness ran (the ROM's audit B.4 31 SPECIAL MODES went from 3 to 4 during the game, ball 1)`);
    expect(logs.filter((l) => l.endsWith(': Midnight Madness ran during the game (counted by the ROM)'))).toHaveLength(1);
    // Not a game event; the wire has the same params for both games.
    expect(games.slice(before).map((e) => e.kind).filter((k) => k !== 'current_scores')).toEqual(['game_start', 'ball_end', 'game_end']);
    const keys = (i: number) => Object.keys(h.paths('/score')[i]?.params ?? {}).sort();
    const sent = (i: number) => h.paths('/score')[i]?.params ?? {};
    expect(h.paths('/score')).toHaveLength(2);
    expect(keys(1)).toEqual(keys(0));
    // B26.6: every score says where this PC's clock stands against UTC, and what the rig knows about the mode: the
    // adjustment as it reads, and whether the ROM counted the mode during that game.
    expect(Number.isInteger(Number(sent(0)['utc_offset']))).toBe(true);
    expect(JSON.parse(String(sent(0)['midnight']))).toEqual({ setting: 'on', adjustment: 'A.2 14 Special Mode', ran: false });
    expect(JSON.parse(String(sent(1)['midnight']))).toEqual({ setting: 'on', adjustment: 'A.2 14 Special Mode', ran: true });
    // Game 3 starts clean; the operator turns the mode off between games and the reading follows.
    text += JSON.stringify({ event: 'nvram_delta', t: 50, n: 1, d: [[7266, 0, 1]] }) + '\n' + j.game(60, 3_000_000, null);
    h.fs.put(TFTC_JOURNAL, text);
    await settle();
    expect(h.witness.midnightSetting()).toEqual({ enabled: false, adjustment: 'A.2 14 Special Mode' });
    expect(JSON.parse(String(sent(2)['midnight']))).toEqual({ setting: 'off', adjustment: 'A.2 14 Special Mode', ran: false });
    expect(h.captures[2]?.detail).not.toContain('Midnight Madness');
    expect(ran).toHaveLength(1);
    expect(h.errors).toEqual([]);
    await h.witness.stop();
  });

  it("B26.4: a count read from the journal's backlog (Castcade started while the game was on) still marks that game's capture, but is not announced to a match: its ball is not known any more", async () => {
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250 });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    const startedAt = h.clock.now() - 60_000;
    const j = congo(h.clock.now() - 30_000, { count: 3, setting: 1 });
    h.fs.put(TFTC_JOURNAL, j.head + j.game(5, 2_000_000, 4));
    const ran: unknown[] = [];
    h.witness.on('midnightMadness', (ev) => ran.push(ev));
    await h.witness.start();
    await h.launch(TFTC_CMD, 32, { startedAt });
    await h.poll();
    for (let i = 0; i < 6; i++) await h.flush();
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.detail).toContain('Midnight Madness ran during the game (counted by the ROM)');
    expect(ran).toEqual([]);
    await h.witness.stop();
  });

  it('A15: paused (stop) reads nothing more of the journal; resumed (start) continues after the last line and posts the game once', async () => {
    const h = liveHarness();
    const startedAt = h.clock.now() - 60_000;
    const journal = tftcMidGameAt(h.clock.now() - 30_000);
    h.fs.put(TFTC_JOURNAL, journal.head);
    const seen: GameEvent[] = [];
    h.witness.on('event', (ev) => seen.push(ev));
    await h.witness.start();
    await h.launch(TFTC_CMD, 32, { startedAt });
    await h.poll();
    await h.flush();
    await h.flush();
    const before = seen.length;
    await h.witness.stop();
    h.fs.put(TFTC_JOURNAL, journal.full);
    await h.playFor(5000);
    expect(seen).toHaveLength(before);
    expect(h.paths('/score')).toHaveLength(0);
    await h.witness.start();
    await h.poll();
    await h.flush();
    await h.flush();
    expect(seen.filter((ev) => ev.kind === 'game_start')).toHaveLength(1);
    expect(seen.filter((ev) => ev.kind === 'ball_end').map((ev) => ev.ball)).toEqual([1, 2, 3]);
    expect(h.paths('/score')).toHaveLength(1);
    await h.witness.stop();
  });

  it('a table without a sidecar stays in basic mode, and the player is told once that the import would fix it', async () => {
    const h = harness({}, { journalDir: '/journal' });
    // A real VPinMAME-shaped script (recipe A) with no sidecar beside it: the import WOULD patch this one.
    h.fs.put(MM_PATH, buildVpx({ gameData: concat(record('LEFT', u32le(0)), floatRecord('GAVT', 1.75), codeRecord(ascii(crlf(VPM_SCRIPT))), record('ENDB', new Uint8Array(0))) }));
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch();
    expect(h.witness.status()).toMatchObject({ currentTable: MM_TABLE, captureMode: 'basic' });
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatchObject({ kind: 'unpatched', table: MM_TABLE, patchable: true, title: 'Castcade: table not patched' });
    expect(h.notices[0]?.message).toMatch(/only the last game of this session will post.*Patch my tables/);
    expect(h.witness.status().note).toBe(h.notices[0]?.message);
    // The same table again this run: no second balloon, the Status line still says so.
    await h.exit();
    await h.launch();
    await h.until(() => h.notices.length >= 1);
    expect(h.notices).toHaveLength(1);
    expect(h.witness.status().note).toMatch(/not patched/);
  });

  it('B12: a table whose machine the import would refuse is not sent to "Patch my tables"', async () => {
    const h = harness({}, { journalDir: '/journal' });
    const script = crlf(VPM_SCRIPT).replace(/cGameName = "[^"]+"/, 'cGameName = "zz_999"');
    h.fs.put(MM_PATH, buildVpx({ gameData: concat(record('LEFT', u32le(0)), floatRecord('GAVT', 1.75), codeRecord(ascii(script)), record('ENDB', new Uint8Array(0))) }));
    await h.witness.start();
    await h.launch();
    await h.until(() => h.notices.length >= 1);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatchObject({ kind: 'unpatched', table: MM_TABLE, patchable: false, title: 'Castcade: basic mode' });
    expect(h.notices[0]?.message).toMatch(/live score can't be read yet \(no NVRAM map for this ROM\)/);
    expect(h.notices[0]?.message).not.toMatch(/Patch my tables/);
    expect(h.witness.status().note).toBe(h.notices[0]?.message);
  });

  it('an original table with no recipe (class E) is told its games will not post, not "the last game will post" (TNA, rig 2026-10-28)', async () => {
    const h = harness({}, { journalDir: '/journal' });
    const original = [
      'Sub Table1_KeyDown(ByVal keycode)', 'End Sub',
      'Sub AddScore(points)', '  Score(CurrentPlayer) = Score(CurrentPlayer) + points', 'End Sub',
    ].join('\r\n');
    h.fs.put(MM_PATH, buildVpx({ gameData: concat(record('LEFT', u32le(0)), floatRecord('GAVT', 1.75), codeRecord(ascii(original)), record('ENDB', new Uint8Array(0))) }));
    await h.witness.start();
    await h.launch();
    await h.until(() => h.notices.length >= 1);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatchObject({ kind: 'unpatched', table: MM_TABLE, patchable: false, title: 'Castcade: score not read' });
    expect(h.notices[0]?.message).toMatch(/original table \(no ROM\).*won't post/);
    expect(h.notices[0]?.message).not.toMatch(/last game/);
  });

  it('an unpatched class-B original is sent to Patch my tables now that recipe B exists (C1.1)', async () => {
    const h = harness({}, { journalDir: '/journal' });
    const original = [
      'Sub Table1_KeyDown(ByVal keycode)', 'End Sub',
      'Sub ResetForNewGame()', 'End Sub',
      'Sub AddScore(points)', '  Score(CurrentPlayer) = Score(CurrentPlayer) + points', 'End Sub',
      'Sub EndOfGame()', 'End Sub',
    ].join('\r\n');
    h.fs.put(MM_PATH, buildVpx({ gameData: concat(record('LEFT', u32le(0)), floatRecord('GAVT', 1.75), codeRecord(ascii(original)), record('ENDB', new Uint8Array(0))) }));
    await h.witness.start();
    await h.launch();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatchObject({ kind: 'unpatched', table: MM_TABLE, patchable: true, title: 'Castcade: table not patched' });
    expect(h.notices[0]?.message).toMatch(/Patch my tables/);
  });
});

describe('B36: a VPX whose window title names no table (saecrow 2026-12-04: one game, two posts, an attempt used late)', () => {
  /** The TFTC fixture's NVRAM after its game, as VPinMAME writes it when the player closes. */
  let tftcAfter: Uint8Array;
  beforeAll(() => {
    const replay = replayJournal(readJournalLines(repo('fixtures/nvram/tftc_400/2026-10-17-1.jsonl.gz')));
    if (!replay.buffer) throw new Error('fixture has no buffer');
    tftcAfter = replay.buffer;
  });

  /** The imported, patched TFTC (table, sidecar, manifest), a limited-attempts board, and the journal pipe's subscription. */
  function pipeHarness(depsPatch: Partial<WitnessDeps> = {}) {
    let listener: ((path: string) => void) | null = null;
    const h = harness({ tablesDir: 'C:\\Tables' }, {
      journalDir: '/journal',
      journalPollMs: 250,
      journalOpened: (l) => {
        listener = l;
        return () => {
          listener = null;
        };
      },
      ...depsPatch,
    });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + 'Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n');
    h.fs.put(manifestPathFor(manifestDirFor('/data'), TFTC_TABLE), JSON.stringify({
      tableId: TFTC_TABLE, vpxPath: TFTC_PATH, vpxSha256: null, vpxSize: MM_VPX.length, vpxMtimeMs: 0, scriptSha256: '0'.repeat(64),
      class: 'A', recipe: 'A', recipeVersion: RECIPE_VERSION, libVersion: '0.6.0', rom: 'tftc_400', sidecarPath: TFTC_SIDECAR,
      sidecarSha256: '0'.repeat(64), anchors: {}, warnings: [], renderedAt: '2026-12-01T00:00:00Z', verified: null,
    }));
    h.setRespond((path) =>
      path.endsWith('/attempt')
        ? { status: 200, body: { ok: true, status: 'counted', game: 'Tales from the Crypt', attempt: 1, of: 5, remaining: 4, late: false } }
        : path.endsWith('/score')
          ? { status: 200, body: { ok: true, status: 'ingested', game: 'Tales from the Crypt' } }
          : { status: 200, body: { ok: true } },
    );
    return { h, opened: (path = TFTC_JOURNAL) => listener?.(path), subscribed: () => listener !== null };
  }

  /** The journal's lines, and where its `table_loaded` and its game end are. */
  function tftcLines(atMs: number) {
    const journal = tftcJournalAt(atMs);
    const lines = journal.text.trimEnd().split('\n');
    const loaded = lines.findIndex((l) => l.includes('"event":"table_loaded"'));
    const d = new JournalDetector({ mapFor: (rom) => (rom === 'tftc_400' ? tftcMap : null) });
    const end = lines.findIndex((l) => d.feed(l).some((ev) => ev.kind === 'game_end'));
    if (loaded < 0 || end < 0) throw new Error('fixture changed');
    const upTo = (n: number) => lines.slice(0, n).join('\n') + '\n';
    return { journal, untilLoaded: upTo(loaded + 1), untilEnd: upTo(end) };
  }

  it('the hook opens the pipe as the table loads: live mode arms then, the game start is reported at the start, and the game posts once', async () => {
    const { h, opened, subscribed } = pipeHarness();
    await h.fs.mkdir('/nv');
    await h.witness.start();
    expect(subscribed()).toBe(true);
    // VPX started with no table on its command line; its editor title names none (the DX build of 10.8.0).
    await h.launch(`"${EXE}"`, 1748, { windowTitle: 'Visual Pinball' });
    expect(h.launches).toEqual([{ table: null, pid: 1748 }]);

    // The table loads from the editor. The pipe reports the connection on its header, before `table_loaded` is in the file.
    const loadedAt = h.clock.now();
    const { journal, untilLoaded, untilEnd } = tftcLines(loadedAt);
    opened();
    await h.flush();
    expect(h.witness.status()).toMatchObject({ currentTable: null });
    h.fs.put(TFTC_JOURNAL, untilLoaded);
    await h.playFor(500);
    await h.until(() => h.witness.status().captureMode === 'live');
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });
    expect(h.paths('/report')[0]?.params).toMatchObject({ table: 'Tales from the Crypt (Data East 1993)' });
    expect(h.paths('/attempt')).toHaveLength(0);

    // The game runs: its start goes to ArcAid while it is played, not at the close.
    h.fs.put(TFTC_JOURNAL, untilEnd);
    await h.poll();
    await h.until(() => h.paths('/attempt').length === 1);
    expect(h.paths('/attempt')[0]?.params).toMatchObject({ table: 'Tales from the Crypt (Data East 1993)', rom: 'tftc_400', started: String(Math.floor((loadedAt + journal.gameStartT * 1000) / 1000)) });
    expect(h.paths('/score')).toHaveLength(0);

    // Game over, then the player closes and VPinMAME rewrites the .nv: one post, from the journal, with the attempt's key.
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.poll();
    await h.until(() => h.paths('/score').length === 1);
    expect(h.paths('/score')[0]?.params).toMatchObject({ score: '2318430', reason: 'game_over', attempt: h.paths('/attempt')[0]?.params['key'] });
    h.fs.put('/nv/tftc_400.nv', tftcAfter);
    await h.settle(12_000);
    await h.exit();
    await h.settle(8000);
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/attempt')).toHaveLength(1);
    expect(h.captures.map((c) => c.mode)).toEqual(['live']);
    expect(h.errors).toEqual([]);

    await h.witness.stop();
    expect(subscribed()).toBe(false);
  });

  it('a pipe connection names no table when two VPX processes are open, nor one an editor title already named', async () => {
    const { h, opened } = pipeHarness();
    await h.witness.start();
    await h.processes([
      { pid: 1, exe: EXE, commandLine: `"${EXE}"`, startedAt: null, windowTitle: 'Visual Pinball' },
      { pid: 2, exe: EXE, commandLine: `"${EXE}"`, startedAt: null, windowTitle: 'Visual Pinball' },
    ]);
    h.fs.put(TFTC_JOURNAL, tftcLines(h.clock.now()).untilLoaded);
    opened();
    await h.playFor(1000);
    await h.flush();
    expect(h.launches).toEqual([{ table: null, pid: 1 }, { table: null, pid: 2 }]);
    expect(h.witness.status().captureMode).not.toBe('live');

    // One VPX, its editor title naming another table: the title's word stands.
    await h.processes([{ pid: 3, exe: GL_EXE, commandLine: GL_CMD, startedAt: null, windowTitle: MB_TITLE }]);
    await h.flush();
    opened();
    await h.playFor(1000);
    await h.flush();
    expect(h.witness.status()).toMatchObject({ currentTable: MB_TABLE });
    expect(h.errors).toEqual([]);
  });

  it('a game the close-time read already posted is not posted again, nor its start reported late, when live mode arms afterwards', async () => {
    // No pipe event (the pipe is off, or the title came first): the editor title names the table only after the close.
    const { h } = pipeHarness({ journalOpened: undefined });
    await h.fs.mkdir('/nv');
    await h.witness.start();
    await h.launch(`"${EXE}"`, 1748, { windowTitle: 'Visual Pinball' });
    const loadedAt = h.clock.now() + 4000;
    const { journal } = tftcLines(loadedAt);
    h.fs.put(TFTC_JOURNAL, journal.text);
    await h.playFor(4000 + journal.gameEndT * 1000 + 10_000);

    // The player closes: VPinMAME writes the .nv and the close-time read posts the game (no table identity, no attempt).
    h.fs.put('/nv/tftc_400.nv', tftcAfter);
    await h.settle(12_000);
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({ mode: 'basic', score: 2318430 });
    expect(h.paths('/attempt')).toHaveLength(0);

    // Then the editor title names the table: live mode arms and reads this process's journal from the top.
    h.setTitle(`Visual Pinball - [${TFTC_TABLE}]`);
    await h.poll();
    await h.until(() => h.witness.status().captureMode === 'live');
    await h.poll();
    await h.flush();
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/attempt')).toHaveLength(0);
    expect(h.captures).toHaveLength(1);
    // Kept across a restart too (B17's list).
    const key = `${TFTC_TABLE}@${hookStamp(loadedAt)}#${Math.round(journal.gameStartT * 1000)}`;
    expect(h.fs.text('/data/' + POSTED_GAMES_FILE)).toContain(JSON.stringify(key));

    // The next game in the same VPX is live: its start is reported, and it posts once.
    const loadedAt2 = Math.floor(h.clock.now() / 1000) * 1000; // the hook's stamp has whole seconds
    const next = tftcLines(loadedAt2).journal;
    h.fs.put(TFTC_JOURNAL, journal.text + next.text);
    await h.poll();
    await h.until(() => h.paths('/score').length === 2);
    expect(h.paths('/attempt')).toHaveLength(1);
    expect(h.paths('/attempt')[0]?.params).toMatchObject({ started: String(Math.floor((loadedAt2 + next.gameStartT * 1000) / 1000)) });
    expect(h.paths('/score')[1]?.params).toMatchObject({ reason: 'game_over', attempt: h.paths('/attempt')[0]?.params['key'] });

    await h.exit();
    await h.settle(8000);
    expect(h.paths('/score')).toHaveLength(2);
    expect(h.errors).toEqual([]);
  });
});

describe('attemptStatusFor (what the player is told about a game start)', () => {
  const done = (attempt: Record<string, unknown>) => ({ state: 'done' as const, wire: null, attempt: { status: null, game: null, attempt: null, of: null, remaining: null, late: false, ...attempt } });
  it('counts, refuses, stays silent when unlimited or unmatched, and names an outage', () => {
    expect(attemptStatusFor('k', done({ status: 'counted', attempt: 3, of: 5, remaining: 2, game: 'MB' }))).toMatchObject({ state: 'counted', n: 3, of: 5, remaining: 2, text: 'Attempt 3 of 5', game: 'MB' });
    expect(attemptStatusFor('k', done({ status: 'counted', attempt: 5, of: 5, remaining: 0, late: true }))).toMatchObject({ state: 'counted', late: true, text: 'Attempt 5 of 5 (reported late: this score will not count)' });
    expect(attemptStatusFor('k', done({ status: 'over_limit', attempt: 6, of: 5, remaining: 0 }))).toMatchObject({ state: 'over_limit', text: 'No attempts left: this score will not count' });
    expect(attemptStatusFor('k', done({ status: 'unlimited' }))).toMatchObject({ state: 'unlimited', text: '' });
    expect(attemptStatusFor('k', done({ status: 'no_match' }))).toMatchObject({ state: 'no_match', text: '' });
    expect(attemptStatusFor('k', { state: 'queued', error: new ArcaidError('network', 'ArcAid unreachable') })).toMatchObject({ state: 'queued', text: 'offline: this attempt will not count' });
    expect(attemptStatusFor('k', { state: 'rejected', error: new ArcaidError('auth', 'unpaired by ArcAid') })).toMatchObject({ state: 'rejected', text: 'ArcAid refused the attempt: unpaired by ArcAid' });
  });

  it('B21: a no_match for want of the Start attempts press is needsStart, with its own text; other refusals are not', () => {
    const notStarted = 'you have not pressed Start attempts for this table on Arcaid yet — this play used no attempt';
    expect(attemptStatusFor('k', done({ status: 'no_match', game: 'MB', reason: notStarted }))).toEqual({
      key: 'k', state: 'no_match', n: null, of: null, remaining: null, late: false, game: 'MB', needsStart: true,
      text: 'This table needs Start attempts: press the button on Status, then start a new game.',
    });
    expect(attemptStatusFor('k', done({ status: 'no_match', reason: 'something else' }))).toMatchObject({ state: 'no_match', needsStart: false, text: '' });
    expect(attemptStatusFor('k', done({ status: 'counted', attempt: 1, of: 5, remaining: 4 }))).toMatchObject({ needsStart: false });
  });
});

describe('Start attempts (B21)', () => {
  const answer = (o: Partial<AttemptStartAnswer>): AttemptStartAnswer => ({ status: 'started', started: [], reason: null, sendingTo: null, ...o });
  const row = (game: string, alreadyStarted: boolean) => ({ game, gameId: 'g', tournamentId: 't', startedTs: 1, alreadyStarted });

  it('names the pressed games, says when every one was already started, else gives ArcAid reason', () => {
    expect(attemptStartText(answer({ started: [row('Monster Bash', false), row('Tales from the Crypt', true)] }))).toBe('Start attempts pressed for Monster Bash, Tales from the Crypt');
    expect(attemptStartText(answer({ started: [row('Monster Bash', true), row('Tales from the Crypt', true)] }))).toBe('Start attempts pressed for Monster Bash, Tales from the Crypt (already started)');
    expect(attemptStartText(answer({ status: 'nothing_to_start', reason: 'no limited-attempts table needing Start attempts is open for this device' }))).toBe('no limited-attempts table needing Start attempts is open for this device');
    expect(attemptStartText(answer({ status: 'no_match', reason: null }))).toBe('ArcAid answered "no_match" to Start attempts');
  });

  it('with no table open presses for the device alone, refreshes sendingTo from the answer and keeps the result on Status', async () => {
    const h = harness();
    await h.witness.start();
    await h.flush();
    expect(h.witness.status()).toMatchObject({ sendingTo: SENDING_TO, attemptStart: null });
    h.setRespond((path) =>
      path.endsWith('/attempt-start')
        ? { status: 200, body: { ok: true, status: 'started', started: [row('Monster Bash', false)], sendingTo: 'Flippin Fear Fest / Limited · 5 OF 5 ATTEMPTS LEFT' } }
        : { status: 200, body: { ok: true } },
    );
    const st = await h.witness.startAttempts();
    expect(h.paths('/attempt-start')).toHaveLength(1);
    expect(h.paths('/attempt-start')[0]).toMatchObject({ token: 'tok', params: { device: 'dev-1' } });
    expect(Object.keys(h.paths('/attempt-start')[0]!.params)).toEqual(['device']);
    expect(st).toMatchObject({
      sendingTo: 'Flippin Fear Fest / Limited · 5 OF 5 ATTEMPTS LEFT',
      attemptStart: { at: new Date(h.clock.now()).toISOString(), status: 'started', text: 'Start attempts pressed for Monster Bash' },
    });
    expect(h.statuses.at(-1)?.attemptStart?.text).toBe('Start attempts pressed for Monster Bash');

    h.setRespond(() => ({ status: 200, body: { ok: true, status: 'nothing_to_start', started: [], reason: 'no limited-attempts table needing Start attempts is open for this device', sendingTo: SENDING_TO } }));
    expect((await h.witness.startAttempts()).attemptStart).toMatchObject({ status: 'nothing_to_start', text: 'no limited-attempts table needing Start attempts is open for this device' });
    expect(h.witness.status().sendingTo).toBe(SENDING_TO);
  });

  it('unpaired throws the queue\'s "not paired" without calling ArcAid; a 401 throws "unpaired by ArcAid"', async () => {
    const h = harness({ token: null });
    await h.witness.start();
    await expect(h.witness.startAttempts()).rejects.toMatchObject({ kind: 'auth', message: 'not paired' });
    expect(h.paths('/attempt-start')).toHaveLength(0);

    const p = harness();
    await p.witness.start();
    await p.flush();
    p.setRespond(() => ({ status: 401, body: { ok: false } }));
    await expect(p.witness.startAttempts()).rejects.toMatchObject({ kind: 'auth', message: 'unpaired by ArcAid' });
    expect(p.witness.status().attemptStart).toBeNull();
  });
});

describe('parseSessionStamp', () => {
  it('reads the hook\'s local-time stamp and rejects anything else', () => {
    const ms = parseSessionStamp('2026-10-17T18:16:03');
    expect(ms).toBe(new Date(2026, 9, 17, 18, 16, 3).getTime());
    expect(parseSessionStamp('2026-10-17 18:16:03')).toBeNull();
    expect(parseSessionStamp(null)).toBeNull();
  });
});

describe('versionOlder', () => {
  it('compares dotted versions numerically and refuses what does not parse', () => {
    expect(versionOlder('0.3.0', '0.3.1')).toBe(true);
    expect(versionOlder('0.3.1', '0.3.1')).toBe(false);
    expect(versionOlder('0.10.0', '0.9.9')).toBe(false);
    expect(versionOlder('0.3', '0.3.1')).toBe(true);
    expect(versionOlder('0.4.0', '0.3.1')).toBe(false);
    expect(versionOlder('x', '0.3.1')).toBe(false);
  });
});

describe('quitWire (B16)', () => {
  it('quit before game over sends the ball when it is plausible; game over sends quit=0; unknown sends nothing', () => {
    expect(quitWire({ gameOver: false, ball: 3 })).toEqual({ quit: true, quit_ball: 3 });
    expect(quitWire({ gameOver: false, ball: null })).toEqual({ quit: true });
    expect(quitWire({ gameOver: false, ball: 0 })).toEqual({ quit: true });
    expect(quitWire({ gameOver: false, ball: 99 })).toEqual({ quit: true });
    expect(quitWire({ gameOver: true, ball: 2 })).toEqual({ quit: false });
    expect(quitWire({ gameOver: null })).toEqual({});
  });
});

describe('the served ROM map (B8)', () => {
  const DAY = 24 * 60 * 60_000;
  const MAP = { version: '0123456789abcdef', count: 1, roms: { rollstob: { vpsGameId: '-bG4P570', globalGameId: 'gg-rs', name: 'Rolling Stones', manufacturer: 'Bally', year: 1980 } } };

  it('is fetched at start and daily from the paired server, cached in the data dir, and kept when a fetch fails', async () => {
    const logs: string[] = [];
    const h = harness({}, { romMapRefreshMs: DAY, log: (l) => logs.push(l) });
    let answer: { status: number; body?: unknown } = { status: 200, body: MAP };
    h.setRespond((path) => (path.endsWith('/roms') ? answer : path.endsWith('/checkin') ? { status: 200, body: { ok: true, sendingTo: SENDING_TO } } : { status: 200, body: { ok: true } }));
    const romLines = () => logs.filter((l) => l.startsWith('witness: ROM map'));
    await h.witness.start();
    await h.flush();
    expect(h.paths('/roms')).toHaveLength(1);
    expect(h.paths('/roms')[0]?.params).toEqual({});
    expect(romLines()).toEqual(['witness: ROM map 0123456789abcdef (1 ROMs, served)']);
    expect(JSON.parse(h.fs.text('/data/roms.json') ?? 'null')).toMatchObject({ etag: '"0123456789abcdef"', map: { version: '0123456789abcdef', count: 1 } });

    answer = { status: 304 };
    await h.playFor(DAY);
    expect(h.paths('/roms')).toHaveLength(2);
    expect(romLines().at(-1)).toBe('witness: ROM map 0123456789abcdef (1 ROMs, served)');

    answer = { status: 500, body: { error: 'Internal Server Error' } };
    await h.playFor(DAY);
    expect(h.paths('/roms')).toHaveLength(3);
    expect(romLines().at(-1)).toBe('witness: ROM map 0123456789abcdef (1 ROMs, cached) — fetch failed: HTTP 500');

    await h.witness.stop();
    await h.playFor(DAY);
    expect(h.paths('/roms')).toHaveLength(3);
  });

  it('unpaired: no fetch, the seed serves', async () => {
    const logs: string[] = [];
    const h = harness({ token: null }, { romMapRefreshMs: DAY, log: (l) => logs.push(l) });
    await h.witness.start();
    await h.flush();
    expect(h.paths('/roms')).toHaveLength(0);
    expect(logs.filter((l) => l.startsWith('witness: ROM map'))).toEqual([`witness: ROM map ${await vpsIndex.version()} (seed) — not paired, no fetch`]);
  });
});

describe('the VPS index refresh (B24)', () => {
  const DAY = 24 * 60 * 60_000;
  const BUNDLED = { version: 'cce9160b30110ee174786239fdfb30a6e4caaab7', generatedAt: '2026-10-19T06:20:39.599Z', games: [{ id: 'SrcagQN8', name: 'Freddy: A Nightmare on Elm Street', manufacturer: 'Gottlieb', year: 1994, roms: ['freddy_4'], tables: [{ id: 'old1' }] }] };
  /** vps-db `main` of the next day: Freddy has the table the owner plays (`ZqH53HLaa4`, added 2026-10-31). */
  const UPSTREAM = [{ id: 'SrcagQN8', name: 'Freddy: A Nightmare on Elm Street', manufacturer: 'Gottlieb', year: 1994, romFiles: [{ version: 'freddy_4' }], tableFiles: [{ id: 'old1' }, { id: 'ZqH53HLaa4', authors: ['RobbyKingPin', 'Retro27'], version: '1.0', tableFormat: 'VPX' }] }];

  it('reads the bundled index at start, fetches vps-db after the start delay, and serves the new table without a restart', async () => {
    const logs: string[] = [];
    // No `vpsIndex` dep: the witness builds its own loader over the bundled dir and `<dataDir>/vps`, both on the harness fs.
    const h = harness({ vpsDir: '/bundled', token: null }, { vpsIndex: undefined, vpsRefreshMs: DAY, vpsRefreshDelayMs: 30_000, log: (l) => logs.push(l) });
    h.fs.put('/bundled/index.json', JSON.stringify(BUNDLED));
    let answer: { status: number; body?: unknown } = { status: 200, body: UPSTREAM };
    h.setRespond((path) => (path.endsWith('/vpsdb.json') ? answer : { status: 200, body: { ok: true } }));
    const vpsLines = () => logs.filter((l) => l.startsWith('witness: VPS index'));
    await h.witness.start();
    await h.flush();
    expect(h.paths('/vpsdb.json')).toHaveLength(0);
    expect(vpsLines()).toEqual(['witness: VPS index bundled cce9160 (1 games, 1 table files, built 2026-10-19T06:20:39.599Z)']);
    expect(h.witness.status().vpsIndex).toEqual({ source: 'bundled', version: BUNDLED.version, games: 1, tables: 1, builtAt: BUNDLED.generatedAt, checkedAt: null });
    expect(h.witness.status().vpsVersion).toBe(BUNDLED.version);

    await h.playFor(30_000);
    expect(h.paths('/vpsdb.json')).toHaveLength(1);
    const builtAt = new Date(h.clock.now()).toISOString();
    expect(vpsLines().at(-1)).toBe(`witness: VPS index refreshed fetched-${builtAt} (1 games, 2 table files, built ${builtAt})`);
    expect(h.witness.status().vpsIndex).toEqual({ source: 'refreshed', version: `fetched-${builtAt}`, games: 1, tables: 2, builtAt, checkedAt: builtAt });
    expect(h.statuses.at(-1)?.vpsIndex?.source).toBe('refreshed');
    expect(h.fs.has('/data/vps/index.json')).toBe(true);
    expect(h.fs.has('/data/vps/state.json')).toBe(true);

    // The daily check: a failure keeps the refreshed index; the witness stops the timer with everything else.
    answer = { status: 500 };
    await h.playFor(DAY);
    expect(h.paths('/vpsdb.json')).toHaveLength(2);
    expect(vpsLines().at(-1)).toBe('witness: VPS index refresh skipped (HTTP 500); the loaded index stays in use');
    expect(h.witness.status().vpsIndex?.source).toBe('refreshed');
    await h.witness.stop();
    await h.playFor(DAY);
    expect(h.paths('/vpsdb.json')).toHaveLength(2);
  });

  it('is off unless the shell asks for it (tests keep their fetch lists)', async () => {
    const logs: string[] = [];
    const h = harness({ token: null }, { log: (l) => logs.push(l) });
    await h.witness.start();
    await h.playFor(DAY);
    expect(h.paths('/vpsdb.json')).toHaveLength(0);
    expect(logs.filter((l) => l.startsWith('witness: VPS index'))).toEqual([`witness: VPS index bundled cce9160 (13 games, 66 table files, built 2026-10-19T06:20:39.599Z)`]);
    expect(h.witness.status().vpsIndex).toEqual({ source: 'bundled', version: 'cce9160b30110ee174786239fdfb30a6e4caaab7', games: 13, tables: 66, builtAt: '2026-10-19T06:20:39.599Z', checkedAt: null });
  });
});

describe('C11: every close-time read names its rung (capture detail, Status, log)', () => {
  const ROM_VPX = (script: string) => buildVpx({ gameData: concat(record('LEFT', u32le(0)), floatRecord('GAVT', 1.75), codeRecord(ascii(script)), record('ENDB', new Uint8Array(0))) });

  it('(f1) a sidecar beside the table and no table_loaded: the hook never reported in', async () => {
    const logs: string[] = [];
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250, log: (l) => logs.push(l) });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    expect(h.witness.status().captureMode).toBe('live');
    await h.playFor(60_000);
    h.fs.put('/nv/tftc_400.nv', mmAfter);
    await h.exit();
    await h.settle(8000);
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.detail).toMatch(/^(exit_sample|no score): sidecar present but the hook never reported in \(VPX ran the table's own script\?\)/);
    expect(h.witness.status().lastClose).toMatchObject({ table: TFTC_TABLE, rung: 'f1', kind: 'hook_silent', vpxPath: null });
    expect(h.witness.status().lastClose?.text).toMatch(/Open the table from the folder Castcade patched/);
    expect(logs).toContain(`witness: ${TFTC_TABLE}: live mode produced no capture (f1: sidecar present but the hook never reported in (VPX ran the table's own script?))`);
  });

  it('(f2) table_loaded, nvram_full and deltas without a game: the counts and the last state', async () => {
    const logs: string[] = [];
    const h = harness({}, { journalDir: '/journal', journalPollMs: 250, log: (l) => logs.push(l) });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, SIDECAR_HEAD + "Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n");
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/tftc_400.nv', mmBefore);
    await h.witness.start();
    await h.launch(TFTC_CMD, 31);
    // The fixture's journal cut before its game starts: the hook reported in, the NVRAM moved, no game was journaled.
    const lines = tftcJournalAt(h.clock.now() + 4000).text.trimEnd().split('\n');
    const d = new JournalDetector({ mapFor: (rom) => (rom === 'tftc_400' ? tftcMap : null) });
    const cut = lines.findIndex((l) => d.feed(l).some((ev) => ev.kind === 'game_start'));
    if (cut < 0) throw new Error('fixture has no game start');
    const head = lines.slice(0, cut);
    const deltas = head.filter((l) => l.includes('"event":"nvram_delta"')).length;
    const fulls = head.filter((l) => l.includes('"event":"nvram_full"')).length;
    h.fs.put(TFTC_JOURNAL, head.join('\n') + '\n');
    await h.poll();
    await h.flush();
    await h.playFor(60_000);
    h.fs.put('/nv/tftc_400.nv', mmAfter);
    await h.exit();
    await h.settle(8000);
    expect(h.captures).toHaveLength(1);
    const want = new RegExp(
      `^(exit_sample|no score): live mode followed the journal \\(hook [\\d.?]+, recipe A[\\d. ]*, ${fulls} nvram_full, ${deltas} nvram_delta, \\d+ orphan; game_start seen: no; last state scores \\[[\\d,?]+\\] ball [\\d?]+ player [\\d?]+ (game over|in game|game over unknown)\\) and saw no game end`,
    );
    expect(h.captures[0]?.detail).toMatch(want);
    expect(h.witness.status().lastClose).toMatchObject({ rung: 'f2', kind: 'no_game_end' });
    expect(logs.some((l) => l.startsWith(`witness: ${TFTC_TABLE}: live mode produced no capture (f2: live mode followed the journal`))).toBe(true);
  });

  it('(a) no sidecar and a patchable class-A script: the import would patch it, and Patch now is offered', async () => {
    const h = harness({}, { journalDir: '/journal' });
    h.fs.put(MM_PATH, ROM_VPX(crlf(VPM_SCRIPT)));
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch();
    expect(h.notices[0]).toMatchObject({ kind: 'unpatched', patchable: true, vpxPath: MM_PATH });
    expect(h.notices[0]?.message).toMatch(/Press Patch now/);
    expect(h.witness.status().patchNow).toEqual({ table: MM_TABLE, vpxPath: MM_PATH });
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures[0]?.detail).toMatch(/^exit_sample: table not patched \(new file; the import would patch it: VPM \/ ROM table, ROM mb_106b\)/);
    expect(h.witness.status()).toMatchObject({ patchNow: null, lastClose: { table: MM_TABLE, rung: 'a', kind: 'not_patched', vpxPath: MM_PATH } });
    expect(h.witness.status().lastClose?.text).toMatch(/Press Patch now, then reopen the table/);
  });

  it('(b) an unreadable ROM (no map): named, and nothing to patch', async () => {
    const h = harness({}, { journalDir: '/journal' });
    h.fs.put(MM_PATH, ROM_VPX(crlf(VPM_SCRIPT).replace(/cGameName = "[^"]+"/, 'cGameName = "zz_999"')));
    await h.fs.mkdir('/nv');
    h.fs.put('/nv/mm_109c.nv', mmBefore);
    await h.witness.start();
    await h.launch();
    expect(h.witness.status().patchNow).toBeNull();
    await h.playFor(60_000);
    h.fs.put('/nv/mm_109c.nv', mmAfter);
    await h.exit();
    expect(h.captures[0]?.detail).toMatch(/^exit_sample: no map for ROM zz_999/);
    expect(h.witness.status().lastClose).toMatchObject({ rung: 'b', kind: 'no_map', vpxPath: null });
    expect(h.witness.status().lastClose?.text).toMatch(/Nothing to do yet/);
  });
});

describe('I11.4.1: the VPX instances of a 3D watch session', () => {
  const FORK = String.raw`C:\VPX\VPinballX_GL64_castcade.exe`;
  /** A watcher on a table with no Castcade patch: seen as a game, it would raise the "import would fix it" notice. */
  const WATCHER_CMD = `"${FORK}" -Play "${MM_PATH}"`;
  const PATCHED_HEAD = SIDECAR_HEAD + 'Sub Table1_KeyDown(ByVal KeyCode)\r\nEnd Sub\r\n';

  function watchHarness(hidden: boolean) {
    const clock = new ManualClock(1_760_000_000_000);
    const registry = new HiddenVpx(() => clock.now());
    const h = harness({}, { clock, journalDir: '/journal', journalPollMs: 250, ...(hidden ? { hideProcess: (p: ProcessInfo) => registry.hides(p) } : {}) });
    h.fs.put(TFTC_PATH, MM_VPX);
    h.fs.put(TFTC_SIDECAR, PATCHED_HEAD);
    h.fs.put(MM_PATH, MM_VPX);
    return { h, clock, registry };
  }

  it('a watcher Castcade started is invisible to the witness, and a real game beside it is witnessed and scored as ever', async () => {
    const { h, clock, registry } = watchHarness(true);
    await h.witness.start();
    await h.flush();
    const before = h.calls.length;
    // Told before the spawn; the process watch sees the process before the pid is bound (it polls on its own).
    const expected = registry.expect({ exe: FORK, tablePath: MM_PATH });
    const watcher: ProcessInfo = { pid: 20, exe: FORK, commandLine: WATCHER_CMD, startedAt: clock.now(), windowTitle: 'Visual Pinball Player' };
    await h.processes([watcher]);
    expected.bind(20);
    await h.poll();
    await h.settle(8000);
    expect(h.launches).toEqual([]);
    expect(h.calls.slice(before).filter((c) => !c.path.endsWith('/heartbeat'))).toEqual([]);
    expect(h.notices).toEqual([]);
    expect(h.witness.status()).toMatchObject({ currentTable: null, currentIdentity: null, vpxExe: null, captureMode: null });

    // The player also plays a patched table here meanwhile: witnessed, live, posted.
    const game: ProcessInfo = { pid: 31, exe: EXE, commandLine: TFTC_CMD, startedAt: null, windowTitle: null };
    await h.processes([watcher, game]);
    expect(h.launches).toEqual([{ table: TFTC_TABLE, pid: 31 }]);
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live', vpxExe: EXE });
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(clock.now() + 4000).text);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.paths('/score')[0]?.params).toMatchObject({ table: 'Tales from the Crypt (Data East 1993)', score: '2318430' });

    // The watcher closes in the middle of it: no exit, no capture, and the game's session is untouched.
    expected.done();
    await h.processes([game]);
    await h.settle(8000);
    expect(h.exits).toEqual([]);
    expect(h.captures).toHaveLength(1);
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live' });

    // The game ends: its close is reported, and nothing in the whole run named the watcher's table.
    await h.exit();
    await h.settle(8000);
    expect(h.exits).toEqual([{ table: TFTC_TABLE, durationSec: expect.any(Number) }]);
    expect(h.paths('/report')).toHaveLength(2);
    expect(h.calls.every((c) => c.params.table === undefined || c.params.table === 'Tales from the Crypt (Data East 1993)')).toBe(true);
    // The game's own notices (its patch is older than this build) are its own; none is about the watcher's table.
    expect(h.notices.filter((n) => n.table === MM_TABLE)).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it('the same watcher not announced (the control) is a launch with a report and a notice', async () => {
    const { h, clock } = watchHarness(false);
    await h.witness.start();
    await h.processes([{ pid: 20, exe: FORK, commandLine: WATCHER_CMD, startedAt: clock.now(), windowTitle: null }]);
    await h.flush();
    expect(h.launches).toEqual([{ table: MM_TABLE, pid: 20 }]);
    expect(h.paths('/report')).toHaveLength(1);
    expect(h.notices.map((n) => n.kind)).toEqual(['unpatched']);
    // Even then, the fork's exe is not remembered.
    expect(h.witness.status().vpxExe).toBeNull();
  });

  it("a 3D watch player in the fork is an ordinary game, followed live and scored, and the fork's exe is never the remembered one", async () => {
    const { h, clock } = watchHarness(true);
    h.fs.put(FORK, EXE_BYTES);
    await h.witness.start();
    await h.launch(`"${FORK}" -Play "${TFTC_PATH}"`, 31, { exe: FORK });
    expect(h.launches).toEqual([{ table: TFTC_TABLE, pid: 31 }]);
    expect(h.witness.status()).toMatchObject({ currentTable: TFTC_TABLE, captureMode: 'live', vpxExe: null });
    h.fs.put(TFTC_JOURNAL, tftcJournalAt(clock.now() + 4000).text);
    await h.poll();
    await h.flush();
    await h.flush();
    expect(h.paths('/score')).toHaveLength(1);
    expect(h.captures[0]).toMatchObject({ table: TFTC_TABLE, score: 2318430, outcome: 'ingested', mode: 'live' });
    // The build that played is attested as what it is (the fork's own file).
    expect(h.captures[0]?.attestation?.build?.vpx?.path).toBe(FORK);
    await h.exit();
    await h.settle(8000);
    expect(h.paths('/report')).toHaveLength(2);
    // The stock VPX afterwards is remembered as before.
    await h.launch(TFTC_CMD, 32);
    expect(h.witness.status().vpxExe).toBe(EXE);
  });
});

describe('A6.3: AskToTurnOn = 1 with OpenComposite, said before the table starts', () => {
  const OC_DLL = 'C:\\VPX\\openvr_api64.dll';
  const INI = 'C:\\VPX\\VPinballX.ini';
  const SENTENCE =
    'VPX will show an OpenComposite error and start on the desktop: set AskToTurnOn = 0 under [PlayerVR] in VPinballX.ini (the file beside VPinballX_GL64.exe), with VPX closed.';

  it('on Status from the start for the remembered exe, in the log at every VPX start, and gone once the ini says 0', async () => {
    const logs: string[] = [];
    const h = harness({ vpxExe: GL_EXE }, { log: (l) => logs.push(l) });
    const said = () => logs.filter((l) => l.startsWith('witness: VR setup: '));
    h.fs.put(OC_DLL, new TextEncoder().encode('MZ OpenComposite DLLMain ERROR: Cannot init VR: unsupported apptype %d'));
    h.fs.put(INI, '[PlayerVR]\nAskToTurnOn = 1\n');
    await h.witness.start();
    await h.until(() => h.witness.status().vrSetupWarning === SENTENCE);
    expect(h.statuses.at(-1)?.vrSetupWarning).toBe(SENTENCE);
    expect(said()).toEqual([`witness: VR setup: ${SENTENCE} (AskToTurnOn 1 from ${INI}; ${OC_DLL} is OpenComposite's)`]);

    // Each start says it again (a match table, a front end's launch: whoever started VPX).
    await h.launch(GL_CMD, 40, { exe: GL_EXE, windowTitle: 'Visual Pinball' });
    await h.until(() => said().length === 2);
    await h.exit();
    await h.settle(15_000); // the exit's close-time NVRAM wait

    // Fixed with VPX closed: the next start clears it and says nothing.
    h.fs.put(INI, '[PlayerVR]\nAskToTurnOn = 0\n');
    await h.launch(GL_CMD, 41, { exe: GL_EXE, windowTitle: 'Visual Pinball' });
    await h.until(() => h.witness.status().vrSetupWarning === null);
    expect(h.statuses.at(-1)?.vrSetupWarning).toBeNull();
    expect(said()).toHaveLength(2);
    await h.exit();
    await h.settle(15_000); // the exit's close-time NVRAM wait
    await h.witness.stop();
  });

  it("says nothing on a rig with Valve's openvr dll and no VR sample, or with no openvr dll at all", async () => {
    const logs: string[] = [];
    const h = harness({ vpxExe: GL_EXE }, { log: (l) => logs.push(l) });
    h.fs.put(INI, '[PlayerVR]\nAskToTurnOn = 1\n');
    await h.witness.start();
    await h.launch(GL_CMD, 42, { exe: GL_EXE, windowTitle: 'Visual Pinball' });
    await h.exit();
    await h.settle(15_000); // the exit's close-time NVRAM wait
    h.fs.put(OC_DLL, new TextEncoder().encode('MZ VR_InitInternal2 vrclient_x64.dll'));
    await h.launch(GL_CMD, 43, { exe: GL_EXE, windowTitle: 'Visual Pinball' });
    await h.flush();
    expect(h.witness.status().vrSetupWarning).toBeNull();
    expect(logs.filter((l) => l.includes('VR setup'))).toEqual([]);
    await h.exit();
    await h.settle(15_000); // the exit's close-time NVRAM wait
    await h.witness.stop();
  });
});
