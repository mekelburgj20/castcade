import { describe, expect, it } from 'vitest';
import { ArcaidClient, ArcaidError, buildUrl, parseTile, type FetchLike } from './arcaid-client.js';

interface Recorded {
  url: URL;
  headers: Record<string, string>;
}

function fakeFetch(respond: (url: URL) => { status: number; body?: unknown } | Error): { fetch: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, headers: init.headers });
    const r = respond(url);
    if (r instanceof Error) throw r;
    const text = r.body === undefined ? '' : JSON.stringify(r.body);
    return { status: r.status, text: async () => text };
  };
  return { fetch, calls };
}

describe('ArcaidClient', () => {
  it('buildUrl joins the base and encodes params, dropping nulls', () => {
    expect(buildUrl('https://arcaid.app', 'api/witness/score', { device: 'd 1', score: 10, rom: null, partial: true, x: undefined })).toBe(
      'https://arcaid.app/api/witness/score?device=d+1&score=10&partial=1',
    );
    expect(buildUrl('http://localhost:3001/', 'api/witness/heartbeat', { device: 'd' })).toBe('http://localhost:3001/api/witness/heartbeat?device=d');
  });

  it('pair sends code, device, username and type=desktop without a token header, and returns the token', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { ok: true, token: 'tok_abc' } }));
    const client = new ArcaidClient({ baseUrl: 'https://arcaid.app', fetch });
    expect(await client.pair(' abc234 ', 'dev-1', 'MY-PC')).toBe('tok_abc');
    const call = calls[0];
    expect(call?.url.pathname).toBe('/api/witness/pair');
    expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual({ code: 'ABC234', device: 'dev-1', username: 'MY-PC', type: 'desktop' });
    expect(call?.headers['x-witness-token']).toBeUndefined();
  });

  it('pair surfaces the server message on 400 and classifies other failures', async () => {
    const bad = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 400, body: { ok: false, error: 'That pairing code has expired', code: 'CODE_EXPIRED' } })).fetch });
    await expect(bad.pair('X', 'd', 'l')).rejects.toMatchObject({ kind: 'client', status: 400, message: 'That pairing code has expired' });

    const noToken = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 200, body: { ok: true } })).fetch });
    await expect(noToken.pair('X', 'd', 'l')).rejects.toBeInstanceOf(ArcaidError);

    const down = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 503 })).fetch });
    await expect(down.heartbeat('t', 'd')).rejects.toMatchObject({ kind: 'server', status: 503, retryable: true });

    const offline = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => new TypeError('fetch failed')).fetch });
    await expect(offline.heartbeat('t', 'd')).rejects.toMatchObject({ kind: 'network', retryable: true });

    const revoked = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 401, body: { ok: false } })).fetch });
    await expect(revoked.heartbeat('t', 'd')).rejects.toMatchObject({ kind: 'auth', status: 401, message: 'unpaired by ArcAid', retryable: false });
  });

  it('checkin carries the token and returns the server time and routing line; absent fields are null', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { ok: true, ts: '2026-10-18 20:00:00', sendingTo: 'Room / Event · CHECKED IN · READY' } }));
    const client = new ArcaidClient({ baseUrl: 'https://arcaid.app', fetch });
    expect(await client.checkin('tok', 'd')).toEqual({ ts: '2026-10-18 20:00:00', sendingTo: 'Room / Event · CHECKED IN · READY' });
    expect(calls[0]?.url.pathname).toBe('/api/witness/checkin');
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ device: 'd' });
    expect(calls[0]?.headers['x-witness-token']).toBe('tok');

    const bare = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 200, body: { ok: true, ts: 't', sendingTo: '' } })).fetch });
    expect(await bare.checkin('tok', 'd')).toEqual({ ts: 't', sendingTo: null });
  });

  it('a launch-only report omits exit and dur', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { ok: true } }));
    const client = new ArcaidClient({ baseUrl: 'https://arcaid.app', fetch });
    await client.report('tok', { device: 'd', table: 'MM', launch: 1_700_000_000 });
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ device: 'd', table: 'MM', launch: '1700000000' });
  });

  it('report, score and heartbeat carry the token header and the documented params', async () => {
    const { fetch, calls } = fakeFetch((url) => (url.pathname.endsWith('/score') ? { status: 200, body: { ok: true, status: 'ingested', game: 'Medieval Madness' } } : { status: 200, body: { ok: true } }));
    const client = new ArcaidClient({ baseUrl: 'https://arcaid.app', fetch });
    await client.report('tok', { device: 'd', table: 'MM', launch: 1_700_000_000, exit: 1_700_000_300, dur: 300 });
    const wire = await client.score('tok', { device: 'd', table: 'MM', rom: 'mm_109c', score: 1089510, started: 1_700_000_000, ended: 1_700_000_300, dur: 300, reason: 'exit_sample' });
    await client.heartbeat('tok', 'd');
    expect(wire).toEqual({ status: 'ingested', game: 'Medieval Madness', reasons: [], fallback: null, notCounted: null });
    expect(calls.map((c) => c.url.pathname)).toEqual(['/api/witness/report', '/api/witness/score', '/api/witness/heartbeat']);
    for (const c of calls) expect(c.headers['x-witness-token']).toBe('tok');
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ device: 'd', table: 'MM', launch: '1700000000', exit: '1700000300', dur: '300' });
    expect(Object.fromEntries(calls[1]?.url.searchParams ?? [])).toEqual({
      device: 'd',
      table: 'MM',
      rom: 'mm_109c',
      score: '1089510',
      started: '1700000000',
      ended: '1700000300',
      dur: '300',
      reason: 'exit_sample',
    });
    expect(Object.fromEntries(calls[2]?.url.searchParams ?? [])).toEqual({ device: 'd' });
  });

  it('attempt sends the documented params and parses the answer; the score repeats the key and reads its attempt', async () => {
    const { fetch, calls } = fakeFetch((url) =>
      url.pathname.endsWith('/attempt')
        ? { status: 200, body: { ok: true, status: 'counted', game: 'Monster Bash', attempt: 2, of: 5, remaining: 3, late: 0 } }
        : { status: 200, body: { ok: true, status: 'ingested', game: 'Monster Bash', attempt: { n: 2, of: 5, remaining: 3 } } },
    );
    const client = new ArcaidClient({ baseUrl: 'https://arcaid.app', fetch });
    const a = await client.attempt('tok', { device: 'd', table: 'Monster Bash (Williams 1998)', rom: 'mb_106b', slug: null, vps_game: 'F1Skyh5h', vps_table: null, started: 1_700_000_000, key: '2026-10-22T16:07:18#89430', players: 1 });
    expect(a).toEqual({ status: 'counted', game: 'Monster Bash', attempt: 2, of: 5, remaining: 3, late: false });
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      device: 'd',
      table: 'Monster Bash (Williams 1998)',
      rom: 'mb_106b',
      vps_game: 'F1Skyh5h',
      started: '1700000000',
      key: '2026-10-22T16:07:18#89430',
      players: '1',
    });
    expect(calls[0]?.headers['x-witness-token']).toBe('tok');
    const wire = await client.score('tok', { device: 'd', table: 'Monster Bash (Williams 1998)', rom: 'mb_106b', score: 228982910, started: 1_700_000_000, ended: 1_700_000_900, dur: 900, reason: 'game_over', attempt: '2026-10-22T16:07:18#89430' });
    expect(Object.fromEntries(calls[1]?.url.searchParams ?? [])).toMatchObject({ attempt: '2026-10-22T16:07:18#89430' });
    expect(wire).toEqual({ status: 'ingested', game: 'Monster Bash', reasons: [], fallback: null, notCounted: null, attempt: { n: 2, of: 5, remaining: 3 } });
  });

  it('score parses the tournament object (§18, D1.7); a malformed one is null, an absent one is absent', async () => {
    const ask = async (tournament?: unknown) => {
      const { fetch } = fakeFetch(() => ({ status: 200, body: { ok: true, status: 'ingested', game: 'G', ...(tournament === undefined ? {} : { tournament }) } }));
      return (await new ArcaidClient({ baseUrl: 'https://a', fetch }).score('tok', { device: 'd', table: 'T', rom: null, score: 1, started: 1, ended: 2, dur: 1, reason: 'game_over' })).tournament;
    };
    expect(await ask({ id: 42, name: 'Fear Fest', integrity_mode: 'Sanctioned', closes_at: '2026-11-01T00:00:00Z' })).toEqual({ id: '42', name: 'Fear Fest', integrityMode: 'sanctioned', closesAt: '2026-11-01T00:00:00Z' });
    expect(await ask({ id: 'abc', name: 'Open One', integrity_mode: 'open', closes_at: null })).toEqual({ id: 'abc', name: 'Open One', integrityMode: 'open', closesAt: null });
    expect(await ask({ id: 1, name: 'X', integrity_mode: 'weird', closes_at: 'not a date' })).toEqual({ id: '1', name: 'X', integrityMode: null, closesAt: null });
    expect(await ask({ id: 1 })).toBeNull();
    expect(await ask('nope')).toBeNull();
    expect(await ask(null)).toBeNull();
    expect(await ask()).toBeUndefined();
  });

  it("B21: attempt carries ArcAid's refusal reason when it sends one", async () => {
    const reason = 'you have not pressed Start attempts for this table on Arcaid yet — this play used no attempt';
    const client = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 200, body: { ok: true, status: 'no_match', game: 'Monster Bash', attempt: null, of: null, remaining: null, late: false, reason } })).fetch });
    expect(await client.attempt('tok', { device: 'd', table: 'Monster Bash (Williams 1998)', rom: 'mb_106b', started: 1, key: 'k' })).toMatchObject({ status: 'no_match', game: 'Monster Bash', reason });
  });

  it('B21: attemptStart sends the device, token and the named table, and parses started / nothing_to_start / no_match', async () => {
    const { fetch, calls } = fakeFetch(() => ({
      status: 200,
      body: {
        ok: true,
        status: 'started',
        started: [
          { game: 'Monster Bash', gameId: 'g1', tournamentId: 't1', startedTs: 1_761_800_000, alreadyStarted: false },
          { game: 'Tales from the Crypt', gameId: 'g2', tournamentId: 't1', startedTs: 1_761_700_000, alreadyStarted: true },
        ],
        sendingTo: 'Room / Event · 4 OF 5 ATTEMPTS LEFT',
      },
    }));
    const client = new ArcaidClient({ baseUrl: 'https://arcaid.app', fetch });
    const a = await client.attemptStart('tok', { device: 'd', table: 'Monster Bash (Williams 1998)', rom: 'mb_106b', slug: null, vps_game: 'F1Skyh5h', play_device: 'pc' });
    expect(calls[0]?.url.pathname).toBe('/api/witness/attempt-start');
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ device: 'd', table: 'Monster Bash (Williams 1998)', rom: 'mb_106b', vps_game: 'F1Skyh5h', play_device: 'pc' });
    expect(calls[0]?.headers['x-witness-token']).toBe('tok');
    expect(a).toEqual({
      status: 'started',
      started: [
        { game: 'Monster Bash', gameId: 'g1', tournamentId: 't1', startedTs: 1_761_800_000, alreadyStarted: false },
        { game: 'Tales from the Crypt', gameId: 'g2', tournamentId: 't1', startedTs: 1_761_700_000, alreadyStarted: true },
      ],
      reason: null,
      sendingTo: 'Room / Event · 4 OF 5 ATTEMPTS LEFT',
    });

    const none = fakeFetch(() => ({ status: 200, body: { ok: true, status: 'nothing_to_start', started: [], reason: 'no limited-attempts table needing Start attempts is open for this device', sendingTo: 'Room / Event' } }));
    const bare = await new ArcaidClient({ baseUrl: 'https://a', fetch: none.fetch }).attemptStart('tok', { device: 'd' });
    expect(Object.fromEntries(none.calls[0]?.url.searchParams ?? [])).toEqual({ device: 'd' });
    expect(bare).toEqual({ status: 'nothing_to_start', started: [], reason: 'no limited-attempts table needing Start attempts is open for this device', sendingTo: 'Room / Event' });

    const miss = fakeFetch(() => ({ status: 200, body: { ok: true, status: 'no_match', started: [], reason: '"Medieval Madness" is not an open limited-attempts table needing Start attempts for this device', sendingTo: null } }));
    expect(await new ArcaidClient({ baseUrl: 'https://a', fetch: miss.fetch }).attemptStart('tok', { device: 'd', table: 'Medieval Madness' })).toEqual({
      status: 'no_match',
      started: [],
      reason: '"Medieval Madness" is not an open limited-attempts table needing Start attempts for this device',
      sendingTo: null,
    });
  });

  it('B21: attemptStart maps 401 to the auth failure attempt() uses', async () => {
    const revoked = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 401, body: { ok: false } })).fetch });
    await expect(revoked.attemptStart('t', { device: 'd' })).rejects.toMatchObject({ kind: 'auth', status: 401, message: 'unpaired by ArcAid', retryable: false });
    await expect(revoked.attempt('t', { device: 'd', table: 'x', rom: null, started: 1, key: 'k' })).rejects.toMatchObject({ kind: 'auth', status: 401, message: 'unpaired by ArcAid' });
  });

  it('B31: attempt reads the practice count of a practice game, unlimited included, and nothing when absent or malformed', async () => {
    const answer = (practice: unknown) =>
      new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 200, body: { ok: true, status: 'no_match', game: 'Congo', attempt: null, of: null, remaining: null, late: false, reason: 'practice mode is on for this table', ...(practice === undefined ? {} : { practice }) } })).fetch }).attempt('t', { device: 'd', table: 'Congo', rom: 'congo_21', started: 1, key: 'k' });
    expect((await answer({ n: 2, of: 3, remaining: 1 })).practice).toEqual({ n: 2, of: 3, remaining: 1 });
    expect((await answer({ n: 4, of: 0, remaining: null })).practice).toEqual({ n: 4, of: 0, remaining: null });
    const none = await answer(undefined);
    expect('practice' in none).toBe(false);
    expect(none).toMatchObject({ status: 'no_match', game: 'Congo', reason: 'practice mode is on for this table' });
    expect('practice' in (await answer({ of: 3 }))).toBe(false);
    expect('practice' in (await answer('yes'))).toBe(false);
  });

  it('B37: tile reads the open limited-attempts tables with what may be pressed, and drops unlimited cards', async () => {
    const { fetch, calls } = fakeFetch(() => ({
      status: 200,
      body: {
        ok: true,
        now: '1764800000',
        account: 'Owner',
        openCount: '4',
        open1Name: 'Fear Fest / Limited', open1Table: 'Tales from the Crypt', open1Attempts: 'press start', open1Game: 'g-1', open1Can: 'start',
        open2Name: 'Fear Fest / Limited', open2Table: 'Monster Bash', open2Closes: '1764900000', open2Attempts: '3 of 5 left', open2Game: 'g-2', open2Can: 'pause',
        open3Name: 'Fear Fest / Limited', open3Table: 'Congo', open3Attempts: 'practice', open3Game: 'g-3', open3Can: 'resume,bogus',
        open4Name: 'Weekly', open4Table: 'Medieval Madness', open4Game: 'g-4',
        needsStart: '1',
      },
    }));
    const tile = await new ArcaidClient({ baseUrl: 'https://a', fetch }).tile('tok', 'dev-1');
    expect(calls[0]?.url.pathname).toBe('/api/witness/tile');
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ device: 'dev-1' });
    expect(calls[0]?.headers['x-witness-token']).toBe('tok');
    expect(tile).toEqual({
      perTable: true,
      openCount: 4,
      needsStart: true,
      tables: [
        { gameId: 'g-1', board: 'Fear Fest / Limited', table: 'Tales from the Crypt', closes: null, state: 'not_started', left: null, of: null, attempts: 'press start', can: ['start'] },
        { gameId: 'g-2', board: 'Fear Fest / Limited', table: 'Monster Bash', closes: 1764900000, state: 'counting', left: 3, of: 5, attempts: '3 of 5 left', can: ['pause'] },
        { gameId: 'g-3', board: 'Fear Fest / Limited', table: 'Congo', closes: null, state: 'practice', left: null, of: null, attempts: 'practice', can: ['resume'] },
      ],
    });
  });

  it('B37: an ArcAid that names no card (before 2.296.0) or sends no open block is not per-table; no open card at all is', () => {
    expect(parseTile({ openCount: '1', open1Name: 'Fear Fest', open1Table: 'Congo', open1Attempts: '2 of 3 left' })).toMatchObject({ perTable: false, tables: [] });
    expect(parseTile({ now: '1', account: 'Owner' })).toEqual({ perTable: false, openCount: null, tables: [], needsStart: false });
    expect(parseTile({ openCount: '0' })).toEqual({ perTable: true, openCount: 0, tables: [], needsStart: false });
    expect(parseTile({ openCount: '1', open1Game: 'g', open1Attempts: 'something new' }).tables[0]).toMatchObject({ state: 'unknown', attempts: 'something new', can: [] });
  });

  it('B37: tile maps a 404 (an ArcAid without the route) to a client failure and a 401 to unpaired', async () => {
    const old = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 404 })).fetch });
    await expect(old.tile('t', 'd')).rejects.toMatchObject({ kind: 'client', status: 404, retryable: false });
    const revoked = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 401, body: { ok: false } })).fetch });
    await expect(revoked.tile('t', 'd')).rejects.toMatchObject({ kind: 'auth', status: 401, message: 'unpaired by ArcAid' });
  });

  it('B37: attemptPractice sends pause / resume with the game, and parses paused, resumed and refused', async () => {
    const { fetch, calls } = fakeFetch((url) =>
      url.pathname.endsWith('/attempt-pause')
        ? { status: 200, body: { ok: true, status: 'paused', practiceLeft: '2' } }
        : url.searchParams.get('game') === 'g-x'
          ? { status: 200, body: { ok: true, status: 'refused', code: 'NOT_FOUND', reason: 'That table is not one you can pause here' } }
          : { status: 200, body: { ok: true, status: 'resumed' } },
    );
    const client = new ArcaidClient({ baseUrl: 'https://a', fetch });
    expect(await client.attemptPractice('tok', 'pause', { device: 'd', game: 'g-2' })).toEqual({ status: 'paused', code: null, reason: null, practiceLeft: 2 });
    expect(calls[0]?.url.pathname).toBe('/api/witness/attempt-pause');
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ device: 'd', game: 'g-2' });
    expect(calls[0]?.headers['x-witness-token']).toBe('tok');
    expect(await client.attemptPractice('tok', 'resume', { device: 'd', game: 'g-2' })).toEqual({ status: 'resumed', code: null, reason: null, practiceLeft: null });
    expect(calls[1]?.url.pathname).toBe('/api/witness/attempt-resume');
    expect(await client.attemptPractice('tok', 'resume', { device: 'd', game: 'g-x' })).toEqual({ status: 'refused', code: 'NOT_FOUND', reason: 'That table is not one you can pause here', practiceLeft: null });
  });

  it('B37: attemptPractice maps 401 to unpaired, 400 to a client failure, a 404 (an ArcAid before 2.296.0) likewise', async () => {
    const revoked = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 401, body: { ok: false } })).fetch });
    await expect(revoked.attemptPractice('t', 'pause', { device: 'd', game: 'g' })).rejects.toMatchObject({ kind: 'auth', status: 401, message: 'unpaired by ArcAid' });
    const bad = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 400, body: { ok: false } })).fetch });
    await expect(bad.attemptPractice('t', 'resume', { device: 'd', game: 'g' })).rejects.toMatchObject({ kind: 'client', status: 400 });
    const old = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 404 })).fetch });
    await expect(old.attemptPractice('t', 'pause', { device: 'd', game: 'g' })).rejects.toMatchObject({ kind: 'client', status: 404 });
  });

  it('B37: attemptStart names one table by game id', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { ok: true, status: 'started', started: [{ game: 'Congo', gameId: 'g-3', tournamentId: 't', startedTs: 1, alreadyStarted: false }], sendingTo: 'x' } }));
    await new ArcaidClient({ baseUrl: 'https://a', fetch }).attemptStart('tok', { device: 'd', game: 'g-3' });
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ device: 'd', game: 'g-3' });
  });

  it('times out a hanging request as a network failure', async () => {
    const hanging: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    const client = new ArcaidClient({ baseUrl: 'https://a', fetch: hanging, timeoutMs: 20 });
    await expect(client.heartbeat('t', 'd')).rejects.toMatchObject({ kind: 'network', message: /did not answer within 20 ms/ });
  });

  it('E8 (ArcAid W99): the heartbeat answer carries a log request id; the bundle is one POST with the token; a failure is a GET', async () => {
    const id = 'ab'.repeat(16);
    const sent: Array<{ method: string; path: string; query: Record<string, string>; token: string | undefined; type: string | undefined; bytes: number | null }> = [];
    let answer: unknown = { ok: true, logs: id };
    const fetch: FetchLike = async (input, init) => {
      const url = new URL(input);
      sent.push({ method: init.method, path: url.pathname, query: Object.fromEntries(url.searchParams), token: init.headers['x-witness-token'], type: init.headers['content-type'], bytes: init.body?.length ?? null });
      return { status: 200, text: async () => JSON.stringify(answer) };
    };
    const lines: string[] = [];
    const client = new ArcaidClient({ baseUrl: 'https://arcaid.app', fetch, log: (l) => lines.push(l) });
    expect(await client.heartbeat('tok', 'd')).toEqual({ logs: id });
    for (const bad of [{ ok: true }, { ok: true, logs: 'NOT-AN-ID' }, { ok: true, logs: 7 }]) {
      answer = bad;
      expect(await client.heartbeat('tok', 'd')).toEqual({ logs: null });
    }
    sent.length = 0;
    await client.uploadLogs('tok', 'd', id, new Uint8Array(2048));
    await client.logsFailed('tok', 'd', id, 'upload_failed');
    expect(sent).toEqual([
      { method: 'POST', path: '/api/witness/logs', query: { device: 'd', request: id }, token: 'tok', type: 'application/x-tar', bytes: 2048 },
      { method: 'GET', path: '/api/witness/logs/fail', query: { device: 'd', request: id, reason: 'upload_failed' }, token: 'tok', type: undefined, bytes: null },
    ]);
    expect(lines.some((l) => /POST api\/witness\/logs 2048 bytes$/.test(l))).toBe(true);
    expect(lines.join('\n')).not.toContain('tok');
  });

  it("E8.3 (ArcAid W105): requestLogs asks for a share-on-receipt request and returns its id; a refusal keeps ArcAid's code", async () => {
    const id = 'ab'.repeat(16);
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { ok: true, status: 'pending', id } }));
    const client = new ArcaidClient({ baseUrl: 'https://arcaid.app', fetch });
    expect(await client.requestLogs('tok', 'd')).toEqual({ id, status: 'pending' });
    expect(calls[0]?.url.pathname).toBe('/api/witness/logs/request');
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({ device: 'd' });
    expect(calls[0]?.headers['x-witness-token']).toBe('tok');

    const noId = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 200, body: { ok: true, status: 'requested', id: '../x' } })).fetch });
    await expect(noId.requestLogs('t', 'd')).rejects.toMatchObject({ kind: 'client', message: 'ArcAid returned no log request' });

    const limited = new ArcaidClient({ baseUrl: 'https://a', fetch: fakeFetch(() => ({ status: 429, body: { ok: false, code: 'LIMITED' } })).fetch });
    await expect(limited.requestLogs('t', 'd')).rejects.toMatchObject({ kind: 'client', status: 429, body: { code: 'LIMITED' }, retryable: false });
  });
});
