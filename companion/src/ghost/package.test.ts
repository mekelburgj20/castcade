import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateKeys } from '../match/keys.js';
import { fileReader, memoryReader, readerChunks, sha256OfBytes, sha256OfChunks, sliceReader } from './bytes.js';
import { indexCastrec, indexCastrecFrom } from './castrec.js';
import {
  bytesMember,
  extractMember,
  fileMember,
  GAME_NAME,
  GhostPackageError,
  MANIFEST_NAME,
  packageBytes,
  packageStream,
  readPackage,
  readPackageBytes,
  sealManifest,
  signManifest,
  soundMemberName,
  validateManifest,
  verifyManifest,
  writePackage,
  type GhostAudioTurns,
  type GhostManifest,
  type GhostManifestDraft,
  type MemberSource,
} from './package.js';

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const GAME = readFileSync(repo('fixtures/ghost/nudge-test.castrec'));
const TABLE_SOUND = Buffer.concat([Buffer.from('\x1a\x45\xdf\xa3 not really Opus: '), randomBytes(3000)]);
const VOICE = randomBytes(700);
const KEYS = generateKeys();
/** Turn 1's sound files; the draft's game has four turns, and the other three play silently. */
const TABLE_AUDIO_NAME = soundMemberName('table', 0);
const VOICE_AUDIO_NAME = soundMemberName('voice', 0);
const tableAudio = (offsetMs = -120): GhostAudioTurns => [{ file: TABLE_AUDIO_NAME, offsetMs }, null, null, null];
const voiceAudio = (offsetMs = -95): GhostAudioTurns => [{ file: VOICE_AUDIO_NAME, offsetMs }, null, null, null];
const MTIME = Date.UTC(2026, 11, 12, 20, 0, 0);

function draft(over: Partial<GhostManifestDraft> = {}): GhostManifestDraft {
  return {
    format: 1,
    ghostId: '6f1c2c1e-8f0a-4a57-9f0e-2a4f6f0f3c11',
    recordedAt: '2026-12-12T20:00:00.000Z',
    player: { displayName: 'Krobs', publicKey: KEYS.publicKeyB64 },
    table: {
      title: 'Nudge Test and Calibration',
      fileName: 'Nudge Test and Calibration.vpx',
      fileHash: 'ab'.repeat(32),
      vpsGame: null,
      rom: null,
      stream: { protocol: 1, partCount: 111, hash: 'eea0345faf4f08de', build: '10.8.0.9999.unknown' },
    },
    ballsPerGame: 3,
    turns: [
      { ballNumber: 1, shootAgain: true, finalScore: 1000, startUs: 21, endUs: 1_000_000, scores: [[0, 0], [400, 1000]] },
      { ballNumber: 1, shootAgain: false, finalScore: 2500, startUs: 1_000_000, endUs: 2_000_000, scores: [[0, 1000], [300, 2500]] },
      { ballNumber: 2, shootAgain: false, finalScore: 2500, startUs: 2_000_000, endUs: 3_000_000, scores: [[0, 2500]] },
      { ballNumber: 3, shootAgain: false, finalScore: 9000, startUs: 3_000_000, endUs: 3_561_408, scores: [[0, 2500], [100, 9000]] },
    ],
    finalScore: 9000,
    audio: { table: tableAudio() },
    witness: { scoreRef: null },
    ...over,
  };
}

const members = (): MemberSource[] => [bytesMember(GAME_NAME, GAME), bytesMember(TABLE_AUDIO_NAME, TABLE_SOUND)];
const pack = (over: Partial<GhostManifestDraft> = {}, list: MemberSource[] = members()) => packageBytes({ manifest: draft(over), members: list, privateKey: KEYS.privateKey, mtimeMs: MTIME });

/** The members of a ustar archive, each header checked (magic and checksum) as `log-bundle.test.ts` checks one. */
function listTar(tar: Buffer): Array<{ name: string; size: number; at: number }> {
  const out: Array<{ name: string; size: number; at: number }> = [];
  const field = (at: number, len: number): string => tar.toString('latin1', at, at + len).split('\0')[0]!;
  let at = 0;
  while (at + 512 <= tar.length && tar[at] !== 0) {
    expect(field(at + 257, 6)).toBe('ustar');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : tar[at + i]!;
    expect(parseInt(field(at + 148, 8).trim(), 8)).toBe(sum);
    const size = parseInt(field(at + 124, 12), 8);
    out.push({ name: field(at, 100), size, at: at + 512 });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  expect(tar.length % 512).toBe(0);
  expect(tar.subarray(at).every((b) => b === 0)).toBe(true);
  expect(tar.length - at).toBe(1024);
  return out;
}

/** The archive with its manifest's text changed by `edit`, the member kept at its size (the header's checksum does not cover a member's bytes). */
function editManifest(tar: Buffer, edit: (text: string) => string): Buffer {
  const [manifest] = listTar(tar);
  const text = tar.toString('utf8', manifest!.at, manifest!.at + manifest!.size);
  const changed = Buffer.from(edit(text), 'utf8');
  expect(changed.length).toBe(manifest!.size);
  const out = Buffer.from(tar);
  changed.copy(out, manifest!.at);
  return out;
}

describe('the manifest', () => {
  it('a sealed manifest is valid, lists every member with its size and SHA-256, and carries its own signature', async () => {
    const manifest = await sealManifest(draft(), members(), KEYS.privateKey);
    expect(validateManifest(manifest)).toEqual([]);
    expect(manifest.members).toEqual({
      [GAME_NAME]: { bytes: GAME.length, sha256: createHash('sha256').update(GAME).digest('hex') },
      [TABLE_AUDIO_NAME]: { bytes: TABLE_SOUND.length, sha256: sha256OfBytes(TABLE_SOUND) },
    });
    expect(Buffer.from(manifest.signature, 'base64')).toHaveLength(64);
    expect(verifyManifest(manifest)).toBe(true);
    // It survives the trip through JSON, in any key order.
    const back = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(manifest).reverse()))) as GhostManifest;
    expect(validateManifest(back)).toEqual([]);
    expect(verifyManifest(back)).toBe(true);
  });

  it('any change after signing, and any other key, fails the signature', async () => {
    const manifest = await sealManifest(draft(), members(), KEYS.privateKey);
    expect(verifyManifest({ ...manifest, finalScore: 9001 })).toBe(false);
    expect(verifyManifest({ ...manifest, player: { ...manifest.player, displayName: 'Someone else' } })).toBe(false);
    expect(verifyManifest({ ...manifest, members: { ...manifest.members, [GAME_NAME]: { bytes: GAME.length, sha256: '0'.repeat(64) } } })).toBe(false);
    expect(verifyManifest({ ...manifest, player: { ...manifest.player, publicKey: generateKeys().publicKeyB64 } })).toBe(false);
    expect(verifyManifest({ ...manifest, signature: 'AAAA' })).toBe(false);
    expect(verifyManifest({} as GhostManifest)).toBe(false);
    // Signing again replaces a signature, it never signs over one.
    expect(signManifest(manifest, KEYS.privateKey).signature).toBe(manifest.signature);
    // A key that is not the manifest's player's cannot seal it.
    await expect(sealManifest(draft(), members(), generateKeys().privateKey)).rejects.toThrow(GhostPackageError);
  });

  it('validateManifest says what is wrong in plain words', async () => {
    const good = await sealManifest(draft({ audio: { table: tableAudio(), voice: voiceAudio(35.5) } }), [...members(), bytesMember(VOICE_AUDIO_NAME, VOICE)], KEYS.privateKey);
    expect(validateManifest(good)).toEqual([]);
    const turn = good.turns[1]!;
    const wrong: Array<[Record<string, unknown>, RegExp]> = [
      [{ format: 2 }, /newer Castcade \(format 2\)/],
      [{ format: undefined }, /which format/],
      [{ ghostId: '' }, /no id/],
      [{ recordedAt: 'last Tuesday' }, /when it was recorded/],
      [{ player: { displayName: '', publicKey: good.player.publicKey } }, /name the player/],
      [{ player: { displayName: 'Krobs', publicKey: 'c2hvcnQ=' } }, /player's key/],
      [{ table: { ...good.table, title: undefined } }, /which table/],
      [{ table: { ...good.table, fileHash: 'ABCD' } }, /fingerprint/],
      [{ table: { ...good.table, rom: 5 } }, /table details/],
      [{ table: { ...good.table, stream: { ...good.table.stream, hash: 'EEA0345FAF4F08DE' } } }, /table parts/],
      [{ table: { ...good.table, stream: { ...good.table.stream, partCount: -1 } } }, /table parts/],
      [{ ballsPerGame: 0 }, /how many balls/],
      [{ ballsPerGame: 11 }, /how many balls/],
      [{ turns: [] }, /no turns/],
      [{ turns: [good.turns[0], { ...turn, ballNumber: 2 }] }, /Turn 2 of the ghost is ball 2 where ball 1 should be/],
      [{ turns: [{ ...good.turns[0], ballNumber: 2 }] }, /Turn 1 of the ghost is ball 2 where ball 1 should be/],
      [{ ballsPerGame: 2 }, /Turn 4 of the ghost is ball 3 of a game of 2/],
      [{ turns: [good.turns[0], { ...turn, startUs: 999_999 }] }, /Turn 2 of the ghost starts before the turn ahead of it ends/],
      [{ turns: [{ ...good.turns[0], endUs: 20 }] }, /Turn 1 .* no place in the recording/],
      [{ turns: [{ ...good.turns[0], finalScore: 12.5 }] }, /Turn 1 .* no final score/],
      [{ turns: [{ ...good.turns[0], shootAgain: 'yes' }] }, /Turn 1 .* shot again/],
      [{ turns: [{ ...good.turns[0], scores: [[500, 10], [400, 20]] }] }, /Turn 1 .* damaged score timeline/],
      [{ turns: [{ ...good.turns[0], scores: [[0, 10, 3]] }] }, /Turn 1 .* damaged score timeline/],
      [{ turns: ['ball one'] }, /Turn 1 of the ghost is not a turn/],
      [{ finalScore: -1 }, /no final score/],
      [{ members: { [TABLE_AUDIO_NAME]: good.members[TABLE_AUDIO_NAME] } }, /does not list its recorded game/],
      [{ members: { ...good.members, 'run-me.exe': { bytes: 1, sha256: '0'.repeat(64) } } }, /a file this version does not know \(run-me\.exe\)/],
      [{ members: { ...good.members, [GAME_NAME]: { bytes: 10, sha256: 'short' } } }, /entry for its recorded game is damaged/],
      [{ members: { [GAME_NAME]: good.members[GAME_NAME] } }, /names a table sound of turn 1 it does not list \(table-01\.webm\)/],
      [{ audio: { table: [{ file: 'elsewhere.webm', offsetMs: 0 }, null, null, null] } }, /entry for its table sound of turn 1 is damaged/],
      [{ audio: { voice: [{ file: VOICE_AUDIO_NAME, offsetMs: 'soon' }, null, null, null] } }, /entry for its voice track of turn 1 is damaged/],
      // The old shape, one file for the whole game, is not a ghost's sound.
      [{ audio: { table: { file: 'table.webm', offsetMs: -120 } } }, /table sound entry is damaged/],
      // A turn's file in another turn's place.
      [{ audio: { table: [null, { file: TABLE_AUDIO_NAME, offsetMs: 0 }, null, null], voice: good.audio.voice } }, /entry for its table sound of turn 2 is damaged/],
      // A list that is not as long as the game.
      [{ audio: { table: tableAudio().slice(0, 3), voice: good.audio.voice } }, /table sound is for 3 turns, and the ghost holds 4/],
      [{ audio: { table: good.audio.table, voice: [null] } }, /voice track is for 1 turn, and the ghost holds 4/],
      // A sound file that is listed and that no turn plays.
      [{ audio: { table: good.audio.table } }, /lists a sound file no turn plays \(voice-01\.webm\)/],
      [{ members: { ...good.members, 'table.webm': { bytes: 1, sha256: '0'.repeat(64) } } }, /a file this version does not know \(table\.webm\)/],
      [{ audio: null }, /which sound/],
      [{ witness: {} }, /Witness score reference/],
      [{ signature: '' }, /not signed/],
    ];
    for (const [change, error] of wrong) {
      const errors = validateManifest({ ...good, ...change });
      expect(errors.length, JSON.stringify(change)).toBeGreaterThan(0);
      expect(errors.join(' '), JSON.stringify(change)).toMatch(error);
      for (const e of errors) expect(e).toMatch(/^[A-Z].*\.$/); // a sentence
    }
    expect(validateManifest(null)).toEqual(["The ghost's manifest is not readable."]);
    expect(validateManifest([good])).toHaveLength(1);
    // What a later version adds is no error here.
    expect(validateManifest({ ...good, highlights: [1, 2, 3] })).toEqual([]);
    // A game that ended before its last ball is still a ghost.
    expect(validateManifest({ ...good, turns: good.turns.slice(0, 2), audio: { table: good.audio.table!.slice(0, 2), voice: good.audio.voice!.slice(0, 2) } })).toEqual([]);
  });

  it('SHA-256 of bytes, whole or in chunks', async () => {
    expect(sha256OfBytes(Buffer.from('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256OfChunks([Buffer.from('a'), Buffer.from('bc')])).toEqual({ sha256: sha256OfBytes(Buffer.from('abc')), bytes: 3 });
    expect(await sha256OfChunks(readerChunks(memoryReader(GAME), 1000))).toEqual({ sha256: sha256OfBytes(GAME), bytes: GAME.length });
  });
});

describe('the package in memory', () => {
  it('round trip: a ustar archive, the manifest first, each member stored as it is and found in place', async () => {
    const { bytes, manifest } = await pack();
    const tar = listTar(bytes);
    expect(tar.map((m) => [m.name, m.size])).toEqual([
      [MANIFEST_NAME, tar[0]!.size],
      [GAME_NAME, GAME.length],
      [TABLE_AUDIO_NAME, TABLE_SOUND.length],
    ]);
    expect(JSON.parse(bytes.toString('utf8', tar[0]!.at, tar[0]!.at + tar[0]!.size))).toEqual(manifest);

    const read = await readPackageBytes(bytes);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.manifest).toEqual(manifest);
    expect(Object.keys(read.members)).toEqual([GAME_NAME, TABLE_AUDIO_NAME]);
    const game = read.members[GAME_NAME]!;
    const sound = read.members[TABLE_AUDIO_NAME]!;
    expect(bytes.subarray(game.offset, game.offset + game.bytes)).toEqual(GAME);
    expect(bytes.subarray(sound.offset, sound.offset + sound.bytes)).toEqual(TABLE_SOUND);
    // The recording is indexed where it lies, nothing unpacked.
    expect((await indexCastrecFrom(sliceReader(memoryReader(bytes), game.offset, game.bytes))).chunks).toEqual(indexCastrec(GAME).chunks);

    // Members are written in the package's order whatever order they were given in, and the same input gives the same bytes.
    const voiced = { audio: { table: tableAudio(), voice: voiceAudio() } };
    const shuffled = await pack(voiced, [bytesMember(VOICE_AUDIO_NAME, VOICE), bytesMember(TABLE_AUDIO_NAME, TABLE_SOUND), bytesMember(GAME_NAME, GAME)]);
    expect(listTar(shuffled.bytes).map((m) => m.name)).toEqual([MANIFEST_NAME, GAME_NAME, TABLE_AUDIO_NAME, VOICE_AUDIO_NAME]);
    expect((await pack(voiced, [...members(), bytesMember(VOICE_AUDIO_NAME, VOICE)])).bytes).toEqual(shuffled.bytes);
    expect((await readPackageBytes(shuffled.bytes)).ok).toBe(true);

    // A ghost with no sound at all.
    const silent = await pack({ audio: {} }, [bytesMember(GAME_NAME, GAME)]);
    expect(listTar(silent.bytes).map((m) => m.name)).toEqual([MANIFEST_NAME, GAME_NAME]);
    expect((await readPackageBytes(silent.bytes)).ok).toBe(true);
  });

  it('a sound file per turn and track: written a turn after the other, a turn without one, a missing file, a list that is not as long as the game', async () => {
    const table2 = randomBytes(900);
    const voice4 = randomBytes(500);
    const audio = {
      table: [{ file: 'table-01.webm', offsetMs: -12 }, { file: 'table-02.webm', offsetMs: 4 }, null, null],
      voice: [{ file: 'voice-01.webm', offsetMs: 7 }, null, null, { file: 'voice-04.webm', offsetMs: -3 }],
    };
    const list = [bytesMember('voice-04.webm', voice4), bytesMember('table-02.webm', table2), bytesMember(VOICE_AUDIO_NAME, VOICE), ...members()];
    const { bytes, manifest } = await pack({ audio }, list);
    // Each turn's table sound, then its voice, whatever order they were given in.
    expect(listTar(bytes).map((m) => m.name)).toEqual([MANIFEST_NAME, GAME_NAME, 'table-01.webm', 'voice-01.webm', 'table-02.webm', 'voice-04.webm']);
    const read = await readPackageBytes(bytes);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.manifest.audio).toEqual(audio);
    const at = (name: string): Buffer => bytes.subarray(read.members[name]!.offset, read.members[name]!.offset + read.members[name]!.bytes);
    expect(at('table-02.webm')).toEqual(table2);
    expect(at('voice-04.webm')).toEqual(voice4);
    expect(soundMemberName('table', 11)).toBe('table-12.webm');
    expect(soundMemberName('voice', 99)).toBe('voice-100.webm');

    // An archive that lacks a turn's sound file its manifest lists.
    const parts: Uint8Array[] = [];
    for await (const piece of packageStream(manifest, list.filter((m) => m.name !== 'table-02.webm'), MTIME)) parts.push(piece);
    expect(await readPackageBytes(Buffer.concat(parts))).toEqual({ ok: false, errors: ['The ghost file is missing its table sound of turn 2 (table-02.webm).'] });

    // Saving: a file a turn names and nobody gave, a list for another number of turns, a file no turn plays, a name that is no turn's.
    await expect(pack({ audio }, list.filter((m) => m.name !== 'voice-04.webm'))).rejects.toThrow(/names a voice track of turn 4 it does not list \(voice-04\.webm\)/);
    await expect(pack({ audio: { table: tableAudio().slice(0, 3) } })).rejects.toThrow(/table sound is for 3 turns, and the ghost holds 4/);
    await expect(pack({ audio: { table: [...tableAudio(), null] } })).rejects.toThrow(/table sound is for 5 turns, and the ghost holds 4/);
    await expect(pack({ audio: {} })).rejects.toThrow(/lists a sound file no turn plays \(table-01\.webm\)/);
    await expect(pack({ audio }, [...list, bytesMember('table-5.webm', table2)])).rejects.toThrow(/A ghost has no file called table-5\.webm/);
    await expect(pack({ audio }, [...list, bytesMember('table.webm', table2)])).rejects.toThrow(/A ghost has no file called table\.webm/);
  });

  it('one flipped byte in a member is found, and the member is named', async () => {
    const { bytes } = await pack();
    const tar = listTar(bytes);
    for (const [member, words] of [[tar[1]!, /recorded game \(game\.castrec\) is not the one that was saved/], [tar[2]!, /table sound of turn 1 \(table-01\.webm\) is not the one that was saved/]] as const) {
      for (const at of [member.at, member.at + Math.floor(member.size / 2), member.at + member.size - 1]) {
        const flipped = Buffer.from(bytes);
        flipped[at] = flipped[at]! ^ 0x01;
        const read = await readPackageBytes(flipped);
        expect(read).toEqual({ ok: false, errors: [expect.stringMatching(words)] });
      }
    }
  });

  it('a manifest edited after signing is found, whatever was edited', async () => {
    const { bytes } = await pack();
    const edits: Array<(text: string) => string> = [
      (t) => t.replace('"finalScore": 9000', '"finalScore": 9999'),
      (t) => t.replace('"displayName": "Krobs"', '"displayName": "Kr0bs"'),
      (t) => t.replace('"offsetMs": -120', '"offsetMs": -121'),
      (t) => t.replace('"partCount": 111', '"partCount": 112'),
      (t) => t.replace('2026-12-12T20:00:00.000Z', '2026-12-12T20:00:00.001Z'),
    ];
    for (const edit of edits) {
      const read = await readPackageBytes(editManifest(bytes, edit));
      expect(read).toEqual({ ok: false, errors: [expect.stringMatching(/signature does not match/)] });
    }
    // A member's hash rewritten to suit a changed member does not help: the hash is signed too.
    const tar = listTar(bytes);
    const forged = Buffer.from(bytes);
    forged[tar[1]!.at + 200] = forged[tar[1]!.at + 200]! ^ 0xff;
    const was = sha256OfBytes(GAME);
    const now = sha256OfBytes(forged.subarray(tar[1]!.at, tar[1]!.at + tar[1]!.size));
    const read = await readPackageBytes(editManifest(forged, (t) => t.replace(was, now)));
    expect(read).toEqual({ ok: false, errors: [expect.stringMatching(/signature does not match/)] });
  });

  it('a missing member, a member the manifest does not list, and a member given twice are each an error', async () => {
    const manifest = await sealManifest(draft(), members(), KEYS.privateKey);
    const archive = async (list: MemberSource[]): Promise<Buffer> => {
      const parts: Uint8Array[] = [];
      for await (const piece of packageStream(manifest, list, MTIME)) parts.push(piece);
      return Buffer.concat(parts);
    };
    expect(await readPackageBytes(await archive([bytesMember(GAME_NAME, GAME)]))).toEqual({ ok: false, errors: ['The ghost file is missing its table sound of turn 1 (table-01.webm).'] });
    expect(await readPackageBytes(await archive([bytesMember(TABLE_AUDIO_NAME, TABLE_SOUND)]))).toEqual({ ok: false, errors: ['The ghost file is missing its recorded game (game.castrec).'] });

    // An archive that carries more than its manifest lists: a whole second archive's members appended after the first's.
    const whole = await archive(members());
    const extra = (await pack({ audio: { table: tableAudio(0), voice: voiceAudio(0) } }, [...members(), bytesMember(VOICE_AUDIO_NAME, VOICE)])).bytes;
    const voice = listTar(extra)[3]!;
    const withVoice = Buffer.concat([whole.subarray(0, whole.length - 1024), extra.subarray(voice.at - 512)]);
    expect(await readPackageBytes(withVoice)).toEqual({ ok: false, errors: ['The ghost file holds a file its manifest does not list (voice-01.webm).'] });
    const game = listTar(whole)[1]!;
    const twice = Buffer.concat([whole.subarray(0, whole.length - 1024), whole.subarray(game.at - 512)]);
    expect(await readPackageBytes(twice)).toEqual({ ok: false, errors: ['The ghost file holds game.castrec twice.', 'The ghost file holds table-01.webm twice.'] });
  });

  it('a file that is cut off, or is not a ghost at all, says so', async () => {
    const { bytes } = await pack();
    const tar = listTar(bytes);
    expect(await readPackageBytes(bytes.subarray(0, tar[1]!.at + 5000))).toEqual({ ok: false, errors: ['The ghost file is cut off: it ends inside game.castrec.'] });
    expect(await readPackageBytes(bytes.subarray(0, tar[2]!.at + 10))).toEqual({ ok: false, errors: ['The ghost file is cut off: it ends inside table-01.webm.'] });
    // Cut between two members: the archive is whole as far as it goes, and a listed member is not there.
    expect(await readPackageBytes(bytes.subarray(0, tar[2]!.at - 512))).toEqual({ ok: false, errors: ['The ghost file is missing its table sound of turn 1 (table-01.webm).'] });
    for (const junk of [Buffer.alloc(0), Buffer.from('hello'), Buffer.alloc(4096), randomBytes(4096), GAME]) {
      expect(await readPackageBytes(junk)).toEqual({ ok: false, errors: ['This file is not a Castcade ghost.'] });
    }
    // A tar of something else.
    const other = Buffer.concat([bytes.subarray(tar[1]!.at - 512, tar[2]!.at - 512), Buffer.alloc(1024)]);
    expect(await readPackageBytes(other)).toEqual({ ok: false, errors: ['This file is not a Castcade ghost: it does not begin with a manifest.'] });
    // A manifest that is not JSON, and one that is JSON and no manifest.
    expect(await readPackageBytes(editManifest(bytes, (t) => `<${t.slice(1)}`))).toEqual({ ok: false, errors: ["The ghost's manifest is not readable."] });
    const unsigned = await readPackageBytes(editManifest(bytes, (t) => t.replace('"format": 1', '"format": 7')));
    expect(unsigned).toEqual({ ok: false, errors: ['This ghost was saved by a newer Castcade (format 7). Update Castcade to play it.'] });
  });

  it('the writer refuses what would not read back: an unknown member, one given twice, a manifest with a fault, a member that changes under it', async () => {
    await expect(pack({}, [...members(), bytesMember('notes.txt', Buffer.from('hi'))])).rejects.toThrow(/no file called notes\.txt/);
    await expect(pack({}, [...members(), bytesMember(GAME_NAME, GAME)])).rejects.toThrow(/given twice/);
    await expect(pack({}, [bytesMember(TABLE_AUDIO_NAME, TABLE_SOUND)])).rejects.toThrow(/does not list its recorded game/);
    await expect(pack({}, [bytesMember(GAME_NAME, GAME)])).rejects.toThrow(/names a table sound of turn 1 it does not list/);
    await expect(pack({ ballsPerGame: 0 })).rejects.toBeInstanceOf(GhostPackageError);
    await expect(pack({ finalScore: Number.NaN })).rejects.toBeInstanceOf(GhostPackageError);

    // A recording still being written: other bytes, or more of them, the second time it is read.
    let reads = 0;
    const growing: MemberSource = { name: GAME_NAME, chunks: () => (reads++ === 0 ? [GAME] : [GAME, Buffer.from([1, 2, 3])]) };
    await expect(pack({}, [growing, bytesMember(TABLE_AUDIO_NAME, TABLE_SOUND)])).rejects.toThrow(/game\.castrec changed while the ghost was being saved/);
    reads = 0;
    const edited: MemberSource = { name: GAME_NAME, chunks: () => (reads++ === 0 ? [GAME] : [Buffer.concat([GAME.subarray(0, GAME.length - 1), Buffer.from([0x55])])]) };
    await expect(pack({}, [edited, bytesMember(TABLE_AUDIO_NAME, TABLE_SOUND)])).rejects.toThrow(/changed while the ghost was being saved/);
  });
});

describe('the package on disk', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'castcade-ghost-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('written from files through streams and read back: the same bytes as in memory, nothing left beside it', async () => {
    // A recording of several megabytes: the fixture's bytes, then noise (the package never looks inside a member).
    const big = Buffer.concat([GAME, randomBytes(5 * 1024 * 1024 + 123)]);
    writeFileSync(join(dir, 'game.castrec'), big);
    writeFileSync(join(dir, 'table.webm'), TABLE_SOUND);
    const path = join(dir, 'krobs.castghost');
    const input = { manifest: draft(), members: [fileMember(TABLE_AUDIO_NAME, join(dir, 'table.webm')), fileMember(GAME_NAME, join(dir, 'game.castrec'))], privateKey: KEYS.privateKey, mtimeMs: MTIME };
    const manifest = await writePackage(path, input);
    expect(manifest.members[GAME_NAME]).toEqual({ bytes: big.length, sha256: sha256OfBytes(big) });
    expect(readdirSync(dir).sort()).toEqual(['game.castrec', 'krobs.castghost', 'table.webm']);
    const inMemory = await packageBytes({ ...input, members: [bytesMember(GAME_NAME, big), bytesMember(TABLE_AUDIO_NAME, TABLE_SOUND)] });
    expect(readFileSync(path).equals(inMemory.bytes)).toBe(true);

    const read = await readPackage(path);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.manifest).toEqual(manifest);

    // A member read in place through a handle on the package, and one copied out to a file of its own.
    const handle = await open(path, 'r');
    try {
      const source = fileReader(handle, (await handle.stat()).size);
      const game = read.members[GAME_NAME]!;
      expect((await sha256OfChunks(readerChunks(sliceReader(source, game.offset, game.bytes)))).sha256).toBe(manifest.members[GAME_NAME]!.sha256);
      expect((await sliceReader(source, game.offset, game.bytes).read(0, GAME.length)).equals(GAME)).toBe(true);
      await extractMember(source, read.members[TABLE_AUDIO_NAME]!, join(dir, 'out.webm'));
      expect(readFileSync(join(dir, 'out.webm')).equals(TABLE_SOUND)).toBe(true);
    } finally {
      await handle.close();
    }
  });

  it('a damaged file on disk, and no file, are answers and not throws; a save that fails leaves nothing behind', async () => {
    const { bytes } = await pack();
    const path = join(dir, 'damaged.castghost');
    const damaged = Buffer.from(bytes);
    const game = listTar(bytes)[1]!;
    damaged[game.at + 1000] = damaged[game.at + 1000]! ^ 0x80;
    writeFileSync(path, damaged);
    expect(await readPackage(path)).toEqual({ ok: false, errors: [expect.stringMatching(/recorded game \(game\.castrec\) is not the one that was saved/)] });
    const none = await readPackage(join(dir, 'nothing-here.castghost'));
    expect(none).toEqual({ ok: false, errors: [expect.stringMatching(/^The ghost file could not be opened/)] });

    let reads = 0;
    const growing: MemberSource = { name: GAME_NAME, chunks: () => (reads++ === 0 ? [GAME] : [GAME, GAME]) };
    const target = join(dir, 'failed.castghost');
    await expect(writePackage(target, { manifest: draft({ audio: {} }), members: [growing], privateKey: KEYS.privateKey })).rejects.toThrow(/changed while the ghost was being saved/);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(dir)).toEqual(['damaged.castghost']);
  });
});
