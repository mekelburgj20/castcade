/**
 * B37 and B31: the attempt controls per table on Status (Start attempts, Pause to practice, Resume attempts: ArcAid
 * W126.3) and the practice game's line (ArcAid ADR 0043). The witness reads the tables from ArcAid's tile at every
 * heartbeat and after every press; an ArcAid without them leaves `attemptTables` null (B21's one button stays).
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../match/clock.js';
import type { FetchLike } from './arcaid-client.js';
import { attemptTableText, practiceGameText, practicePressText } from './attempt-tables.js';
import { MemoryFs } from './fs.js';
import { createMapCorpus } from './maps.js';
import { createStaticRegistry } from './nvram-dir.js';
import type { WitnessSettings, WitnessStatus } from './types.js';
import { createVpsIndex } from './vps-index.js';
import { attemptStatusFor, createWitness } from './witness.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const corpus = createMapCorpus(repo('fixtures/maps'));
const vpsIndex = createVpsIndex(repo('fixtures/vps'));

type Respond = (path: string, params: Record<string, string>) => { status: number; body?: unknown };

const TILE = {
  ok: true,
  now: '1764800000',
  openCount: '3',
  open1Name: 'Fear Fest / Limited', open1Table: 'Tales from the Crypt', open1Attempts: 'press start', open1Game: 'g-1', open1Can: 'start',
  open2Name: 'Fear Fest / Limited', open2Table: 'Monster Bash', open2Attempts: '3 of 5 left', open2Game: 'g-2', open2Can: 'pause',
  open3Name: 'Weekly', open3Table: 'Medieval Madness', open3Game: 'g-3',
  needsStart: '1',
};

function harness(respondFirst: Respond, settingsPatch: Partial<WitnessSettings> = {}) {
  const clock = new ManualClock(1_760_000_000_000);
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
  const store = { get: () => ({ ...settings }), set: async (patch: Partial<WitnessSettings>) => void Object.assign(settings, patch) };
  const calls: { path: string; params: Record<string, string> }[] = [];
  let respond = respondFirst;
  const fetch: FetchLike = async (input) => {
    const url = new URL(input);
    const params = Object.fromEntries(url.searchParams);
    calls.push({ path: url.pathname, params });
    const r = respond(url.pathname, params);
    return { status: r.status, text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)) };
  };
  const witness = createWitness(store, {
    clock,
    fs,
    fetch,
    corpus,
    vpsIndex,
    lister: { list: async () => [] },
    vrProbe: null,
    registry: createStaticRegistry({}),
    pollIntervalMs: 2000,
    heartbeatIntervalMs: 120_000,
  });
  const statuses: WitnessStatus[] = [];
  witness.on('status', (s) => statuses.push(s));
  const flush = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise<void>((r) => setImmediate(r));
      if (i % 2 === 1) await new Promise<void>((r) => setTimeout(r, 0));
    }
  };
  return {
    clock,
    witness,
    calls,
    statuses,
    flush,
    paths: (suffix: string) => calls.filter((c) => c.path.endsWith(suffix)),
    setRespond(fn: Respond) {
      respond = fn;
    },
  };
}

const base: Respond = (path) => (path.endsWith('/tile') ? { status: 200, body: TILE } : { status: 200, body: { ok: true } });

describe('B31: a practice game on Status', () => {
  const done = (attempt: Record<string, unknown>) => ({ state: 'done' as const, wire: null, attempt: { status: 'no_match', game: 'Congo', attempt: null, of: null, remaining: null, late: false, ...attempt } });

  it('says "Practice game N of X: not counting", or without a count when unlimited, and carries the count', () => {
    expect(practiceGameText({ n: 2, of: 3, remaining: 1 })).toBe('Practice game 2 of 3: not counting');
    expect(practiceGameText({ n: 7, of: 0, remaining: null })).toBe('Practice game: not counting');
    const reason = 'practice mode is on for this table — this play used no attempt and does not count for the tournament';
    expect(attemptStatusFor('k', done({ reason, practice: { n: 2, of: 3, remaining: 1 } }))).toEqual({
      key: 'k', state: 'no_match', n: null, of: null, remaining: null, late: false, game: 'Congo', needsStart: false,
      practice: { n: 2, of: 3, remaining: 1 }, text: 'Practice game 2 of 3: not counting',
    });
    expect(attemptStatusFor('k', done({ reason, practice: { n: 1, of: 0, remaining: null } }))).toMatchObject({ practice: { n: 1, of: 0, remaining: null }, text: 'Practice game: not counting' });
  });

  it('an ArcAid that sends no practice changes nothing', () => {
    const plain = attemptStatusFor('k', done({ reason: 'practice mode is on for this table' }));
    expect(plain).toEqual({ key: 'k', state: 'no_match', n: null, of: null, remaining: null, late: false, game: null, needsStart: false, text: '' });
    expect('practice' in plain).toBe(false);
  });
});

describe('B37: the words of the attempt controls', () => {
  it('names each table state', () => {
    expect(attemptTableText({ state: 'not_started', left: null, of: null, attempts: 'press start' }, null)).toBe('Not started: press Start attempts, then play');
    expect(attemptTableText({ state: 'counting', left: 3, of: 5, attempts: '3 of 5 left' }, null)).toBe('3 of 5 attempts left');
    expect(attemptTableText({ state: 'counting', left: 0, of: 5, attempts: '0 of 5 left' }, null)).toBe('No attempts left (of 5)');
    expect(attemptTableText({ state: 'practice', left: null, of: null, attempts: 'practice' }, null)).toBe('Paused for practice: games you start now use no attempt and do not count');
    expect(attemptTableText({ state: 'practice', left: null, of: null, attempts: 'practice' }, 1)).toBe('Paused for practice (1 practice game left): games you start now use no attempt and do not count');
    expect(attemptTableText({ state: 'unknown', left: null, of: null, attempts: 'closed soon' }, null)).toBe('closed soon');
  });

  it('words a pause, a resume, a refusal with ArcAid reason, and an answer it does not know', () => {
    expect(practicePressText('pause', { status: 'paused', code: null, reason: null, practiceLeft: 2 })).toEqual({ ok: true, text: 'Paused for practice: 2 practice games left. Games you start now use no attempt and go to the Global Scoreboard' });
    expect(practicePressText('pause', { status: 'paused', code: null, reason: null, practiceLeft: null }).text).toBe('Paused for practice. Games you start now use no attempt and go to the Global Scoreboard');
    expect(practicePressText('resume', { status: 'resumed', code: null, reason: null, practiceLeft: null })).toEqual({ ok: true, text: 'Attempts resumed: the next game you start counts' });
    expect(practicePressText('pause', { status: 'refused', code: 'NO_PRACTICE_LEFT', reason: 'You have used all your practice games on this table', practiceLeft: null })).toEqual({ ok: false, text: 'You have used all your practice games on this table' });
    expect(practicePressText('resume', { status: 'refused', code: 'NOT_FOUND', reason: null, practiceLeft: null })).toEqual({ ok: false, text: 'ArcAid refused Resume attempts (NOT_FOUND)' });
    expect(practicePressText('pause', { status: null, code: null, reason: null, practiceLeft: null })).toEqual({ ok: false, text: 'ArcAid answered "nothing" to Pause to practice' });
  });
});

describe('B37: the open tables on Status', () => {
  it('are read at start with the heartbeat (device and token only), limited ones kept, and again at each heartbeat, never sooner', async () => {
    const h = harness(base);
    await h.witness.start();
    await h.flush();
    expect(h.paths('/tile')).toHaveLength(1);
    expect(h.paths('/tile')[0]!.params).toEqual({ device: 'dev-1' });
    expect(h.witness.status().attemptTables).toEqual([
      { gameId: 'g-1', board: 'Fear Fest / Limited', table: 'Tales from the Crypt', closes: null, state: 'not_started', left: null, of: null, practiceLeft: null, text: 'Not started: press Start attempts, then play', actions: ['start'], press: null },
      { gameId: 'g-2', board: 'Fear Fest / Limited', table: 'Monster Bash', closes: null, state: 'counting', left: 3, of: 5, practiceLeft: null, text: '3 of 5 attempts left', actions: ['pause'], press: null },
    ]);
    h.clock.advance(60_000);
    await h.flush();
    expect(h.paths('/tile')).toHaveLength(1);
    h.clock.advance(60_000);
    await h.flush();
    expect(h.paths('/tile')).toHaveLength(2);
    await h.witness.stop();
  });

  it('an ArcAid without the tile (404) or one that names no table leaves them null; an outage keeps the last answer', async () => {
    const old = harness((path) => (path.endsWith('/tile') ? { status: 404 } : { status: 200, body: { ok: true } }));
    await old.witness.start();
    await old.flush();
    expect(old.witness.status().attemptTables).toBeNull();
    expect(old.witness.status().lastError).toBeNull();
    await old.witness.stop();

    const unnamed = harness((path) => (path.endsWith('/tile') ? { status: 200, body: { ok: true, openCount: '1', open1Table: 'Congo', open1Attempts: '2 of 3 left' } } : { status: 200, body: { ok: true } }));
    await unnamed.witness.start();
    await unnamed.flush();
    expect(unnamed.witness.status().attemptTables).toBeNull();
    await unnamed.witness.stop();

    const h = harness(base);
    await h.witness.start();
    await h.flush();
    h.setRespond((path) => (path.endsWith('/tile') ? { status: 503 } : { status: 200, body: { ok: true } }));
    h.clock.advance(120_000);
    await h.flush();
    expect(h.paths('/tile')).toHaveLength(2);
    expect(h.witness.status().attemptTables).toHaveLength(2);
    await h.witness.stop();
  });

  it('Start attempts on one table sends its game id alone, keeps the answer on its row and reads the tables again', async () => {
    const h = harness(base);
    await h.witness.start();
    await h.flush();
    h.setRespond((path) =>
      path.endsWith('/attempt-start')
        ? { status: 200, body: { ok: true, status: 'started', started: [{ game: 'Tales from the Crypt', gameId: 'g-1', tournamentId: 't', startedTs: 1, alreadyStarted: false }], sendingTo: 'Fear Fest / Limited · 5 OF 5 ATTEMPTS LEFT' } }
        : path.endsWith('/tile')
          ? { status: 200, body: { ...TILE, open1Attempts: '5 of 5 left', open1Can: 'pause', needsStart: undefined } }
          : { status: 200, body: { ok: true } },
    );
    const st = await h.witness.pressAttempts('g-1', 'start');
    expect(h.paths('/attempt-start').map((c) => c.params)).toEqual([{ device: 'dev-1', game: 'g-1' }]);
    expect(h.paths('/tile')).toHaveLength(2);
    expect(st.sendingTo).toBe('Fear Fest / Limited · 5 OF 5 ATTEMPTS LEFT');
    expect(st.attemptTables?.[0]).toMatchObject({
      gameId: 'g-1', state: 'counting', text: '5 of 5 attempts left', actions: ['pause'],
      press: { at: new Date(h.clock.now()).toISOString(), action: 'start', ok: true, text: 'Start attempts pressed for Tales from the Crypt' },
    });
    expect(h.statuses.at(-1)?.attemptTables?.[0]?.press?.action).toBe('start');
    await h.witness.stop();
  });

  it('Pause to practice keeps the practice games left on the paused table, Resume attempts forgets them; a refusal shows its reason', async () => {
    const h = harness(base);
    await h.witness.start();
    await h.flush();
    let paused = false;
    h.setRespond((path, params) => {
      if (path.endsWith('/attempt-pause')) {
        if (params['game'] === 'g-1') return { status: 200, body: { ok: true, status: 'refused', code: 'NOT_STARTED', reason: 'Press Start attempts first. Until you do, your plays here use no attempt anyway' } };
        paused = true;
        return { status: 200, body: { ok: true, status: 'paused', practiceLeft: '2' } };
      }
      if (path.endsWith('/attempt-resume')) {
        paused = false;
        return { status: 200, body: { ok: true, status: 'resumed' } };
      }
      if (path.endsWith('/tile')) return { status: 200, body: paused ? { ...TILE, open2Attempts: 'practice', open2Can: 'resume' } : TILE };
      return { status: 200, body: { ok: true } };
    });

    const p = await h.witness.pressAttempts('g-2', 'pause');
    expect(h.paths('/attempt-pause')[0]!.params).toEqual({ device: 'dev-1', game: 'g-2' });
    expect(p.attemptTables?.[1]).toMatchObject({
      state: 'practice', practiceLeft: 2, actions: ['resume'],
      text: 'Paused for practice (2 practice games left): games you start now use no attempt and do not count',
      press: { action: 'pause', ok: true, text: 'Paused for practice: 2 practice games left. Games you start now use no attempt and go to the Global Scoreboard' },
    });

    const r = await h.witness.pressAttempts('g-2', 'resume');
    expect(h.paths('/attempt-resume')[0]!.params).toEqual({ device: 'dev-1', game: 'g-2' });
    expect(r.attemptTables?.[1]).toMatchObject({ state: 'counting', practiceLeft: null, text: '3 of 5 attempts left', press: { action: 'resume', ok: true } });

    const refused = await h.witness.pressAttempts('g-1', 'pause');
    expect(refused.attemptTables?.[0]?.press).toMatchObject({ action: 'pause', ok: false, text: 'Press Start attempts first. Until you do, your plays here use no attempt anyway' });
    await h.witness.stop();
  });

  it('unpaired throws "not paired" without calling ArcAid; a 401 throws "unpaired by ArcAid" and records no press', async () => {
    const u = harness(base, { token: null });
    await u.witness.start();
    await expect(u.witness.pressAttempts('g-1', 'start')).rejects.toMatchObject({ kind: 'auth', message: 'not paired' });
    expect(u.paths('/attempt-start')).toHaveLength(0);
    expect(u.paths('/tile')).toHaveLength(0);
    expect(u.witness.status().attemptTables).toBeNull();
    await u.witness.stop();

    const h = harness(base);
    await h.witness.start();
    await h.flush();
    h.setRespond(() => ({ status: 401, body: { ok: false } }));
    await expect(h.witness.pressAttempts('g-2', 'pause')).rejects.toMatchObject({ kind: 'auth', message: 'unpaired by ArcAid' });
    expect(h.witness.status().attemptTables?.[1]?.press).toBeNull();
    await h.witness.stop();
  });

  it('unpairing clears the tables', async () => {
    const h = harness(base);
    await h.witness.start();
    await h.flush();
    expect(h.witness.status().attemptTables).toHaveLength(2);
    await h.witness.unpair();
    expect(h.witness.status().attemptTables).toBeNull();
    await h.witness.stop();
  });
});
