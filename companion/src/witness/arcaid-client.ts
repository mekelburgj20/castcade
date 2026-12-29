/**
 * Thin client for ArcAid's device-facing Witness endpoints. Every call is a GET with query
 * parameters (the shape the AtGames cabinet SDK forced on the server) and the device token in the
 * `x-witness-token` header; the one POST is the log bundle (E8, ArcAid W99). Timestamps on the wire are epoch SECONDS (`WitnessService` floors
 * them and `VpxScoreIngestService` converts seconds to SQLite datetimes).
 *
 * `fetch` is injectable so tests never open a socket. Failures are classified, never swallowed:
 * `network` (no response, timeout) and `server` (5xx) are retryable, `auth` (401) and `client`
 * (other 4xx) are final.
 */

export type FetchLike = (input: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; signal: AbortSignal; body?: Uint8Array }) => Promise<FetchResponseLike>;

export interface FetchResponseLike {
  status: number;
  text(): Promise<string>;
}

export type QueryParams = Record<string, string | number | boolean | null | undefined>;

export type ArcaidFailureKind = 'network' | 'server' | 'auth' | 'client';

export class ArcaidError extends Error {
  readonly kind: ArcaidFailureKind;
  readonly status: number | null;
  readonly body: unknown;

  constructor(kind: ArcaidFailureKind, message: string, status: number | null = null, body: unknown = null) {
    super(message);
    this.name = 'ArcaidError';
    this.kind = kind;
    this.status = status;
    this.body = body;
  }

  get retryable(): boolean {
    return this.kind === 'network' || this.kind === 'server';
  }
}

export interface ArcaidResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface CheckinResult {
  /** The server's own timestamp of the check-in (the device sends none). */
  ts: string | null;
  /** Where this device's scores go, as ArcAid words it (P9b), e.g. `Room / Tournament · CHECKED IN · READY`. */
  sendingTo: string | null;
}

/** ArcAid `docs/arcaid-side-changes.md` §18 (D1.7): the tournament that took a play, with its integrity mode and close time. */
export interface ScoreTournament {
  id: string;
  name: string;
  integrityMode: 'open' | 'sanctioned' | null;
  closesAt: string | null;
}

/** Parse §18's `tournament` object; anything malformed is null (an older ArcAid sends none). */
export function parseTournament(v: unknown): ScoreTournament | null {
  if (typeof v !== 'object' || v === null) return null;
  const t = v as Record<string, unknown>;
  const id = typeof t['id'] === 'number' && Number.isFinite(t['id']) ? String(t['id']) : typeof t['id'] === 'string' && t['id'].trim() ? t['id'] : null;
  if (id === null || typeof t['name'] !== 'string') return null;
  const mode = typeof t['integrity_mode'] === 'string' ? t['integrity_mode'].toLowerCase() : null;
  const closes = t['closes_at'];
  return {
    id,
    name: t['name'],
    integrityMode: mode === 'open' || mode === 'sanctioned' ? mode : null,
    closesAt: typeof closes === 'string' && !Number.isNaN(Date.parse(closes)) ? closes : null,
  };
}

export interface ScoreWireStatus {
  /**
   * `ingested` | `duplicate` | `global` | `global_duplicate` | `no_match` | `invalid` (suppressed arrives as
   * `duplicate`) | `not_sanctioned` (ArcAid 2.165.0: a Sanctioned tournament held the score out; `reasons`
   * says why and `fallback` where the play went instead, normally `global`).
   */
  status: string | null;
  game: string | null;
  reasons: string[];
  fallback: string | null;
  /** ArcAid W27 (ADR 0033 §5): why the play counted in no tournament when it went to Global or nowhere (B20). */
  notCounted: string | null;
  /** ArcAid 2.167.0 (ADR 0029): on a limited-attempts board, which attempt this score used. */
  attempt?: { n: number; of: number; remaining: number } | null;
  /** ArcAid §18 (D1.7): the tournament that took the play (ingested / duplicate); absent when none, null when malformed. */
  tournament?: ScoreTournament | null;
}

/**
 * The answer to `GET /api/witness/attempt` (ArcAid 2.167.0, ADR 0029). `counted` = a slot was used
 * (`attempt` is 1-based, `remaining = of − attempt`); `over_limit` = no slot left, the start is
 * recorded anyway; `unlimited` = the matched tournament has no limit; `no_match` = nothing matched.
 * `late` = the start reached the server more than 120 s after it happened: the slot is used and the
 * score of that game will be refused.
 */
export interface AttemptWireAnswer {
  status: 'counted' | 'over_limit' | 'unlimited' | 'no_match' | string | null;
  game: string | null;
  attempt: number | null;
  of: number | null;
  remaining: number | null;
  late: boolean;
  /**
   * ArcAid's words when it refused the start, e.g. `ATTEMPT_REFUSAL_TEXT.not_started` on a `no_match` (W38: the
   * player has not pressed Start attempts). Present only when the server sent one (B21).
   */
  reason?: string;
  /**
   * B31 (ArcAid 2.266.0, W126, ADR 0043 "The wire"): the start was a practice game (the player's attempts on the table
   * are paused): `no_match`, no attempt used, the score goes to the Global Scoreboard. `n` = this practice game, `of` =
   * the cap (0 = unlimited), `remaining` = practice games left (null when unlimited). Present only when the server sent it.
   */
  practice?: PracticeCount;
}

/** B31: ArcAid's `PracticeCount` on the attempt answer. */
export interface PracticeCount {
  n: number;
  /** The cap on practice games on this table; 0 = unlimited. */
  of: number;
  /** Practice games left after this one; null when unlimited. */
  remaining: number | null;
}

/** B37 (ArcAid W126.3): what a player may press on one table from a device, as the tile's `open<N>Can` lists it. */
export type AttemptAction = 'start' | 'pause' | 'resume';

/**
 * B37: one open card of `GET /api/witness/tile` (ArcAid W105, `WitnessTileService.openBlock`) on a limited-attempts
 * board (a card with `open<N>Attempts`; an unlimited card carries none and is not kept). The text is ArcAid's
 * cabinet-safe text (`cabinetText`: ASCII, at most 48 / 60 characters).
 */
export interface TileTable {
  /** `open<N>Game`: the game id the per-table presses name (`game=`). */
  gameId: string;
  /** `open<N>Name`: `<room> / <tournament>`. */
  board: string | null;
  /** `open<N>Table`: the table (game) name. */
  table: string | null;
  /** `open<N>Closes`: epoch seconds the table closes (a round's end, a scheduled rotation), else null. */
  closes: number | null;
  /**
   * From `open<N>Attempts`: `not_started` ("press start": the tournament requires Start attempts and it is not pressed),
   * `practice` (the player's attempts are paused: the next game is a practice game), `counting` ("<left> of <limit>
   * left"), `unknown` (words this build does not know; `attempts` has them).
   */
  state: 'not_started' | 'practice' | 'counting' | 'unknown';
  left: number | null;
  of: number | null;
  /** `open<N>Attempts` as ArcAid sent it. */
  attempts: string;
  /** `open<N>Can`: what the player may press here now, in ArcAid's order. */
  can: AttemptAction[];
}

/** B37: the part of `GET /api/witness/tile` the attempt controls read. */
export interface TileAnswer {
  /**
   * ArcAid names each card's game (`open<N>Game`, W126.3, ArcAid 2.296.0), so a table can be pressed on its own; also
   * true when ArcAid lists no open card at all (nothing to press either way). False for an ArcAid before it, and when
   * the answer has no open cards block (`openCount` absent: the server's step failed).
   */
  perTable: boolean;
  /** `openCount`: every open card, unlimited ones included; null when absent. */
  openCount: number | null;
  /** The limited-attempts cards, in ArcAid's order (grouped by tournament, soonest close first). */
  tables: TileTable[];
  /** `needsStart`: some table would be pressed by `/witness/attempt-start` now. */
  needsStart: boolean;
}

/**
 * B37: the answer to `GET /api/witness/attempt-pause|attempt-resume?game=` (ArcAid W126.3, 2.296.0): `paused` |
 * `resumed` | `refused` (`code`, e.g. `NOT_OFFERED`, `NO_PRACTICE_LEFT`, `NOT_STARTED`, and `reason`, ArcAid's
 * words). `practiceLeft`: practice games left after a pause on a table with a cap; null otherwise.
 */
export interface PracticePressAnswer {
  status: 'paused' | 'resumed' | 'refused' | string | null;
  code: string | null;
  reason: string | null;
  practiceLeft: number | null;
}

/** The most `open<N>` cards read from one tile answer (ArcAid sends at most 12, `TILE_MAX_OPEN_CARDS`). */
const TILE_MAX_CARDS = 50;

/** B37: `open<N>Attempts` → the card's state. */
function tileAttemptState(words: string): Pick<TileTable, 'state' | 'left' | 'of'> {
  const w = words.trim().toLowerCase();
  if (w === 'press start') return { state: 'not_started', left: null, of: null };
  if (w === 'practice') return { state: 'practice', left: null, of: null };
  const m = /^(\d+) of (\d+) left$/.exec(w);
  if (m) return { state: 'counting', left: Number(m[1]), of: Number(m[2]) };
  return { state: 'unknown', left: null, of: null };
}

/** B37: read the tile's flat `open<N>*` fields (every value a string; a field that does not apply is absent). */
export function parseTile(body: Record<string, unknown>): TileAnswer {
  const text = (k: string): string | null => {
    const v = body[k];
    return typeof v === 'string' && v.trim() !== '' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
  };
  const openCount = num(body['openCount']);
  const shown = openCount === null ? 0 : Math.min(Math.max(0, Math.floor(openCount)), TILE_MAX_CARDS);
  const tables: TileTable[] = [];
  let named = false;
  for (let n = 1; n <= shown; n++) {
    const gameId = text(`open${n}Game`);
    if (gameId) named = true;
    const attempts = text(`open${n}Attempts`);
    if (!gameId || attempts === null) continue; // an unlimited card, or one ArcAid could not name
    const can = (text(`open${n}Can`) ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is AttemptAction => s === 'start' || s === 'pause' || s === 'resume');
    tables.push({
      gameId,
      board: text(`open${n}Name`),
      table: text(`open${n}Table`),
      closes: num(body[`open${n}Closes`]),
      ...tileAttemptState(attempts),
      attempts,
      can: [...new Set(can)],
    });
  }
  return {
    perTable: openCount !== null && (openCount === 0 || named),
    openCount,
    tables,
    needsStart: body['needsStart'] === '1' || body['needsStart'] === 1 || body['needsStart'] === true,
  };
}

export type AttemptParams = {
  device: string;
  table: string;
  rom: string | null;
  slug?: string | null;
  vps_game?: string | null;
  vps_table?: string | null;
  /** Epoch seconds, device clock, the moment the game started. */
  started: number;
  /** Opaque, unique per device per game start; the score call repeats it as `attempt=<key>`. */
  key: string;
  players?: number | null;
  play_device?: 'pc' | 'vr_headset';
};

/**
 * `GET /api/witness/attempt-start` (ArcAid 2.188.0, W45, ADR 0033 §4): the device twin of the web "Start attempts"
 * button. With no table named every open start-required limited table this device's plays land on is pressed; the
 * identity fields narrow it to the loaded table's games, read exactly as on the attempt call.
 */
export type AttemptStartParams = {
  device: string;
  table?: string | null;
  rom?: string | null;
  slug?: string | null;
  vps_game?: string | null;
  play_device?: 'pc' | 'vr_headset';
  /** B37 (ArcAid W126.3): one table by its game id (the tile's `open<N>Game`); the identity fields are then not sent. */
  game?: string | null;
};

export interface AttemptStartRow {
  game: string;
  gameId: string;
  tournamentId: string;
  /** Epoch seconds of the press ArcAid keeps (first press wins). */
  startedTs: number | null;
  /** The table had been pressed before; the original time stands. */
  alreadyStarted: boolean;
}

/**
 * The press's answer, always a 200: `started` (at least one row), `nothing_to_start` (no start-required table routes
 * from this device; `reason`), `no_match` (the named table is not one of them; `reason`). `sendingTo` is the
 * heartbeat's routing line, the same text the check-in carries.
 */
export interface AttemptStartAnswer {
  status: 'started' | 'nothing_to_start' | 'no_match' | string | null;
  started: AttemptStartRow[];
  reason: string | null;
  sendingTo: string | null;
}

export interface ArcaidClientOptions {
  baseUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** One line per request sent and per answer received (diagnostics: how many sends a score took). */
  log?: (line: string) => void;
}

export const DEFAULT_TIMEOUT_MS = 15_000;
/** E8: the log bundle is up to 12 MB over a tester's uplink. */
export const UPLOAD_TIMEOUT_MS = 180_000;
/** ArcAid's log request id (W99): 32 lowercase hex. */
const LOG_REQUEST_ID = /^[0-9a-f]{32}$/;

export function buildUrl(baseUrl: string, path: string, params: QueryParams): string {
  const url = new URL(path, baseUrl.replace(/\/+$/, '') + '/');
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    url.searchParams.set(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  }
  return url.toString();
}

function parseBody(text: string): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

/** A finite number from the wire (number or numeric string), else null. */
function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

let requestSeq = 0;

export class ArcaidClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly log: ((line: string) => void) | null;

  constructor(opts: ArcaidClientOptions) {
    this.baseUrl = opts.baseUrl;
    this.fetchImpl = opts.fetch ?? defaultFetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.log = opts.log ?? null;
  }

  /** One GET. Resolves on 2xx; throws `ArcaidError` for everything else. */
  get(path: string, params: QueryParams, token: string | null): Promise<ArcaidResponse> {
    return this.send('GET', path, params, token, null, this.timeoutMs);
  }

  /** E8: one POST with a raw body (the log bundle); the same answers and errors as `get`. */
  post(path: string, params: QueryParams, token: string | null, body: Uint8Array, timeoutMs = UPLOAD_TIMEOUT_MS): Promise<ArcaidResponse> {
    return this.send('POST', path, params, token, body, timeoutMs);
  }

  private async send(method: 'GET' | 'POST', path: string, params: QueryParams, token: string | null, payload: Uint8Array | null, timeoutMs: number): Promise<ArcaidResponse> {
    const url = buildUrl(this.baseUrl, path, params);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token) headers['x-witness-token'] = token;
    if (payload) headers['content-type'] = 'application/x-tar';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const seq = ++requestSeq;
    const startedAt = Date.now();
    // Never the token; the score and table are enough to tie a send to a capture.
    this.log?.(`arcaid: #${seq} ${method} ${path}${payload ? ` ${payload.length} bytes` : ''}${params['score'] !== undefined ? ` score=${String(params['score'])}` : ''}${params['table'] !== undefined ? ` table="${String(params['table'])}"` : ''}`);
    let res: FetchResponseLike;
    try {
      res = await this.fetchImpl(url, { method, headers, signal: controller.signal, ...(payload ? { body: payload } : {}) });
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error && err.name === 'AbortError' ? `ArcAid did not answer within ${timeoutMs} ms` : `ArcAid unreachable: ${err instanceof Error ? err.message : String(err)}`;
      this.log?.(`arcaid: #${seq} failed after ${Date.now() - startedAt} ms: ${msg}`);
      throw new ArcaidError('network', msg);
    }
    clearTimeout(timer);
    const body = parseBody(await res.text().catch(() => ''));
    this.log?.(`arcaid: #${seq} ${res.status} in ${Date.now() - startedAt} ms${typeof body['status'] === 'string' ? ` status=${body['status']}` : ''}`);
    if (res.status >= 200 && res.status < 300) return { status: res.status, body };
    const detail = typeof body['error'] === 'string' ? body['error'] : `HTTP ${res.status}`;
    if (res.status === 401) throw new ArcaidError('auth', 'unpaired by ArcAid', 401, body);
    if (res.status >= 500) throw new ArcaidError('server', `ArcAid error: ${detail}`, res.status, body);
    throw new ArcaidError('client', detail, res.status, body);
  }

  /**
   * Redeem a pairing code: `GET /api/witness/pair?code&device&username&type=desktop`. `type` is
   * read by the ArcAid change that adds desktop devices (docs/arcaid-side-changes.md §1); today's
   * server ignores it. Returns the device token, shown once.
   */
  async pair(code: string, deviceId: string, label: string): Promise<string> {
    const { body } = await this.get('api/witness/pair', { code: code.trim().toUpperCase(), device: deviceId, username: label, type: 'desktop' }, null);
    const token = body['token'];
    if (typeof token !== 'string' || !token) throw new ArcaidError('client', 'ArcAid returned no token', 200, body);
    return token;
  }

  /**
   * `GET /api/witness/report` — one table session (epoch seconds), upserted on (device, table,
   * launch): a launch-only report (no `exit`) opens the session in ArcAid's event lobby, the
   * later report with `exit` closes it.
   */
  async report(token: string, params: { device: string; table: string; launch: number; exit?: number | null; dur?: number | null }): Promise<void> {
    await this.get('api/witness/report', params, token);
  }

  /**
   * `GET /api/witness/checkin` — "no table is open on this machine right now" (ADR 0021 tier 2).
   * The server stamps the time; the reply carries the routing line and, when the device's
   * tournament is an event whose check-in window is open, the player's green light.
   */
  async checkin(token: string, device: string): Promise<CheckinResult> {
    const { body } = await this.get('api/witness/checkin', { device }, token);
    return {
      ts: typeof body['ts'] === 'string' ? body['ts'] : null,
      sendingTo: typeof body['sendingTo'] === 'string' && body['sendingTo'] ? body['sendingTo'] : null,
    };
  }

  /**
   * `GET /api/witness/score` — one game's score. A 200 is final whatever `status` says (no_match
   * is a normal answer); only transport failures and 5xx are retried.
   */
  async score(
    token: string,
    params: {
      device: string;
      table: string;
      rom: string | null;
      /** A second name key for the same table (ArcAid turns `-`/`_` into spaces and normalises it). */
      slug?: string | null;
      score: number;
      started: number;
      ended: number;
      dur: number;
      reason: string;
      restarts?: number;
      partial?: boolean;
      /** B16: 1 = quit before game over, 0 = played to game over; absent = unknown. */
      quit?: boolean;
      /** B16: the ball in play when the game was quit, when the machine says. */
      quit_ball?: number;
      /** Table identity (F1): ignored by today's server, read by ArcAid item 11. */
      vps_game?: string | null;
      vps_table?: string | null;
      table_sha256?: string | null;
      /** F4: the playfield fingerprint `pf<v>:<sha256>` (ArcAid compares it to the runner's blessed one). */
      fingerprint?: string | null;
      /** F5 (B5.2): compact JSON of the script that ran vs the baseline (`scriptDiffWire`); absent when nothing changed. Flag only. */
      script_diff?: string | null;
      table_save_rev?: number | null;
      /** Attestation (F2), compact JSON strings: settings, machine adjustments, builds + cheat flag. */
      ini?: string | null;
      adjustments?: string | null;
      build?: string | null;
      /** 0.2.10: how the game was displayed; ArcAid 2.166.0 reads it for desktop devices (`vr_headset` badge). */
      play_device?: 'pc' | 'vr_headset';
      /** 0.2.11 (ADR 0029): the `key` sent on this game's `/witness/attempt` call; absent in basic mode. */
      attempt?: string | null;
      /** F6 (hook 0.4.0): compact JSON of the engine values in force during the game (`engineWire`); live mode only. */
      engine?: string | null;
      /** B6.1: compact JSON of how player 1's score moved (`scorePlausibilityWire`); live mode only; a flag, never a gate. */
      score_plausibility?: string | null;
      /** B7.3: compact JSON of held controller tilts (`nudgeWire`); live mode only; a flag, never a gate. */
      nudge?: string | null;
      /** B26.6: this PC's offset from UTC in minutes east, at the game's start (`utcOffsetMinutes`); ArcAid places local midnight with it. */
      utc_offset?: number;
      /** B26.6: compact JSON of what this rig knows about Midnight Madness on the table (`midnightWire`); absent on most machines. */
      midnight?: string | null;
    },
  ): Promise<ScoreWireStatus> {
    const { body } = await this.get('api/witness/score', params, token);
    const reasons = Array.isArray(body['reasons']) ? body['reasons'].filter((r): r is string => typeof r === 'string') : [];
    const a = body['attempt'];
    const attempt = typeof a === 'object' && a !== null && typeof (a as Record<string, unknown>)['n'] === 'number'
      ? { n: num((a as Record<string, unknown>)['n']) ?? 0, of: num((a as Record<string, unknown>)['of']) ?? 0, remaining: num((a as Record<string, unknown>)['remaining']) ?? 0 }
      : null;
    return {
      status: typeof body['status'] === 'string' ? body['status'] : null,
      game: typeof body['game'] === 'string' ? body['game'] : null,
      reasons,
      fallback: typeof body['fallback'] === 'string' ? body['fallback'] : null,
      notCounted: typeof body['notCounted'] === 'string' && body['notCounted'].trim() ? body['notCounted'] : null,
      ...(attempt ? { attempt } : {}),
      ...(body['tournament'] !== undefined ? { tournament: parseTournament(body['tournament']) } : {}),
    };
  }

  /**
   * `GET /api/witness/attempt` — one game START (ArcAid 2.167.0, ADR 0029), sent the moment the
   * detector sees it. Idempotent on `(device, key)`: a resend returns the stored answer, so the
   * offline queue may replay it. A 200 is final whatever `status` says.
   */
  async attempt(token: string, params: AttemptParams): Promise<AttemptWireAnswer> {
    const { body } = await this.get('api/witness/attempt', params, token);
    const p = body['practice'];
    const po = typeof p === 'object' && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
    const pn = po ? num(po['n']) : null;
    const practice: PracticeCount | null = po && pn !== null ? { n: pn, of: num(po['of']) ?? 0, remaining: num(po['remaining']) } : null;
    return {
      status: typeof body['status'] === 'string' ? body['status'] : null,
      game: typeof body['game'] === 'string' ? body['game'] : null,
      attempt: num(body['attempt']),
      of: num(body['of']),
      remaining: num(body['remaining']),
      late: body['late'] === true || body['late'] === 1,
      ...(typeof body['reason'] === 'string' && body['reason'].trim() ? { reason: body['reason'] } : {}),
      ...(practice ? { practice } : {}),
    };
  }

  /**
   * B37: `GET /api/witness/tile?device` (ArcAid W105, read-only: it checks nobody in), for its open cards and what the
   * player may press on each (`parseTile`). An ArcAid without the route answers 404 (`client`).
   */
  async tile(token: string, device: string): Promise<TileAnswer> {
    const { body } = await this.get('api/witness/tile', { device }, token);
    return parseTile(body);
  }

  /**
   * B37: `GET /api/witness/attempt-pause|attempt-resume?device&game` (ArcAid W126.3, 2.296.0): Pause to practice or
   * Resume attempts on one table, for whoever is playing on this device now. Every answer to a good token is a 200;
   * a refusal is `status: 'refused'` with ArcAid's `code` and `reason`. 401 = unpaired, 400 = no valid `game`.
   */
  async attemptPractice(token: string, action: 'pause' | 'resume', params: { device: string; game: string }): Promise<PracticePressAnswer> {
    const { body } = await this.get(`api/witness/attempt-${action}`, params, token);
    const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
    return {
      status: str(body['status']),
      code: str(body['code']),
      reason: str(body['reason']),
      practiceLeft: num(body['practiceLeft']),
    };
  }

  /**
   * `GET /api/witness/attempt-start` — press "Start attempts" (B21); the same auth, timeout and failures as `attempt()`.
   * B37: with `game` one table by id (ArcAid W126.3; an ArcAid before it ignores `game` and presses what the rest names).
   */
  async attemptStart(token: string, params: AttemptStartParams): Promise<AttemptStartAnswer> {
    const { body } = await this.get('api/witness/attempt-start', params, token);
    const idText = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
    const started: AttemptStartRow[] = [];
    for (const r of Array.isArray(body['started']) ? (body['started'] as unknown[]) : []) {
      if (typeof r !== 'object' || r === null) continue;
      const o = r as Record<string, unknown>;
      if (typeof o['game'] !== 'string') continue;
      started.push({
        game: o['game'],
        gameId: idText(o['gameId']),
        tournamentId: idText(o['tournamentId']),
        startedTs: num(o['startedTs']),
        alreadyStarted: o['alreadyStarted'] === true || o['alreadyStarted'] === 1,
      });
    }
    return {
      status: typeof body['status'] === 'string' ? body['status'] : null,
      started,
      reason: typeof body['reason'] === 'string' && body['reason'].trim() ? body['reason'] : null,
      sendingTo: typeof body['sendingTo'] === 'string' && body['sendingTo'] ? body['sendingTo'] : null,
    };
  }

  /** `GET /api/witness/heartbeat` — "still here"; stale on the server after `HEARTBEAT_STALE_SEC` (300 s). */
  /**
   * E8: the answer may carry `logs`, the id of a log request a player made for this device (ArcAid W99, ADR 0040:
   * the heartbeat is the only moment the server can speak to a device); null when there is none.
   */
  async heartbeat(token: string, device: string): Promise<{ logs: string | null }> {
    const { body } = await this.get('api/witness/heartbeat', { device }, token);
    const logs = body['logs'];
    return { logs: typeof logs === 'string' && LOG_REQUEST_ID.test(logs) ? logs : null };
  }

  /**
   * E8.3: `GET /api/witness/logs/request?device` (ArcAid W105, 2.249.0): this device asks, for its paired player, to
   * send its logs to Arcaid support. The answer is the id of a request marked "share on receipt": the bundle uploaded
   * for it (`uploadLogs`) is in the Super Admin's list the moment it arrives. `pending` = the device already had a
   * request waiting (the same id, now marked). Refusals keep ArcAid's `code` on the error's body: 429 `LIMITED` (one
   * device-started request in 10 minutes), 400 `LOGS_UNSUPPORTED` (the device row is not a desktop).
   */
  async requestLogs(token: string, device: string): Promise<{ id: string; status: 'requested' | 'pending' }> {
    const { body } = await this.get('api/witness/logs/request', { device }, token);
    const id = body['id'];
    if (typeof id !== 'string' || !LOG_REQUEST_ID.test(id)) throw new ArcaidError('client', 'ArcAid returned no log request', 200, body);
    return { id, status: body['status'] === 'pending' ? 'pending' : 'requested' };
  }

  /** E8: `POST /api/witness/logs?device&request`: the bundle (one ustar archive) answering a log request. */
  async uploadLogs(token: string, device: string, request: string, tar: Uint8Array): Promise<void> {
    await this.post('api/witness/logs', { device, request }, token, tar);
  }

  /** E8: `GET /api/witness/logs/fail?device&request&reason`: this device could not answer; `reason` is `[a-z][a-z0-9_]*`. */
  async logsFailed(token: string, device: string, request: string, reason: string): Promise<void> {
    await this.get('api/witness/logs/fail', { device, request, reason }, token);
  }
}
