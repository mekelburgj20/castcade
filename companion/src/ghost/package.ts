/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §4): the `.castghost` package, one file a player passes on.
 *
 * A POSIX ustar archive, members stored as they are (the stream's large messages are already deflated, Opus is
 * compressed), in this order: `manifest.json`, `game.castrec`, then each turn's sound, a turn after the other:
 * `table-01.webm`, `voice-01.webm`, `table-02.webm`, … (each optional: a turn without a file plays silently). The
 * header block is the log bundle's (`witness/log-bundle.ts` `tarHeader`); the writer and the reader here work a
 * block at a time, because `game.castrec` is 2 to 8 MB a minute and is never held in memory.
 *
 * **One sound file per turn and track**, not one per game (WORK A19.5): a `MediaRecorder` WebM has no duration and
 * no cues, so a place deep inside a long file cannot be found reliably, and a replay starts each turn's sound at the
 * turn's start and may skip turns. `audio.table[i]` and `audio.voice[i]` are turn `i`'s files, or null.
 *
 * The manifest names every other member with its size and SHA-256, and is signed (`match/keys.ts` `signCanonical`,
 * over the manifest without its `signature`) with the recorded player's match key. So one check proves the whole
 * file is as its maker saved it: the signature covers the manifest, the manifest covers the members. It does not
 * prove who the maker is: the challenger has no trust anchor for that key until ArcAid holds device keys.
 *
 * Reading goes through a `RandomAccessReader` and never unpacks: a verified member is an offset and a length in the
 * package file, and `sliceReader` makes a reader of it (the replay indexes `game.castrec` in place).
 *
 * A file someone was sent can be anything, so reading returns its problems as plain sentences (`ok: false`), and so
 * does `validateManifest`. Writing is this app's own work: bad input there throws `GhostPackageError`.
 */
import { createHash, type KeyObject } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { signCanonical, verifyCanonical } from '../match/keys.js';
import { tarHeader } from '../witness/log-bundle.js';
import { fileReader, memoryReader, readerChunks, sha256OfChunks, sliceReader, type RandomAccessReader } from './bytes.js';
import type { GhostTurn } from './types.js';

export const GHOST_FORMAT = 1;
export const MANIFEST_NAME = 'manifest.json';
export const GAME_NAME = 'game.castrec';

/** The two sound tracks of a ghost: the table's sound, and the recorded player's voice. */
export type GhostAudioKind = 'table' | 'voice';
const AUDIO_KINDS: readonly GhostAudioKind[] = ['table', 'voice'];
const AUDIO_WORDS: Record<GhostAudioKind, string> = { table: 'table sound', voice: 'voice track' };
/** A game with more turns than this is not one a ghost is made of (ten balls and their extra balls are far under it). */
export const MAX_TURNS = 200;

/** A turn's sound file: `table-01.webm`, `voice-12.webm`. `turn`: the ghost's own count of turns, from 0. */
export function soundMemberName(kind: GhostAudioKind, turn: number): string {
  return `${kind}-${String(turn + 1).padStart(2, '0')}.webm`;
}

/** Which turn's which track a member is; null: it is no sound file. */
function soundMemberOf(name: string): { kind: GhostAudioKind; turn: number } | null {
  const m = /^(table|voice)-(\d{2,3})\.webm$/.exec(name);
  if (!m) return null;
  const kind = m[1] as GhostAudioKind;
  const turn = Number(m[2]) - 1;
  return turn >= 0 && turn < MAX_TURNS && soundMemberName(kind, turn) === name ? { kind, turn } : null;
}

/** Where a member goes in the archive: the game, then each turn's table sound and voice. Under 0: no member of a ghost. */
function memberRank(name: string): number {
  if (name === GAME_NAME) return 0;
  const sound = soundMemberOf(name);
  return sound ? 1 + sound.turn * 2 + AUDIO_KINDS.indexOf(sound.kind) : -1;
}

/** What a member is, in words for the player. */
function memberWords(name: string): string {
  const sound = soundMemberOf(name);
  return name === GAME_NAME ? 'recorded game' : sound ? `${AUDIO_WORDS[sound.kind]} of turn ${sound.turn + 1}` : name;
}

const BLOCK = 512;
/** A manifest is a few kilobytes and a score timeline; anything near this is not one. */
const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
/** An archive with more members than this is not a ghost; the walk stops. */
const MAX_MEMBERS = 2 + 2 * MAX_TURNS;

/** One turn's file of a sound track. */
export interface GhostAudioTrack {
  /** The member that holds it: `soundMemberName` of the track and the turn. */
  file: string;
  /**
   * When the track's recorder started minus the turn's KEYFRAME (`startUs`), on the recording PC's wall clock, in
   * milliseconds. Negative: the sound began first.
   */
  offsetMs: number;
}

/** A sound track, a turn after the other: turn `i`'s file, or null where that turn has none (it plays silently). */
export type GhostAudioTurns = Array<GhostAudioTrack | null>;

export interface GhostMemberEntry {
  bytes: number;
  /** Lower-case hex. */
  sha256: string;
}

/** `manifest.json`, exactly as the design's §4 has it. */
export interface GhostManifest {
  format: typeof GHOST_FORMAT;
  ghostId: string;
  /** ISO 8601, UTC. */
  recordedAt: string;
  player: {
    displayName: string;
    /** The recorded player's match key: 32 raw bytes, base64. */
    publicKey: string;
  };
  table: {
    title: string;
    fileName: string;
    /** The table file's SHA-256 (`launch/table-hash.ts`). */
    fileHash: string;
    vpsGame: string | null;
    rom: string | null;
    /** What the challenger's fork must say in its own `hello` for the replay to be shown (design §5.1). */
    stream: { protocol: number; partCount: number; hash: string; build: string };
  };
  ballsPerGame: number;
  turns: GhostTurn[];
  finalScore: number;
  /** The sound, a file per turn. A track that is absent was not recorded at all; one that is there is as long as `turns`. */
  audio: { table?: GhostAudioTurns; voice?: GhostAudioTurns };
  witness: { scoreRef: string | null };
  /** Every member but the manifest itself, by name. */
  members: Record<string, GhostMemberEntry>;
  /** `signCanonical` over the manifest without this field, base64. */
  signature: string;
}

/** A manifest before it is sealed: what the recorder knows. */
export type GhostManifestDraft = Omit<GhostManifest, 'members' | 'signature'>;

/** Bad input to the writer, or a member that changed under it. `errors` are plain sentences. */
export class GhostPackageError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join(' '));
    this.name = 'GhostPackageError';
  }
}

// --------------------------------------------------------------------------------- manifest --

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isTextOrNull = (v: unknown): boolean => v === null || isText(v);
const HEX64 = /^[0-9a-f]{64}$/;

function isPublicKey(v: unknown): boolean {
  return isText(v) && /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, 'base64').length === 32;
}

/** What is wrong with turn `n` (from 1), in a few words; null when nothing is. `before`: the turn ahead of it, already checked. */
function turnProblem(t: unknown, before: GhostTurn | null, ballsPerGame: number | null): string | null {
  if (!isObject(t)) return 'is not a turn';
  if (!isCount(t['ballNumber']) || t['ballNumber'] < 1) return 'has no ball number';
  if (typeof t['shootAgain'] !== 'boolean') return 'does not say whether the ball was shot again';
  if (!isCount(t['finalScore'])) return 'has no final score';
  if (!isCount(t['startUs']) || !isCount(t['endUs']) || t['endUs'] < t['startUs']) return 'has no place in the recording';
  const scores = t['scores'];
  if (!Array.isArray(scores)) return 'has no score timeline';
  let at = 0;
  for (const s of scores) {
    if (!Array.isArray(s) || s.length !== 2 || !isCount(s[0]) || !isCount(s[1]) || s[0] < at) return 'has a damaged score timeline';
    at = s[0];
  }
  if (ballsPerGame !== null && t['ballNumber'] > ballsPerGame) return `is ball ${t['ballNumber']} of a game of ${ballsPerGame}`;
  const expected = before ? before.ballNumber + (before.shootAgain ? 0 : 1) : 1;
  if (t['ballNumber'] !== expected) return `is ball ${t['ballNumber']} where ball ${expected} should be`;
  if (before && t['startUs'] < before.endUs) return 'starts before the turn ahead of it ends';
  return null;
}

/**
 * Everything wrong with a parsed `manifest.json`, each as a sentence a player can read; empty when it is a manifest
 * this version plays. Checks the shape and that the parts agree with each other; the signature is `verifyManifest`,
 * the members' bytes are `readPackage`.
 */
export function validateManifest(value: unknown): string[] {
  if (!isObject(value)) return ["The ghost's manifest is not readable."];
  const errors: string[] = [];
  if (value['format'] !== GHOST_FORMAT) {
    // Nothing else is worth saying about a format this version does not know.
    return [typeof value['format'] === 'number' && value['format'] > GHOST_FORMAT ? `This ghost was saved by a newer Castcade (format ${value['format']}). Update Castcade to play it.` : "The ghost's manifest does not say which format it is in."];
  }
  if (!isText(value['ghostId'])) errors.push('The ghost has no id.');
  if (!isText(value['recordedAt']) || Number.isNaN(Date.parse(value['recordedAt']))) errors.push('The ghost does not say when it was recorded.');

  const player = value['player'];
  if (!isObject(player) || !isText(player['displayName'])) errors.push('The ghost does not name the player who recorded it.');
  if (!isObject(player) || !isPublicKey(player['publicKey'])) errors.push("The ghost does not carry its player's key.");

  const table = value['table'];
  if (!isObject(table) || !isText(table['title']) || !isText(table['fileName'])) errors.push('The ghost does not say which table it was recorded on.');
  if (!isObject(table) || typeof table['fileHash'] !== 'string' || !HEX64.test(table['fileHash'])) errors.push("The ghost does not carry its table file's fingerprint.");
  if (isObject(table) && (!isTextOrNull(table['vpsGame']) || !isTextOrNull(table['rom']))) errors.push("The ghost's table details are damaged.");
  const stream = isObject(table) ? table['stream'] : null;
  if (!isObject(stream) || !isCount(stream['protocol']) || !isCount(stream['partCount']) || stream['partCount'] > 0xffffffff || typeof stream['hash'] !== 'string' || !/^[0-9a-f]{16}$/.test(stream['hash']) || !isText(stream['build'])) {
    errors.push('The ghost does not say which table parts and which Castcade VPX build it was recorded with.');
  }

  const balls = value['ballsPerGame'];
  const ballsPerGame = isCount(balls) && balls >= 1 && balls <= 10 ? balls : null;
  if (ballsPerGame === null) errors.push('The ghost does not say how many balls its game had.');

  const turns = value['turns'];
  if (!Array.isArray(turns) || turns.length === 0) {
    errors.push('The ghost holds no turns.');
  } else if (turns.length > MAX_TURNS) {
    errors.push(`The ghost holds ${turns.length} turns, which is more than a game has.`);
  } else {
    let before: GhostTurn | null = null;
    for (let i = 0; i < turns.length; i++) {
      const problem = turnProblem(turns[i], before, ballsPerGame);
      if (problem !== null) {
        // One sentence for the first turn that is wrong: what follows it cannot be judged against it.
        errors.push(`Turn ${i + 1} of the ghost ${problem}.`);
        break;
      }
      before = turns[i] as GhostTurn;
    }
  }
  if (!isCount(value['finalScore'])) errors.push('The ghost has no final score.');

  const members = value['members'];
  const named = isObject(members) ? Object.keys(members) : [];
  if (!isObject(members) || !named.includes(GAME_NAME)) errors.push('The ghost does not list its recorded game.');
  for (const name of named) {
    const entry = isObject(members) ? members[name] : null;
    if (memberRank(name) < 0) errors.push(`The ghost lists a file this version does not know (${name}).`);
    else if (!isObject(entry) || !isCount(entry['bytes']) || typeof entry['sha256'] !== 'string' || !HEX64.test(entry['sha256'])) errors.push(`The ghost's entry for its ${memberWords(name)} is damaged.`);
  }

  const audio = value['audio'];
  if (!isObject(audio)) {
    errors.push('The ghost does not say which sound it carries.');
  } else {
    // Every sound file the manifest lists belongs to a turn that names it, and the other way round.
    const used = new Set<string>();
    for (const kind of AUDIO_KINDS) {
      const track = audio[kind];
      if (track === undefined) continue;
      if (!Array.isArray(track)) {
        errors.push(`The ghost's ${AUDIO_WORDS[kind]} entry is damaged.`);
        continue;
      }
      if (Array.isArray(turns) && track.length !== turns.length) {
        errors.push(`The ghost's ${AUDIO_WORDS[kind]} is for ${track.length} ${track.length === 1 ? 'turn' : 'turns'}, and the ghost holds ${turns.length}.`);
        continue;
      }
      for (let i = 0; i < track.length; i++) {
        const t: unknown = track[i];
        if (t === null) continue;
        const file = soundMemberName(kind, i);
        if (!isObject(t) || t['file'] !== file || typeof t['offsetMs'] !== 'number' || !Number.isFinite(t['offsetMs'])) {
          // One sentence for the first turn that is wrong, as for the turns themselves.
          errors.push(`The ghost's entry for its ${memberWords(file)} is damaged.`);
          break;
        }
        if (!named.includes(file)) errors.push(`The ghost names a ${memberWords(file)} it does not list (${file}).`);
        used.add(file);
      }
    }
    for (const name of named) if (soundMemberOf(name) && !used.has(name)) errors.push(`The ghost lists a sound file no turn plays (${name}).`);
  }

  const witness = value['witness'];
  if (!isObject(witness) || !isTextOrNull(witness['scoreRef'])) errors.push("The ghost's Witness score reference is damaged.");
  if (!isText(value['signature'])) errors.push('The ghost is not signed.');
  return errors;
}

/** The manifest with its signature: `signCanonical` over everything but `signature`. */
export function signManifest(unsigned: Omit<GhostManifest, 'signature'>, privateKey: KeyObject): GhostManifest {
  const { signature: _old, ...body } = unsigned as GhostManifest;
  return { ...body, signature: signCanonical(body, privateKey) };
}

/** Whether the signature is the manifest's own, made with `player.publicKey`. Never throws. */
export function verifyManifest(manifest: GhostManifest): boolean {
  try {
    const { signature, ...body } = manifest;
    return typeof signature === 'string' && verifyCanonical(body, signature, manifest.player.publicKey);
  } catch {
    return false; // not a manifest at all
  }
}

// ------------------------------------------------------------------------------------ write --

/** One member to pack. */
export interface MemberSource {
  name: string;
  /** Its bytes from the start, each time it is called: once to hash, once to write. */
  chunks(): AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
}

/** A member held in memory (tests). */
export function bytesMember(name: string, data: Uint8Array): MemberSource {
  return { name, chunks: () => [data] };
}

/** A member that is a file on disk, read as a stream each time. */
export function fileMember(name: string, path: string): MemberSource {
  return { name, chunks: () => createReadStream(path) as AsyncIterable<Uint8Array> };
}

export interface PackageInput {
  manifest: GhostManifestDraft;
  /** `game.castrec`, and the sound files the manifest's `audio` names. Any order; they are written in the package's. */
  members: readonly MemberSource[];
  /** The match key whose public half is `manifest.player.publicKey`. */
  privateKey: KeyObject;
  /** The archive's file times. Now, unless a test wants the same bytes twice. */
  mtimeMs?: number;
}

function inOrder(members: readonly MemberSource[]): MemberSource[] {
  return [...members].sort((a, b) => memberRank(a.name) - memberRank(b.name));
}

/**
 * The draft made whole: every member hashed (a chunk at a time), then the manifest checked and signed. Throws
 * `GhostPackageError` for a member the package does not know or has twice, a manifest `validateManifest` faults, and
 * a key that is not the manifest's.
 */
export async function sealManifest(draft: GhostManifestDraft, members: readonly MemberSource[], privateKey: KeyObject): Promise<GhostManifest> {
  const listed: Record<string, GhostMemberEntry> = {};
  for (const m of inOrder(members)) {
    if (memberRank(m.name) < 0) throw new GhostPackageError([`A ghost has no file called ${m.name}.`]);
    if (Object.hasOwn(listed, m.name)) throw new GhostPackageError([`${m.name} was given twice.`]);
    listed[m.name] = await sha256OfChunks(m.chunks());
  }
  // Checked before it is signed: a manifest with a number that is no number cannot even be put in canonical form.
  const errors = validateManifest({ ...draft, members: listed, signature: 'not yet' });
  if (errors.length > 0) throw new GhostPackageError(errors);
  const manifest = signManifest({ ...draft, members: listed }, privateKey);
  if (!verifyManifest(manifest)) throw new GhostPackageError(["The key the ghost was signed with is not the player's key in its manifest."]);
  return manifest;
}

/** The zeros that bring a member of `bytes` bytes up to a whole block. */
function padding(bytes: number): Buffer {
  return Buffer.alloc((BLOCK - (bytes % BLOCK)) % BLOCK);
}

/**
 * The archive of a sealed manifest and its members, a piece at a time. Each member is hashed again as it goes out:
 * one that is not the bytes the manifest lists (a file still being written) stops the stream with `GhostPackageError`.
 */
export async function* packageStream(manifest: GhostManifest, members: readonly MemberSource[], mtimeMs: number = Date.now()): AsyncGenerator<Uint8Array> {
  const text = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  yield tarHeader(MANIFEST_NAME, text.length, mtimeMs);
  yield text;
  if (text.length % BLOCK !== 0) yield padding(text.length);
  for (const m of inOrder(members)) {
    const entry = manifest.members[m.name];
    if (!entry) throw new GhostPackageError([`${m.name} is not in the ghost's manifest.`]);
    yield tarHeader(m.name, entry.bytes, mtimeMs);
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of m.chunks()) {
      if (chunk.length === 0) continue;
      bytes += chunk.length;
      if (bytes > entry.bytes) break;
      hash.update(chunk);
      yield chunk;
    }
    if (bytes !== entry.bytes || hash.digest('hex') !== entry.sha256) throw new GhostPackageError([`${m.name} changed while the ghost was being saved.`]);
    if (bytes % BLOCK !== 0) yield padding(bytes);
  }
  yield Buffer.alloc(2 * BLOCK);
}

/**
 * Seal and write a package file. The members are read as streams, twice (hash, then write); the file is written
 * beside its place under another name and moved there when it is whole, so a failed save leaves nothing behind.
 * Returns the sealed manifest.
 */
export async function writePackage(path: string, input: PackageInput): Promise<GhostManifest> {
  const manifest = await sealManifest(input.manifest, input.members, input.privateKey);
  const part = `${path}.part`;
  try {
    await pipeline(Readable.from(packageStream(manifest, input.members, input.mtimeMs), { objectMode: false }), createWriteStream(part));
    await rename(part, path);
  } catch (e) {
    // Windows may still hold the half-written file for a moment after the stream failed.
    await rm(part, { force: true, maxRetries: 5, retryDelay: 50 });
    throw e;
  }
  return manifest;
}

/** `writePackage` into memory: for tests, and for a package small enough to hold. */
export async function packageBytes(input: PackageInput): Promise<{ bytes: Buffer; manifest: GhostManifest }> {
  const manifest = await sealManifest(input.manifest, input.members, input.privateKey);
  const parts: Uint8Array[] = [];
  for await (const piece of packageStream(manifest, input.members, input.mtimeMs)) parts.push(piece);
  return { bytes: Buffer.concat(parts), manifest };
}

// ------------------------------------------------------------------------------------- read --

/** Where a verified member lies in the package file. */
export interface PackageMember {
  name: string;
  /** Where its bytes start in the archive. */
  offset: number;
  bytes: number;
}

export type ReadPackageResult =
  /** The signature and every member's hash hold. `members` has every member the manifest lists, by name. */
  | { ok: true; manifest: GhostManifest; members: Record<string, PackageMember> }
  /** Why this file cannot be played, each a sentence for the player. */
  | { ok: false; errors: string[] };

/** One header block: a member's name and size, `'end'` for a block of zeros, null for anything that is not a ustar header. */
function readTarHeader(block: Buffer): { name: string; size: number } | 'end' | null {
  if (block.length < BLOCK) return null;
  if (block.every((b) => b === 0)) return 'end';
  const field = (at: number, len: number): string => {
    const raw = block.toString('latin1', at, at + len);
    const end = raw.indexOf('\0');
    return (end < 0 ? raw : raw.slice(0, end)).trim();
  };
  if (field(257, 6) !== 'ustar') return null;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i]!;
  const size = parseInt(field(124, 12), 8);
  const type = block[156];
  if (parseInt(field(148, 8), 8) !== sum || !Number.isSafeInteger(size) || size < 0 || (type !== 0x30 && type !== 0)) return null;
  return { name: field(0, 100), size };
}

/** The members of an archive in file order, or the sentence that says why it is not one. */
async function listMembers(source: RandomAccessReader): Promise<PackageMember[] | string> {
  const out: PackageMember[] = [];
  let at = 0;
  while (at + BLOCK <= source.size) {
    const head = readTarHeader(await source.read(at, BLOCK));
    if (head === 'end') break;
    if (head === null) return out.length === 0 ? 'This file is not a Castcade ghost.' : 'The ghost file is damaged.';
    if (at + BLOCK + head.size > source.size) return `The ghost file is cut off: it ends inside ${head.name}.`;
    out.push({ name: head.name, offset: at + BLOCK, bytes: head.size });
    if (out.length > MAX_MEMBERS) return 'This file is not a Castcade ghost.';
    at += BLOCK + Math.ceil(head.size / BLOCK) * BLOCK;
  }
  return out.length === 0 ? 'This file is not a Castcade ghost.' : out;
}

/**
 * Read and verify a package behind a reader: the archive's members, the manifest (`validateManifest`), its signature,
 * then every listed member's size and SHA-256, a block at a time. A member the manifest lists and the archive lacks,
 * one whose bytes changed, and one the manifest does not list are each an error.
 */
export async function readPackageFrom(source: RandomAccessReader): Promise<ReadPackageResult> {
  const listed = await listMembers(source);
  if (typeof listed === 'string') return { ok: false, errors: [listed] };
  const first = listed[0];
  if (!first || first.name !== MANIFEST_NAME || first.bytes > MANIFEST_MAX_BYTES) return { ok: false, errors: ['This file is not a Castcade ghost: it does not begin with a manifest.'] };
  let value: unknown;
  try {
    value = JSON.parse((await source.read(first.offset, first.bytes)).toString('utf8'));
  } catch {
    return { ok: false, errors: ["The ghost's manifest is not readable."] };
  }
  const invalid = validateManifest(value);
  if (invalid.length > 0) return { ok: false, errors: invalid };
  const manifest = value as GhostManifest;
  if (!verifyManifest(manifest)) return { ok: false, errors: ["The ghost's signature does not match it: the file was changed after it was saved, or it is damaged."] };

  const errors: string[] = [];
  const inArchive = new Map<string, PackageMember>();
  for (const m of listed.slice(1)) {
    if (inArchive.has(m.name) || m.name === MANIFEST_NAME) errors.push(`The ghost file holds ${m.name} twice.`);
    else if (!Object.hasOwn(manifest.members, m.name)) errors.push(`The ghost file holds a file its manifest does not list (${m.name}).`);
    inArchive.set(m.name, m);
  }
  const members: Record<string, PackageMember> = {};
  for (const [name, entry] of Object.entries(manifest.members)) {
    const m = inArchive.get(name);
    if (!m) {
      errors.push(`The ghost file is missing its ${memberWords(name)} (${name}).`);
      continue;
    }
    const sha256 = m.bytes === entry.bytes ? (await sha256OfChunks(readerChunks(sliceReader(source, m.offset, m.bytes)))).sha256 : null;
    if (sha256 !== entry.sha256) errors.push(`The ghost's ${memberWords(name)} (${name}) is not the one that was saved: the file was changed, or it is damaged.`);
    members[name] = m;
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, manifest, members };
}

/** `readPackageFrom` over a file. The file is closed again: a member is then read at its `offset` through any reader of the file. */
export async function readPackage(path: string): Promise<ReadPackageResult> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (e) {
    return { ok: false, errors: [`The ghost file could not be opened (${e instanceof Error ? e.message : String(e)}).`] };
  }
  try {
    return await readPackageFrom(fileReader(handle, (await handle.stat()).size));
  } catch (e) {
    return { ok: false, errors: [`The ghost file could not be read (${e instanceof Error ? e.message : String(e)}).`] };
  } finally {
    await handle.close();
  }
}

/** `readPackageFrom` over bytes in memory (tests). */
export function readPackageBytes(bytes: Uint8Array): Promise<ReadPackageResult> {
  return readPackageFrom(memoryReader(bytes));
}

/** Copy one verified member out of the archive to a file of its own (a sound track the page plays), a block at a time. */
export async function extractMember(source: RandomAccessReader, member: PackageMember, destination: string): Promise<void> {
  await pipeline(Readable.from(readerChunks(sliceReader(source, member.offset, member.bytes)), { objectMode: false }), createWriteStream(destination));
}
