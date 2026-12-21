/**
 * Interpreter for `pinmame-nvram-maps` map files: a TypeScript port of the read side of
 * `nvram_parser.py` (tomlogic/py-pinmame-nvmaps, the reference implementation), sufficient to
 * decode a ROM's `game_state` block (per-player scores, player count, current player and ball,
 * game-over flag), the deprecated `last_game` block, `high_scores` and `last_played`.
 *
 * Phase 0 proved on the owner's rig that `Controller.NVRAM` indexes equal on-disk `.nv` offsets
 * for WPC and Data East, so decoding a `.nv` file and decoding a journal-reconstructed buffer are
 * the same operation: both go through `decodeGameState(map, bytes)`.
 *
 * Pure functions over bytes; the corpus loader (`createMapCorpus`) is the only piece that reads
 * files, lazily, through `WitnessFs`.
 */
import { isNotFound, nodeFs, type WitnessFs } from './fs.js';

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export type Nibble = 'both' | 'low' | 'high';
export type Endian = 'big' | 'little';

export interface MemoryRegion {
  label: string | null;
  address: number;
  size: number;
  type: string;
  nibble: Nibble;
}

export interface Platform {
  name: string;
  endian: Endian;
  layout: MemoryRegion[];
}

export interface HighScoreDescriptor {
  label: string | null;
  shortLabel: string | null;
  score: JsonObject | null;
  initials: JsonObject | null;
}

/**
 * One operator adjustment from a map's `adjustments` block (or one audit from its `audits` block, which has the same
 * shape): its group, its number in the group (`"14"` of `A.2 14`; null when the group is a list), label and raw
 * descriptor.
 */
export interface AdjustmentDescriptor {
  group: string;
  key: string | null;
  label: string;
  entry: JsonObject;
}

export interface CompiledMap {
  /** ROMs this map claims to cover (`_metadata.roms`). */
  roms: string[];
  fileFormat: number | null;
  platform: Platform;
  /** `_metadata.char_map`, for `ch` fields that are not ASCII. */
  charMap: string | null;
  /** `_metadata.values`: shared enum value lists. */
  sharedValues: Record<string, Json[]>;
  /** `game_state` descriptors by key; `scores` is normally a list of four. */
  gameState: Record<string, JsonObject[]>;
  /** Deprecated `last_game` list of per-player score descriptors (fileformat < 0.6). */
  lastGame: JsonObject[];
  highScores: HighScoreDescriptor[];
  lastPlayed: JsonObject | null;
  /** Operator adjustments (F2), empty for the many maps without an `adjustments` block. */
  adjustments: AdjustmentDescriptor[];
  /** B26.4: the bookkeeping audits (`B.4 31 SPECIAL MODES` …), empty for a map without an `audits` block. */
  audits: AdjustmentDescriptor[];
}

export interface GameState {
  /** Per-player scores in map order (player 1 first); null where memory is not covered. */
  scores: (number | null)[];
  playerCount: number | null;
  currentPlayer: number | null;
  currentBall: number | null;
  gameOver: boolean | null;
  ballCount: number | null;
  extraBalls: number | null;
  credits: number | null;
  /** Every other numeric `game_state` field by its map key. */
  other: Record<string, number | null>;
}

export interface HighScore {
  label: string | null;
  shortLabel: string | null;
  initials: string | null;
  score: number | null;
}

// ---------------------------------------------------------------------------------------- json --

export function isObject(v: Json | undefined): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Python `int(v, 0)` for the map files: numbers pass through, strings may be decimal, `0x` hex,
 * `0o` octal or `0b` binary.
 */
export function toInt(v: Json | undefined, fallback?: number): number {
  if (typeof v === 'number') return Math.trunc(v);
  if (typeof v === 'string') {
    const s = v.trim();
    const n = /^[+-]?0[xob]/i.test(s) ? Number(s) : Number.parseInt(s, 10);
    if (Number.isFinite(n)) return n;
  }
  if (fallback !== undefined) return fallback;
  throw new Error(`map: expected an integer, got ${JSON.stringify(v)}`);
}

function parseNibble(v: Json | undefined): Nibble {
  if (v === undefined || v === null || v === 'both') return 'both';
  if (v === 'low' || v === 'high') return v;
  throw new Error(`map: invalid nibble ${JSON.stringify(v)}`);
}

function parseEndian(v: Json | undefined): Endian {
  return v === 'little' ? 'little' : 'big';
}

function str(v: Json | undefined): string | null {
  return typeof v === 'string' ? v : null;
}

// ------------------------------------------------------------------------------------ platform --

export function compilePlatform(name: string, json: Json): Platform {
  if (!isObject(json)) throw new Error(`platform ${name}: not an object`);
  const layoutJson = json['memory_layout'];
  const layout: MemoryRegion[] = [];
  if (Array.isArray(layoutJson)) {
    for (const region of layoutJson) {
      if (!isObject(region)) continue;
      layout.push({
        label: str(region['label']),
        address: toInt(region['address'], 0),
        size: toInt(region['size'], 0),
        type: str(region['type']) ?? 'ram',
        nibble: parseNibble(region['nibble']),
      });
    }
  }
  return { name, endian: parseEndian(json['endian']), layout };
}

/** The platform the Python parser synthesises for a map without `_metadata.platform`. */
function syntheticPlatform(metadata: JsonObject): Platform {
  return {
    name: 'auto-generated',
    endian: parseEndian(metadata['endian']),
    layout: [
      {
        label: 'undefined',
        address: 0,
        size: toInt(metadata['ramsize'], 0xffff),
        type: 'nvram',
        nibble: parseNibble(metadata['nibble']),
      },
    ],
  };
}

// ----------------------------------------------------------------------------------------- map --

function asList(v: Json | undefined): JsonObject[] {
  if (Array.isArray(v)) return v.filter(isObject);
  return isObject(v) ? [v] : [];
}

/**
 * Flatten a map's `adjustments` block: `{ "A.1 Standard Adjustments": { "01": {label, …}, … }, … }`
 * (groups and entries may also be lists). Entries without a label are skipped; `_`-keys are notes.
 */
export function flattenAdjustments(adjustments: Json | undefined): AdjustmentDescriptor[] {
  if (!isObject(adjustments)) return [];
  const out: AdjustmentDescriptor[] = [];
  for (const [group, entries] of Object.entries(adjustments)) {
    if (group.startsWith('_')) continue;
    const list: Array<[string | null, Json]> = Array.isArray(entries)
      ? entries.map((v): [null, Json] => [null, v])
      : isObject(entries)
        ? Object.entries(entries).filter(([k]) => !k.startsWith('_'))
        : [];
    for (const [key, entry] of list) {
      if (!isObject(entry)) continue;
      const label = entry['label'];
      if (typeof label !== 'string' || !label) continue;
      out.push({ group, key, label, entry });
    }
  }
  return out;
}

/** Gottlieb System 3 platforms, whose ball and player bytes carry flags in the high nibble. */
const SYSTEM3_PLATFORMS = new Set(['gottlieb-system3', 'gottlieb-system3-32K']);

/**
 * Gottlieb System 3: `current_ball` and `current_player` read the low nibble (`mask 0x0F`) when the map
 * gives no mask of its own. A compile-time default; the corpus files stay as they are.
 *
 * The owner's VPinMAME `.nv` files (read on the rig 2026-10-31, not committed) show why: Cue Ball Wizard's
 * ball byte 0x15 held 0x70 and Rescue 911's 0x90 after a game, which unmasked BCD reads as ball 70 / 90;
 * `plausible()` then rejects the whole state and the live detector fires nothing for the table. The corpus
 * knows the pattern on sibling maps (`teedoff` masks the ball 0x7F, "bit 7 is sometimes set"; `clas1812`
 * masks it 0x0F, an ASCII '1'-'5'; every `current_player` is masked 0x0F), but `freddy` and the maps based
 * on it (`cueball`, `andretti`, ...) leave the ball unmasked. A ball or player number is 0-9, so the low
 * nibble loses nothing. A map's own mask (Tee'd Off's 0x7F) wins.
 */
function applySystem3Masks(gameState: Record<string, JsonObject[]>): void {
  for (const key of ['current_ball', 'current_player']) {
    const entries = gameState[key];
    if (entries) gameState[key] = entries.map((e) => (e['mask'] === undefined ? { ...e, mask: '0x0F' } : e));
  }
}

/**
 * Compile a map file. `loadPlatform` resolves `_metadata.platform` to the platform JSON (null
 * when the corpus does not have it, in which case the synthetic single-region platform is used).
 */
export function compileMap(mapJson: Json, loadPlatform: (name: string) => Json | null): CompiledMap {
  if (!isObject(mapJson)) throw new Error('map: not an object');
  const metadata = mapJson['_metadata'];
  if (!isObject(metadata)) throw new Error('map: unsupported file format, needs _metadata (v0.6+)');

  const platformName = str(metadata['platform']);
  let platform: Platform;
  if (platformName) {
    const pj = loadPlatform(platformName);
    platform = pj === null ? syntheticPlatform(metadata) : compilePlatform(platformName, pj);
  } else {
    platform = syntheticPlatform(metadata);
  }

  const sharedValues: Record<string, Json[]> = {};
  const values = metadata['values'];
  if (isObject(values)) {
    for (const [k, v] of Object.entries(values)) if (Array.isArray(v)) sharedValues[k] = v;
  }

  const gameState: Record<string, JsonObject[]> = {};
  const gs = mapJson['game_state'];
  if (isObject(gs)) {
    for (const [key, v] of Object.entries(gs)) {
      if (key.startsWith('_')) continue;
      gameState[key] = asList(v);
    }
  }

  const highScores: HighScoreDescriptor[] = asList(mapJson['high_scores']).map((e) => ({
    label: str(e['label']),
    shortLabel: str(e['short_label']),
    score: isObject(e['score']) ? e['score'] : null,
    initials: isObject(e['initials']) ? e['initials'] : null,
  }));

  if (platformName && SYSTEM3_PLATFORMS.has(platformName)) applySystem3Masks(gameState);

  const romsJson = metadata['roms'];
  const roms = Array.isArray(romsJson) ? romsJson.filter((r): r is string => typeof r === 'string') : [];
  const ff = mapJson['_fileformat'];

  return {
    roms,
    fileFormat: typeof ff === 'number' ? ff : null,
    platform,
    charMap: str(metadata['char_map']),
    sharedValues,
    gameState,
    lastGame: asList(mapJson['last_game']),
    highScores,
    lastPlayed: isObject(mapJson['last_played']) ? mapJson['last_played'] : null,
    adjustments: flattenAdjustments(mapJson['adjustments']),
    audits: flattenAdjustments(mapJson['audits']),
  };
}

// -------------------------------------------------------------------------------------- memory --

/**
 * A `.nv` file placed at the platform's nvram region. Bytes past the region's size are PinMAME's
 * trailer (DIP switches and the like) and are not addressable; bytes outside the file read as
 * undefined, which makes every descriptor touching them decode to null, as in the reference.
 */
export class NvMemory {
  private readonly base: number;
  private readonly data: Uint8Array;

  constructor(platform: Platform, nv: Uint8Array) {
    const region = platform.layout.find((r) => r.type === 'nvram');
    this.base = region?.address ?? 0;
    const size = region && region.size > 0 ? Math.min(region.size, nv.length) : nv.length;
    this.data = nv.subarray(0, size);
  }

  byte(address: number): number | undefined {
    const i = address - this.base;
    return i >= 0 && i < this.data.length ? this.data[i] : undefined;
  }
}

// --------------------------------------------------------------------------------- descriptors --

export function descriptorOffsets(entry: JsonObject): number[] {
  const offsets = entry['offsets'];
  if (Array.isArray(offsets)) return offsets.map((o) => toInt(o));
  const start = toInt(entry['start'], 0);
  let end = start;
  if (entry['length'] !== undefined) {
    const length = toInt(entry['length']);
    if (length <= 0) throw new Error(`map: invalid length ${length}; must be > 0`);
    end = start + length - 1;
  } else if (entry['end'] !== undefined) {
    end = toInt(entry['end']);
    if (end < start) throw new Error(`map: end (${end}) is less than start (${start})`);
  }
  const out: number[] = [];
  for (let a = start; a <= end; a++) out.push(a);
  return out;
}

function descriptorNibble(entry: JsonObject, platform: Platform): Nibble {
  if (entry['packed'] === false) return 'low';
  const own = entry['nibble'];
  if (own !== undefined && own !== null) return parseNibble(own);
  const first = descriptorOffsets(entry)[0];
  if (first === undefined) return 'both';
  for (const region of platform.layout) {
    if (first >= region.address && first <= region.address + region.size - 1) return region.nibble;
  }
  return 'both';
}

function littleEndian(entry: JsonObject, platform: Platform): boolean {
  const endian = entry['endian'];
  return (typeof endian === 'string' ? endian : platform.endian) === 'little';
}

const INTEGER_ENCODINGS = new Set(['bcd', 'int', 'bits', 'bool', 'enum']);

/**
 * The raw bytes of a descriptor after the reference's normalisation: reversed for little-endian
 * integer encodings, nibbles combined into bytes, `mask` applied. Null when any byte is outside
 * the memory. (`dipsw` is not supported: DIP switches live in the trailer, not in game memory.)
 */
export function descriptorBytes(mem: NvMemory, entry: JsonObject, platform: Platform): number[] | null {
  const encoding = str(entry['encoding']);
  if (encoding === 'dipsw') return null;
  let ba: number[] = [];
  for (const offset of descriptorOffsets(entry)) {
    const b = mem.byte(offset);
    if (b === undefined) return null;
    ba.push(b);
  }
  if (encoding !== null && INTEGER_ENCODINGS.has(encoding) && encoding !== 'enum' && littleEndian(entry, platform)) {
    ba.reverse();
  }
  const nibble = descriptorNibble(entry, platform);
  if (nibble !== 'both') {
    const combined: number[] = [];
    let value = 0;
    while (ba.length > 0) {
      let b = ba.shift() as number;
      b = nibble === 'low' ? b & 0x0f : b >> 4;
      value = (value << 4) + b;
      if (ba.length % 2 === 0) {
        combined.push(value);
        value = 0;
      }
    }
    ba = combined;
  }
  if (entry['mask'] !== undefined) {
    const mask = toInt(entry['mask']);
    ba = ba.map((x) => x & mask);
  }
  return ba;
}

/** `bcd_nibble_to_int`: 0xA–0xF read as 0 (a blank digit on the display). */
function bcdByte(b: number): number {
  const hi = b >> 4;
  const lo = b & 0x0f;
  return (hi > 9 ? 0 : hi) * 10 + (lo > 9 ? 0 : lo);
}

/**
 * The value as stored (`bcd`, `int`, `bits`, `bool`, `enum`), before `scale`, `offset` and
 * `special_values`: the domain the map's `min`, `max` and `default` describe (corpus README,
 * "Encodings can include properties …"). Null for other encodings or bytes outside the memory.
 */
export function descriptorStoredValue(mem: NvMemory, entry: JsonObject, platform: Platform): number | null {
  const encoding = str(entry['encoding']);
  if (encoding === null || !INTEGER_ENCODINGS.has(encoding)) return null;
  const ba = descriptorBytes(mem, entry, platform);
  if (ba === null) return null;
  let value = 0;
  if (encoding === 'bcd') {
    for (const b of ba) value = value * 100 + bcdByte(b);
  } else {
    for (const b of ba) value = value * 256 + b;
  }
  return value;
}

/**
 * Numeric value of a descriptor (`bcd`, `int`, `bits`, `bool`, `enum`), with `scale`, `offset`,
 * bool normalisation/inversion and numeric `special_values` applied. Null for other encodings or
 * when the bytes are not in memory. `bool` yields 0 or 1.
 */
export function descriptorValue(mem: NvMemory, entry: JsonObject, platform: Platform): number | null {
  const encoding = str(entry['encoding']);
  if (encoding === null || !INTEGER_ENCODINGS.has(encoding)) return null;
  let value = descriptorStoredValue(mem, entry, platform);
  if (value === null) return null;
  const scale = entry['scale'];
  if (typeof scale === 'number') value *= scale;
  else if (typeof scale === 'string') value *= toInt(scale);
  value += toInt(entry['offset'], 0);
  if (encoding === 'bool') {
    const truthy = value !== 0;
    return (entry['invert'] === true ? !truthy : truthy) ? 1 : 0;
  }
  const special = entry['special_values'];
  if (isObject(special)) {
    const replacement = special[String(value)];
    if (typeof replacement === 'number') return replacement;
  }
  return value;
}

function isPrintable(ch: string): boolean {
  // Python str.isprintable(): nothing from the "Other" or "Separator" categories except ' '.
  return ch === ' ' || !/[\p{C}\p{Z}]/u.test(ch);
}

/**
 * A `ch` field as a string, honouring `char_map`, the `null` policy and `default` (which reads
 * as null, e.g. an unused high-score slot). Null when the bytes are not in memory.
 */
export function descriptorString(mem: NvMemory, entry: JsonObject, map: CompiledMap): string | null {
  const ba = descriptorBytes(mem, entry, map.platform);
  if (ba === null) return null;
  let result = '';
  const nullPolicy = str(entry['null']) ?? 'ignore';
  for (const b of ba) {
    let ch: string;
    if (map.charMap !== null) {
      ch = map.charMap[b] ?? '';
    } else if (b === 0 && nullPolicy !== 'ignore') {
      break;
    } else {
      ch = String.fromCharCode(b);
    }
    if (ch !== '' && isPrintable(ch)) result += ch;
  }
  const dflt = str(entry['default']) ?? '   ';
  return result === dflt ? null : result;
}

/** A `wpc_rtc` field as `YYYY-MM-DD HH:MM` (the reference's format), or null. */
export function descriptorRtc(mem: NvMemory, entry: JsonObject, platform: Platform): string | null {
  const ba = descriptorBytes(mem, entry, platform);
  if (ba === null || ba.length < 7) return null;
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  const year = (ba[0] as number) * 256 + (ba[1] as number);
  return `${pad(year, 4)}-${pad(ba[2] as number, 2)}-${pad(ba[3] as number, 2)} ${pad(ba[5] as number, 2)}:${pad(ba[6] as number, 2)}`;
}

/** The display string of an `enum` descriptor (`values[value]`), `?N` when out of range. */
export function descriptorEnum(mem: NvMemory, entry: JsonObject, map: CompiledMap): string | null {
  const value = descriptorValue(mem, entry, map.platform);
  if (value === null) return null;
  let values = entry['values'];
  if (typeof values === 'string') values = map.sharedValues[values] ?? [];
  if (!Array.isArray(values)) return `?${value}`;
  const v = values[value];
  return typeof v === 'string' ? v : `?${value}`;
}

// ---------------------------------------------------------------------------------- game state --

const KNOWN_GAME_STATE_KEYS = new Set([
  'scores',
  'player_count',
  'current_player',
  'current_ball',
  'game_over',
  'ball_count',
  'extra_balls',
  'credits',
]);

function firstValue(mem: NvMemory, entries: JsonObject[] | undefined, platform: Platform): number | null {
  const e = entries?.[0];
  return e ? descriptorValue(mem, e, platform) : null;
}

/** Decode the `game_state` block (falling back to `last_game` for the scores) from `.nv` bytes. */
export function decodeGameState(map: CompiledMap, nv: Uint8Array): GameState {
  const mem = new NvMemory(map.platform, nv);
  const gs = map.gameState;
  const scoreEntries = gs['scores'] && gs['scores'].length > 0 ? gs['scores'] : map.lastGame;
  const scores = scoreEntries.map((e) => descriptorValue(mem, e, map.platform));

  const gameOverRaw = firstValue(mem, gs['game_over'], map.platform);
  const other: Record<string, number | null> = {};
  for (const [key, entries] of Object.entries(gs)) {
    if (KNOWN_GAME_STATE_KEYS.has(key)) continue;
    other[key] = firstValue(mem, entries, map.platform);
  }
  return {
    scores,
    playerCount: firstValue(mem, gs['player_count'], map.platform),
    currentPlayer: firstValue(mem, gs['current_player'], map.platform),
    currentBall: firstValue(mem, gs['current_ball'], map.platform),
    gameOver: gameOverRaw === null ? null : gameOverRaw !== 0,
    ballCount: firstValue(mem, gs['ball_count'], map.platform),
    extraBalls: firstValue(mem, gs['extra_balls'], map.platform),
    credits: firstValue(mem, gs['credits'], map.platform),
    other,
  };
}

/** True when the map can tell us anything about a game (scores from `game_state` or `last_game`). */
export function hasScores(map: CompiledMap): boolean {
  return (map.gameState['scores']?.length ?? 0) > 0 || map.lastGame.length > 0;
}

/**
 * Every NVRAM offset `decodeGameState` reads: the `game_state` descriptors (and `last_game` when it
 * stands in for the scores), plus Stern SAM's end-of-game counter (`samEndCounter`), sorted, unique.
 * Every `game_state` key counts, so the Bally / Stern M100 detector's lamp (`game_over`) and last-game
 * scores (`final_scores`) are watched with no extra rule (B10.2).
 * What the in-VPX hook (0.3.0) is told to journal, so a WPC table's ~200 changed bytes per second
 * shrink to the handful that describe the game.
 *
 * Offsets count from the start of the platform's NVRAM region, as `ChangedNVRAM` and the journal do,
 * not the map's machine addresses: Stern SAM's NVRAM sits at 0x02100000, Gottlieb System 80's at
 * 0x1800, Bally's at 0x200. Before 0.2.14 the raw addresses went into the watch list, which matched
 * nothing on those platforms. Addresses outside the region (SAM's ball and player live in CPU RAM)
 * are dropped: the hook can never see them.
 */
export function gameStateOffsets(map: CompiledMap): number[] {
  const region = map.platform.layout.find((r) => r.type === 'nvram');
  const base = region?.address ?? 0;
  const size = region && region.size > 0 ? region.size : Number.POSITIVE_INFINITY;
  const out = new Set<number>();
  const entries = Object.values(map.gameState).flat();
  if (!(map.gameState['scores'] && map.gameState['scores'].length > 0)) entries.push(...map.lastGame);
  for (const entry of entries) {
    for (const addr of descriptorOffsets(entry)) {
      const off = addr - base;
      if (Number.isInteger(off) && off >= 0 && off < size) out.add(off);
    }
  }
  const counter = samEndCounter(map);
  if (counter !== null) for (let i = 0; i < 4; i++) out.add(counter + i);
  return [...out].sort((a, b) => a - b);
}

/**
 * A16.2: every NVRAM offset the map's `high_scores` entries read (score and initials bytes), counted from the start
 * of the platform's NVRAM region like `gameStateOffsets`, sorted, unique; none for a map without `high_scores`.
 * The hook journals them (recipe A 0.3.2), so the companion sees the machine write a high-score entry: the end of
 * the initials entry after a game.
 */
export function highScoreOffsets(map: CompiledMap): number[] {
  const region = map.platform.layout.find((r) => r.type === 'nvram');
  const base = region?.address ?? 0;
  const size = region && region.size > 0 ? region.size : Number.POSITIVE_INFINITY;
  const out = new Set<number>();
  for (const h of map.highScores) {
    for (const entry of [h.score, h.initials]) {
      if (!entry) continue;
      let addrs: number[];
      try {
        addrs = descriptorOffsets(entry);
      } catch {
        continue;
      }
      for (const addr of addrs) {
        const off = addr - base;
        if (Number.isInteger(off) && off >= 0 && off < size) out.add(off);
      }
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * What the hook is told to journal for a ROM (`Castcade_WatchBytes`): the game-state bytes, the high-score bytes and
 * `extra`, which is what a feature outside this file reads (B26.4: the Midnight Madness counter and setting,
 * `midnightWatchOffsets`, which needs the ROM's name as well as its map).
 */
export function watchOffsets(map: CompiledMap, extra: readonly number[] = []): number[] {
  const more = extra.filter((o) => Number.isInteger(o) && o >= 0);
  return [...new Set([...gameStateOffsets(map), ...highScoreOffsets(map), ...more])].sort((a, b) => a - b);
}

/**
 * Stern SAM's end-of-game counter, as an NVRAM offset (`ChangedNVRAM` / journal index), or null for
 * any other platform or a map without scores.
 *
 * SAM keeps ball, player and game over in CPU RAM, out of the hook's reach, but writes a last-game
 * record into NVRAM once per finished game, 16 bytes before player 1's score: a 4-byte stamp, 4
 * zero bytes, a games-completed counter (u32 little-endian; it goes up by the game's player count),
 * then a check word. The final scores sit at the score addresses at the same moment. Found on the
 * owner's rig 2026-10-25/26 on two ROMs whose score addresses differ (acd_170h 0x02110A24,
 * twd_160h 0x02110A9C); a quit game writes no record.
 */
export function samEndCounter(map: CompiledMap): number | null {
  if (map.platform.name !== 'stern-sam') return null;
  const first = map.gameState['scores']?.[0];
  if (!first) return null;
  const region = map.platform.layout.find((r) => r.type === 'nvram');
  const base = region?.address ?? 0;
  const addr = descriptorOffsets(first)[0];
  if (addr === undefined) return null;
  const off = addr - base - 8;
  return off >= 0 && (!region || region.size <= 0 || off + 4 <= region.size) ? off : null;
}

/**
 * A Stern SAM audit record at NVRAM offset `o`: 16 bytes, a u32 value, 0, the value again, and 0xFFFFFFFF minus the byte
 * sum of those twelve (all little-endian; the end-of-game record `samEndCounter` reads has the same check word). The
 * value, or null when the bytes there are not one (also while the ROM is half-way through writing it).
 */
export function samAuditValue(nvram: Uint8Array, o: number): number | null {
  if (o < 0 || o + 16 > nvram.length) return null;
  const u32 = (at: number): number => ((nvram[at] as number) | ((nvram[at + 1] as number) << 8) | ((nvram[at + 2] as number) << 16) | ((nvram[at + 3] as number) << 24)) >>> 0;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += nvram[o + i] as number;
  return u32(o + 4) === 0 && u32(o + 8) === u32(o) && u32(o + 12) === (0xffffffff - sum) >>> 0 ? u32(o) : null;
}

/** C18.2: the record of SAM's audit table that counts drained balls: the 8th (index 7) of its first record run. */
export const SAM_BALL_AUDIT_INDEX = 7;

/**
 * C18.2: Stern SAM's balls-played audit, as an NVRAM offset, from the NVRAM itself (no SAM map has an `audits` block).
 * SAM's audit table is a run of 16-byte records (`samAuditValue`); the first run of three or more is its standard audits,
 * whose eighth record goes up by one each time a ball drains, before the bonus is added, and not when the ball saver
 * returns the ball. Found on acd_170h (0x26A8), twd_160h (0x27E0), smanve_101 (0x2440) and mtl_180h (0x2700); the run
 * starts per ROM, the index does not. Null when there is no such run (not SAM, or an NVRAM never written).
 */
export function samBallCounter(nvram: Uint8Array): number | null {
  for (let o = 0; o + 48 <= nvram.length; o++) {
    if (samAuditValue(nvram, o) === null || samAuditValue(nvram, o + 16) === null || samAuditValue(nvram, o + 32) === null) continue;
    const at = o + SAM_BALL_AUDIT_INDEX * 16;
    return samAuditValue(nvram, at) === null ? null : at;
  }
  return null;
}

/** C18.4: the record of SAM's audit table that counts extra balls: the 9th (index 8), the one after balls played. */
export const SAM_EXTRA_BALL_AUDIT_INDEX = 8;

/**
 * C18.4: Stern SAM's extra-balls audit, as an NVRAM offset, from the balls-played audit's (`samBallCounter`). It goes up
 * by one when an extra ball is awarded, while the ball that earned it is still in play, so it has risen before that
 * ball's drain raises balls played (smanve_101 played headless, 2026-12-20: every award before its drain). On the
 * owner's rig it rose on smanve_101 (0x2450) and twd_160h only in the sittings whose ball count is not whole games.
 */
export function samExtraBallCounter(ballCounter: number): number {
  return ballCounter + (SAM_EXTRA_BALL_AUDIT_INDEX - SAM_BALL_AUDIT_INDEX) * 16;
}

/** C18.4: how many bytes from the balls-played audit a Stern SAM watch list holds: that record and the extra-balls one. */
export const SAM_BALL_WATCH_BYTES = (SAM_EXTRA_BALL_AUDIT_INDEX - SAM_BALL_AUDIT_INDEX + 1) * 16;

/** True when every byte of the descriptor sits inside the platform's NVRAM region (what the hook can see). */
function nvramTest(map: CompiledMap): (entry: JsonObject) => boolean {
  const region = map.platform.layout.find((r) => r.type === 'nvram');
  const base = region?.address ?? 0;
  const end = region && region.size > 0 ? base + region.size : Number.POSITIVE_INFINITY;
  return (entry) => {
    const offs = descriptorOffsets(entry);
    return offs.length > 0 && offs.every((a) => a >= base && a < end);
  };
}

/** Bally AS-2518-17 / -35 and Stern M100: one MPU lineage, one NVRAM layout (5101 RAM at 0x200-0x2FF). */
const BALLY_FAMILY = /^(bally-(17|35)-|stern-m100$)/;

/** What the Bally / Stern M100 detector reads (B10.2): the game-over lamp and the last-game scores. */
export interface BallyLiveInputs {
  /** `game_state.game_over`: a `bool` over a lamp bit (0x20C mask 0x4 on most maps, 0x200 mask 0x8 on Gold Ball). */
  lamp: JsonObject;
  /** `game_state.final_scores`, one per entry of `scores` ("during attract, last game scores"). */
  finalScores: JsonObject[];
}

/**
 * The Bally AS-2518-17/-35 and Stern M100 detector's inputs, or null when this map cannot feed it.
 *
 * Those MPUs keep ball, player and player count in the 6810 CPU RAM (0x0B-0x15 in the maps), out of the
 * hook's reach, but the 5101 NVRAM at 0x200 holds three things the detector can use: the lamp matrix (the
 * maps read the backbox GAME OVER lamp as `game_over`), the score displays (`scores`, "display memory,
 * active in game") and the last game's scores (`final_scores`, "during attract, last game scores"). The map
 * qualifies only when the lamp is a `bool`, there is one final score per score, and all of it sits in the
 * NVRAM region. Inferred from the map notes, not yet recorded on a rig (`docs/design/platform-coverage.md`).
 */
export function ballyLiveInputs(map: CompiledMap): BallyLiveInputs | null {
  if (!BALLY_FAMILY.test(map.platform.name)) return null;
  const scores = map.gameState['scores'] ?? [];
  const finalScores = map.gameState['final_scores'] ?? [];
  const lamp = map.gameState['game_over']?.[0];
  if (!lamp || lamp['encoding'] !== 'bool') return null;
  if (scores.length === 0 || finalScores.length !== scores.length) return null;
  const inNvram = nvramTest(map);
  return [lamp, ...scores, ...finalScores].every(inNvram) ? { lamp, finalScores } : null;
}

/** The `final_scores` block decoded from NVRAM bytes, in player order; null when the map has none. */
export function decodeFinalScores(map: CompiledMap, nv: Uint8Array): (number | null)[] | null {
  const entries = map.gameState['final_scores'];
  if (!entries || entries.length === 0) return null;
  const mem = new NvMemory(map.platform, nv);
  return entries.map((e) => descriptorValue(mem, e, map.platform));
}

/** The `game_state` fields live mode needs on every platform but Stern SAM (`detectTransition`). */
export const LIVE_FIELDS = ['scores', 'game_over', 'current_ball', 'current_player'] as const;

export interface LiveSupport {
  /** Live mode can follow a game on this machine: every game posts as it ends. */
  readable: boolean;
  /**
   * How: the four live fields, Stern SAM's scores and end-of-game record (B10.1), or the Bally / Stern M100
   * game-over lamp and last-game scores (B10.2, `ballyLiveInputs`). Null when not readable.
   */
  via: 'game_state' | 'sam_end_counter' | 'bally_lamp' | null;
  /**
   * C18: live mode can tell when a ball ends on this machine. Only the `game_state` way can: the ball in play and the
   * player up are in NVRAM and the detector derives a ball end from them. Stern SAM (`sam_end_counter`) and Bally /
   * Stern M100 (`bally_lamp`) keep both in CPU RAM: their games start and end in the journal, with the scores in
   * between, and no ball end is ever derived. A match must not be told otherwise (the owner's Spider-Man Vault
   * Edition, 2026-11-21: "the table can report ball ends", then every turn passed by hand).
   */
  ballEnds: boolean;
  /** Live fields the map does not describe at all. */
  absent: string[];
  /** Live fields the map puts outside the NVRAM region, where the hook never sees them (CPU RAM). */
  outside: string[];
  /** One line for the import list and the Status page. */
  reason: string;
}

/**
 * Can live mode read a game on this machine (B12)? The hook only sees the NVRAM region (`ChangedNVRAM`),
 * so every live field must be described AND sit inside it: scores, game over, current ball and current
 * player. Stern SAM keeps ball, player and game over in CPU RAM but qualifies through its end-of-game
 * record (`samEndCounter`), which needs player 1's score in NVRAM. Bally AS-2518-17/-35 and Stern M100 keep
 * ball and player in CPU RAM but qualify through the game-over lamp and the last-game scores
 * (`ballyLiveInputs`). A field counts by its first
 * descriptor (player 1's score for `scores`). `null` = no map for the ROM.
 */
export function liveSupport(map: CompiledMap | null): LiveSupport {
  if (!map) return { readable: false, via: null, ballEnds: false, absent: [...LIVE_FIELDS], outside: [], reason: 'no NVRAM map for this ROM' };
  const inNvram = nvramTest(map);
  const absent: string[] = [];
  const outside: string[] = [];
  for (const field of LIVE_FIELDS) {
    const first = map.gameState[field]?.[0];
    if (!first) absent.push(field);
    else if (!inNvram(first)) outside.push(field);
  }
  if (absent.length === 0 && outside.length === 0) return { readable: true, via: 'game_state', ballEnds: true, absent, outside, reason: 'live fields in NVRAM' };
  if (map.platform.name === 'stern-sam' && !absent.includes('scores') && !outside.includes('scores') && samEndCounter(map) !== null) {
    return { readable: true, via: 'sam_end_counter', ballEnds: false, absent, outside, reason: 'Stern SAM: scores and the end-of-game record in NVRAM' };
  }
  if (ballyLiveInputs(map) !== null) {
    return { readable: true, via: 'bally_lamp', ballEnds: false, absent, outside, reason: `${map.platform.name}: scores, the game-over lamp and the last-game scores in NVRAM (unverified)` };
  }
  const parts: string[] = [];
  if (outside.length > 0) parts.push(`${outside.join(', ')} in CPU RAM`);
  if (absent.length > 0) parts.push(`no ${absent.join(', ')} in the map`);
  return { readable: false, via: null, ballEnds: false, absent, outside, reason: `${map.platform.name}: ${parts.join('; ')}` };
}

/**
 * C18: why no ball end is read on a machine live mode does follow (`liveSupport`: readable, `ballEnds` false), in the
 * words a match lobby shows after "Your table cannot report ball ends: ". Null when ball ends are read, or when the
 * machine is not followed at all (that case has its own sentence, `unreadableNote`).
 */
export function noBallEndsReason(support: LiveSupport): string | null {
  if (!support.readable || support.ballEnds) return null;
  // C18.2: on Stern SAM the witness says yes when the patch journals the balls-played audit; this is the case it does not.
  if (support.via === 'sam_end_counter') {
    return "on Stern SAM the end of a ball is read from the machine's balls-played audit, which this table's patch does not watch yet: Castcade finds it once the table has been played and closed once, then re-makes the patch (reopen the table). The scores and the end of the game are read; until then the host passes each turn by hand (Pass the turn)";
  }
  const missing = [...support.outside, ...support.absent];
  const fields = [missing.includes('current_ball') ? 'the ball in play' : null, missing.includes('current_player') ? 'the player up' : null].filter((x): x is string => x !== null);
  const what = fields.length > 0 ? fields.join(' and ') : 'what a ball end is read from';
  return `on this machine ${what} ${fields.length === 2 ? 'are' : 'is'} out of Castcade's reach (CPU RAM). The scores and the end of the game are read, the end of a ball is not; the host passes each turn by hand (Pass the turn)`;
}

export function decodeHighScores(map: CompiledMap, nv: Uint8Array): HighScore[] {
  const mem = new NvMemory(map.platform, nv);
  return map.highScores.map((h) => ({
    label: h.label,
    shortLabel: h.shortLabel,
    initials: h.initials ? descriptorString(mem, h.initials, map) : null,
    score: h.score ? descriptorValue(mem, h.score, map.platform) : null,
  }));
}

export function decodeLastPlayed(map: CompiledMap, nv: Uint8Array): string | null {
  if (!map.lastPlayed) return null;
  return descriptorRtc(new NvMemory(map.platform, nv), map.lastPlayed, map.platform);
}

/**
 * Two game states describe the same game when every score and the ball/player/game-over fields
 * agree. Used to tell "VPinMAME rewrote the `.nv` on exit" from "a new game was played".
 */
export function sameGame(a: GameState, b: GameState): boolean {
  if (a.scores.length !== b.scores.length) return false;
  for (let i = 0; i < a.scores.length; i++) if (a.scores[i] !== b.scores[i]) return false;
  return (
    a.currentBall === b.currentBall &&
    a.currentPlayer === b.currentPlayer &&
    a.gameOver === b.gameOver &&
    a.playerCount === b.playerCount
  );
}

// -------------------------------------------------------------------------------------- corpus --

export interface MapCorpus {
  readonly dir: string;
  /** The compiled map for a ROM, or null when the corpus has none. Cached after the first load. */
  mapFor(rom: string): Promise<CompiledMap | null>;
  /** Corpus identity: contents of `VERSION` or `.commit` in the corpus dir, else null. */
  version(): Promise<string | null>;
  /**
   * The ROM's descriptive name from `romnames.json` (`"mb_106b": "Monster Bash (1.06b)"`), with
   * the trailing version parenthetical removed → `Monster Bash`; null when unknown.
   */
  romName(rom: string): Promise<string | null>;
}

/** `Monster Bash (1.06b)` → `Monster Bash`; `Tales from the Crypt (4.00 unofficial MOD)` → `Tales from the Crypt`. */
export function stripRomVersion(name: string): string {
  return name.replace(/\s*\([^()]*\)\s*$/, '').trim() || name.trim();
}

/** `rom_for_nvpath`: a `.nv` basename minus the extension and any `-suffix`. */
export function romFromNvName(name: string): string {
  const base = name.replace(/\.nv$/i, '');
  const dash = base.indexOf('-');
  return dash >= 0 ? base.slice(0, dash) : base;
}

function joinPath(dir: string, rel: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return dir.replace(/[\\/]+$/, '') + sep + rel.replace(/\//g, sep);
}

export function createMapCorpus(dir: string, fs: WitnessFs = nodeFs): MapCorpus {
  let index: Promise<Record<string, string> | null> | null = null;
  let romnames: Promise<Record<string, string> | null> | null = null;
  const maps = new Map<string, Promise<CompiledMap | null>>();
  const platforms = new Map<string, Json | null>();
  const decoder = new TextDecoder();

  const readJson = async (path: string): Promise<Json | null> => {
    try {
      return JSON.parse(decoder.decode(await fs.readFile(path))) as Json;
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  };

  const loadIndex = (): Promise<Record<string, string> | null> => {
    index ??= readJson(joinPath(dir, 'index.json')).then((json) => {
      if (!isObject(json)) return null;
      const out: Record<string, string> = {};
      for (const [rom, v] of Object.entries(json)) {
        if (rom.startsWith('_')) continue;
        if (typeof v === 'string') out[rom] = v;
        else if (isObject(v)) {
          const p = str(v['path']) ?? str(v['map']);
          if (p) out[rom] = p;
        }
      }
      return out;
    });
    return index;
  };

  const loadPlatforms = async (names: string[]): Promise<void> => {
    for (const name of names) {
      if (!platforms.has(name)) platforms.set(name, await readJson(joinPath(dir, `platforms/${name}.json`)));
    }
  };

  const loadMap = (rel: string): Promise<CompiledMap | null> => {
    let p = maps.get(rel);
    if (!p) {
      p = (async () => {
        const json = await readJson(joinPath(dir, rel));
        if (!isObject(json)) return null;
        const meta = json['_metadata'];
        const platformName = isObject(meta) ? str(meta['platform']) : null;
        if (platformName) await loadPlatforms([platformName]);
        return compileMap(json, (name) => platforms.get(name) ?? null);
      })();
      maps.set(rel, p);
    }
    return p;
  };

  return {
    dir,
    async mapFor(rom) {
      const idx = await loadIndex();
      if (!idx) return null;
      // ROM names are case-insensitive in PinMAME; table scripts write `SS_15` or `Hook_501`, the corpus `ss_15`.
      const nv = romFromNvName(rom);
      const rel = idx[rom] ?? idx[rom.toLowerCase()] ?? idx[nv] ?? idx[nv.toLowerCase()];
      return rel ? loadMap(rel) : null;
    },
    async romName(rom) {
      romnames ??= readJson(joinPath(dir, 'romnames.json')).then((json) => {
        if (!isObject(json)) return null;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(json)) if (!k.startsWith('_') && typeof v === 'string') out[k] = v;
        return out;
      });
      const names = await romnames;
      const raw = names?.[rom] ?? names?.[rom.toLowerCase()] ?? names?.[romFromNvName(rom).toLowerCase()];
      return raw ? stripRomVersion(raw) : null;
    },
    async version() {
      for (const name of ['VERSION', '.commit']) {
        try {
          const text = decoder.decode(await fs.readFile(joinPath(dir, name))).trim();
          if (text) return text;
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
      }
      return null;
    },
  };
}
