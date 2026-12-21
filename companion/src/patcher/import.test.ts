import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryFs } from '../witness/fs.js';
import { ascii, buildVpx, codeRecord, concat, floatRecord, record, u32le } from '../witness/synth-vpx.test-support.js';
import { applyImport, checkSidecar, disableSidecar, installLibrary, listVpxFiles, planImport, removeAllSidecars, type PlanItem } from './import.js';
import { readManifest, writeManifest } from './manifest.js';
import { manifestPathFor, sidecarPathFor, stalePathFor, tableIdFor } from './paths.js';
import { LIB_VERSION, RECIPE_VERSION, formatLocalStamp } from './render.js';
import {
  GLF_B_SCRIPT,
  JPSALAS_B_SCRIPT,
  NO_KEYDOWN_SCRIPT,
  ORIGINAL_B_SCRIPT,
  ORIGINAL_E_SCRIPT,
  PATCHED_VPM_SCRIPT,
  SCORBIT_C_SCRIPT,
  SCORESERVER_D_SCRIPT,
  SCORESERVER_D_UNKNOWN_SCRIPT,
  VPM_DECLARED_SCRIPT,
  VPM_SCRIPT,
  crlf,
  lf,
} from './test-scripts.test-support.js';

const LIB = readFileSync(new URL('../../../vpx-hook/castcade.vbs', import.meta.url));

const TABLES = 'C:/VPX/tables';
const SCRIPTS = 'C:/VPX/scripts';
const MANIFESTS = 'C:/Users/me/AppData/Local/Castcade/tables';
const LIB_SRC = 'C:/app/resources/hook/castcade.vbs';

const MB = `${TABLES}/Monster Bash (Williams 1998) VPW 1.0.vpx`;
const AFM = `${TABLES}/Attack from Mars (Midway 1995).vpx`;
const IRON = `${TABLES}/Iron Maiden (Original 2022).vpx`;
const GENERIC = `${TABLES}/Generic Original (2024).vpx`;
const FOREIGN = `${TABLES}/Foreign Table (Bally 1980).vpx`;
const NOKEYS = `${TABLES}/Test Table.vpx`;
const BROKEN = `${TABLES}/broken.vpx`;
const PATCHED = `${TABLES}/Already (Williams 1990).vpx`;

const vpxWithScript = (script: string, filler = 0): Uint8Array =>
  buildVpx({
    gameData: concat(record('LEFT', u32le(0)), floatRecord('GAVT', 1.75), codeRecord(ascii(script)), record('ENDB', new Uint8Array(0))),
    fillerBytes: filler,
  });

const T0 = new Date(2026, 9, 21, 13, 5, 9).getTime();

let now = T0;
let fs: MemoryFs;

const applyOpts = { manifestDir: MANIFESTS, vpxScriptsDir: SCRIPTS, libSource: LIB_SRC, now: () => now };
const byPath = (items: PlanItem[], p: string): PlanItem => {
  const it = items.find((i) => i.vpxPath === p);
  if (!it) throw new Error(`no plan item for ${p}`);
  return it;
};

beforeEach(() => {
  now = T0;
  fs = new MemoryFs(() => now);
  fs.put(LIB_SRC, LIB);
  fs.mkdir(SCRIPTS);
  fs.put(`${SCRIPTS}/core.vbs`, "' core");
  fs.put(MB, vpxWithScript(crlf(VPM_SCRIPT)), T0 - 86_400_000);
  fs.put(AFM, vpxWithScript(lf(VPM_DECLARED_SCRIPT)), T0 - 3_600_000);
  fs.put(IRON, vpxWithScript(crlf(ORIGINAL_B_SCRIPT)));
  fs.put(GENERIC, vpxWithScript(crlf(ORIGINAL_E_SCRIPT)));
  fs.put(FOREIGN, vpxWithScript(crlf(VPM_SCRIPT)));
  fs.put(sidecarPathFor(FOREIGN), "' somebody else's external script\r\nSub Table1_KeyDown(ByVal k)\r\nEnd Sub\r\n");
  fs.put(NOKEYS, vpxWithScript(lf(NO_KEYDOWN_SCRIPT)));
  fs.put(BROKEN, new Uint8Array(4096).fill(0x42));
  fs.put(PATCHED, vpxWithScript(lf(PATCHED_VPM_SCRIPT)));
  fs.put(`${TABLES}/readme.txt`, 'not a table');
  fs.put(`${TABLES}/Iron Maiden (Original 2022).directb2s`, '<xml/>');
});

describe('planImport (dry run)', () => {
  it('classifies the folder, counts per action and writes nothing', async () => {
    const before = [...(await fs.readdir(TABLES))];
    const plan = await planImport(fs, { tablesDir: TABLES, manifestDir: MANIFESTS });
    expect(plan.counts).toEqual({ patch: 3, repatch: 0, already: 1, skip: 1, foreign: 1, unsupported: 2, unreadable: 0 });
    expect(plan.items.map((i) => i.vpxPath)).toEqual([...plan.items.map((i) => i.vpxPath)].sort());

    const mb = byPath(plan.items, MB);
    expect(mb).toMatchObject({ action: 'patch', cls: 'A', rom: 'mb_106b', tableId: 'Monster Bash (Williams 1998) VPW 1.0' });
    expect(byPath(plan.items, AFM)).toMatchObject({ action: 'patch', cls: 'A', rom: 'afm_113b' });
    const iron = byPath(plan.items, IRON);
    expect(iron).toMatchObject({ action: 'patch', cls: 'B', rom: null });
    expect(iron.reason).toBe('original table (script anchors), recipe B');
    const generic = byPath(plan.items, GENERIC);
    expect(generic).toMatchObject({ action: 'skip', cls: 'E', rom: null });
    expect(generic.reason).toBe('original table (generic) (class E): recipe E needs anchors this build cannot find (no AddScore sub, or no game start / game end sub)');
    const foreign = byPath(plan.items, FOREIGN);
    expect(foreign).toMatchObject({ action: 'foreign', cls: null });
    expect(foreign.reason).toMatch(/not Castcade's; left alone/);
    expect(byPath(plan.items, NOKEYS)).toMatchObject({ action: 'unsupported', cls: 'X', reason: expect.stringMatching(/^no _KeyDown handler \(script \d+ bytes, \d+ CRLF \/ \d+ LF \/ 0 CR \/ 0 NUL; first line "/) });
    const broken = byPath(plan.items, BROKEN);
    expect(broken.action).toBe('unsupported');
    expect(broken.reason).toMatch(/cannot read the table/);
    expect(byPath(plan.items, PATCHED)).toMatchObject({ action: 'already', reason: 'the embedded script already contains Castcade_Init' });

    expect(await fs.readdir(TABLES)).toEqual(before);
    expect(fs.has(`${SCRIPTS}/castcade.vbs`)).toBe(false);
  });

  it('takes explicit paths too, ignoring non-.vpx names, and lists subfolders only when recursive', async () => {
    fs.put(`${TABLES}/sub/Deep (Stern 2001).vpx`, vpxWithScript(crlf(VPM_SCRIPT)));
    expect(await listVpxFiles(fs, TABLES)).not.toContain(`${TABLES}/sub/Deep (Stern 2001).vpx`);
    expect(await listVpxFiles(fs, TABLES, true)).toContain(`${TABLES}/sub/Deep (Stern 2001).vpx`);
    const plan = await planImport(fs, { paths: [MB, `${TABLES}/readme.txt`], manifestDir: MANIFESTS });
    expect(plan.items.map((i) => i.vpxPath)).toEqual([MB]);
    await expect(planImport(fs, { manifestDir: MANIFESTS })).rejects.toThrow(/tablesDir/);
  });
});

describe('applyImport', () => {
  it('writes sidecar + manifest for recipe-A and original items, installs the library once, then reports already', async () => {
    const plan = await planImport(fs, { tablesDir: TABLES, manifestDir: MANIFESTS });
    const progress: [number, number, string][] = [];
    now = T0 + 5000;
    const res = await applyImport(fs, plan, { ...applyOpts, onProgress: (d, t, it) => progress.push([d, t, it.tableId]) });
    expect(res.libInstalled).toBe('installed');
    expect(res.patched.sort()).toEqual([AFM, IRON, MB].sort());
    expect(res.failed).toEqual([]);
    expect(res.skipped.map((i) => i.action).sort()).toEqual(['already', 'foreign', 'skip', 'unsupported', 'unsupported']);
    expect(progress.map(([d, t]) => [d, t])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    expect(await fs.readFile(`${SCRIPTS}/castcade.vbs`)).toEqual(new Uint8Array(LIB));

    const sidecar = fs.text(sidecarPathFor(MB));
    expect(sidecar).not.toBeNull();
    expect(sidecar).toContain(`Castcade_Guard "${MB}", ${(await fs.stat(MB)).size}, "${formatLocalStamp(T0 - 86_400_000)}", "${sidecarPathFor(MB)}"`);
    expect(sidecar).toContain('Castcade_Init "Monster Bash (Williams 1998) VPW 1.0", "A"');
    expect(sidecar?.includes('\r\n')).toBe(true);
    expect(fs.text(sidecarPathFor(FOREIGN))).toMatch(/^' somebody else's/);
    expect(fs.text(sidecarPathFor(IRON))).toContain('Castcade_Init "Iron Maiden (Original 2022)", "B", "0.3.3", ""');
    expect(fs.has(sidecarPathFor(GENERIC))).toBe(false);
    expect(await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(IRON)))).toMatchObject({ class: 'B', recipe: 'B', recipeVersion: '0.3.3', libVersion: LIB_VERSION, rom: null });
    // the .vpx files were not touched
    expect(await fs.stat(MB)).toEqual({ size: (await fs.stat(MB)).size, mtimeMs: T0 - 86_400_000 });

    const manifest = await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(MB)));
    expect(manifest).toMatchObject({
      tableId: 'Monster Bash (Williams 1998) VPW 1.0',
      vpxPath: MB,
      vpxSize: (await fs.stat(MB)).size,
      vpxMtimeMs: T0 - 86_400_000,
      class: 'A',
      recipe: 'A',
      recipeVersion: RECIPE_VERSION,
      libVersion: LIB_VERSION,
      rom: 'mb_106b',
      sidecarPath: sidecarPathFor(MB),
      warnings: [],
      renderedAt: new Date(T0 + 5000).toISOString(),
      verified: null,
    });
    expect(manifest?.vpxSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest?.scriptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest?.sidecarSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest?.anchors['block0']).toBe('after Option Explicit (line 1)');
    expect(manifestPathFor(MANIFESTS, tableIdFor(MB))).toBe(`${MANIFESTS}/Monster_Bash_Williams_1998_VPW_1.0.json`);

    // second pass: nothing to do
    const plan2 = await planImport(fs, { tablesDir: TABLES, manifestDir: MANIFESTS });
    expect(plan2.counts).toEqual({ patch: 0, repatch: 0, already: 4, skip: 1, foreign: 1, unsupported: 2, unreadable: 0 });
    expect(byPath(plan2.items, IRON).reason).toBe(`sidecar current (recipe 0.3.3, lib ${LIB_VERSION})`);
    expect(byPath(plan2.items, MB).reason).toBe(`sidecar current (recipe ${RECIPE_VERSION}, lib ${LIB_VERSION})`);
    const res2 = await applyImport(fs, plan2, applyOpts);
    expect(res2).toMatchObject({ patched: [], failed: [], libInstalled: 'unchanged' });
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'ok' });
  });

  it('hashOriginals: false leaves vpxSha256 null, and an mtime change is then stale', async () => {
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    await applyImport(fs, plan, { ...applyOpts, hashOriginals: false });
    expect((await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(MB))))?.vpxSha256).toBeNull();
    fs.put(MB, await fs.readFile(MB), T0 - 86_400_000 + 10_000);
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'stale', why: expect.stringMatching(/no hash/) });
  });

  it('installLibrary compares bytes and refuses a library of another version', async () => {
    expect(await installLibrary(fs, LIB_SRC, SCRIPTS)).toBe('installed');
    expect(await installLibrary(fs, LIB_SRC, SCRIPTS)).toBe('unchanged');
    fs.put(`${SCRIPTS}/castcade.vbs`, 'older');
    expect(await installLibrary(fs, LIB_SRC, SCRIPTS)).toBe('updated');
    fs.put('C:/old.vbs', 'Dim Castcade_LibVersion : Castcade_LibVersion = "0.1.0"\n');
    await expect(installLibrary(fs, 'C:/old.vbs', SCRIPTS)).rejects.toThrow(`declares Castcade_LibVersion 0.1.0, this build needs ${LIB_VERSION}`);
    fs.put('C:/none.vbs', "' nothing");
    await expect(installLibrary(fs, 'C:/none.vbs', SCRIPTS)).rejects.toThrow(/\(none\)/);
  });
});

describe('stale-sidecar guard (companion side)', () => {
  beforeEach(async () => {
    const plan = await planImport(fs, { paths: [MB, AFM], manifestDir: MANIFESTS });
    await applyImport(fs, plan, applyOpts);
  });

  it('a new table version (size changed) is stale → repatch, and apply heals it', async () => {
    fs.put(MB, vpxWithScript(crlf([...VPM_SCRIPT, "' v1.1"]), 4096), T0 + 1000);
    const check = await checkSidecar(fs, MB, MANIFESTS);
    expect(check.state).toBe('stale');
    if (check.state === 'stale') expect(check.why).toMatch(/^size \d+ vs \d+/);
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    expect(byPath(plan.items, MB).action).toBe('repatch');
    const res = await applyImport(fs, plan, applyOpts);
    expect(res.patched).toEqual([MB]);
    expect(res.libInstalled).toBe('unchanged');
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'ok' });
    expect(fs.text(sidecarPathFor(MB))).toContain(`"${formatLocalStamp(T0 + 1000)}"`);
  });

  it('same bytes, moved mtime: hash confirms ok, but a move beyond the guard tolerance re-renders the stamp', async () => {
    const bytes = await fs.readFile(MB);
    fs.put(MB, bytes, T0 - 86_400_000 + 10_000);
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'ok' });
    expect(byPath((await planImport(fs, { paths: [MB], manifestDir: MANIFESTS })).items, MB).action).toBe('already');
    fs.put(MB, bytes, T0 - 86_400_000 + 2 * 3_600_000);
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'ok' });
    const it = byPath((await planImport(fs, { paths: [MB], manifestDir: MANIFESTS })).items, MB);
    expect(it.action).toBe('repatch');
    expect(it.reason).toMatch(/timestamp moved 7200 s/);
  });

  it('same size, different bytes, moved mtime: the hash catches it', async () => {
    const bytes = await fs.readFile(MB);
    bytes[bytes.length - 1] ^= 0xff;
    fs.put(MB, bytes, T0);
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'stale', why: 'sha256 of the .vpx differs from the manifest' });
  });

  it('an older recipe/lib version, a hand-edited sidecar, or a missing manifest is stale', async () => {
    const mp = manifestPathFor(MANIFESTS, tableIdFor(MB));
    const m = await readManifest(fs, mp);
    fs.put(mp, JSON.stringify({ ...m, libVersion: '0.1.0' }));
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'stale', why: expect.stringMatching(/lib 0\.1\.0/) });
    fs.put(mp, JSON.stringify(m));
    fs.put(sidecarPathFor(MB), (fs.text(sidecarPathFor(MB)) ?? '') + "' edited\r\n");
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'stale', why: expect.stringMatching(/edited by hand/) });
    await fs.unlink(mp);
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'stale', manifest: null, why: 'no manifest for this sidecar' });
    expect(byPath((await planImport(fs, { paths: [MB], manifestDir: MANIFESTS })).items, MB).action).toBe('repatch');
  });

  it('checkSidecar reports none / foreign / disabled', async () => {
    expect(await checkSidecar(fs, IRON, MANIFESTS)).toEqual({ state: 'none' });
    expect(await checkSidecar(fs, FOREIGN, MANIFESTS)).toEqual({ state: 'foreign' });
    const stale = await disableSidecar(fs, MB);
    expect(stale).toBe(stalePathFor(MB));
    expect(fs.has(sidecarPathFor(MB))).toBe(false);
    expect(fs.text(stale)).toContain('Castcade_Init');
    expect(await checkSidecar(fs, MB, MANIFESTS)).toEqual({ state: 'disabled', stalePath: stale });
  });

  it('disableSidecar replaces an older .stale, refuses a foreign .vbs; a disabled table plans as patch and apply removes the .stale', async () => {
    fs.put(stalePathFor(MB), 'old stale');
    await disableSidecar(fs, MB);
    expect(fs.text(stalePathFor(MB))).not.toBe('old stale');
    await expect(disableSidecar(fs, FOREIGN)).rejects.toThrow(/not a Castcade sidecar/);
    expect(fs.has(sidecarPathFor(FOREIGN))).toBe(true);

    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    const it = byPath(plan.items, MB);
    expect(it.action).toBe('patch');
    expect(it.reason).toMatch(/disabled as stale/);
    await applyImport(fs, plan, applyOpts);
    expect(fs.has(sidecarPathFor(MB))).toBe(true);
    expect(fs.has(stalePathFor(MB))).toBe(false);
  });

  it('removeAllSidecars deletes ours (.vbs and .vbs.stale) with their manifests and keeps foreign files', async () => {
    await disableSidecar(fs, AFM);
    fs.put(`${TABLES}/sub/Deep (Stern 2001).vbs`, "' --- Castcade (recipe A v0.1.0, lib 0.1.0) --- do not edit\nCastcade_Init \"Deep\", \"A\", \"0.1.0\", \"\"\n");
    const res = await removeAllSidecars(fs, { tablesDir: TABLES, manifestDir: MANIFESTS, recursive: true });
    expect(res.removed.sort()).toEqual(
      [sidecarPathFor(MB), manifestPathFor(MANIFESTS, tableIdFor(MB)), stalePathFor(AFM), manifestPathFor(MANIFESTS, tableIdFor(AFM)), `${TABLES}/sub/Deep (Stern 2001).vbs`].sort(),
    );
    expect(res.keptForeign).toEqual([sidecarPathFor(FOREIGN)]);
    expect(fs.has(sidecarPathFor(FOREIGN))).toBe(true);
    expect(fs.has(sidecarPathFor(MB))).toBe(false);
    expect(fs.has(stalePathFor(AFM))).toBe(false);
    expect(fs.has(manifestPathFor(MANIFESTS, tableIdFor(MB)))).toBe(false);
    for (const p of [MB, AFM, IRON, FOREIGN, NOKEYS, BROKEN, PATCHED]) expect(fs.has(p)).toBe(true);
    expect(fs.has(`${SCRIPTS}/castcade.vbs`)).toBe(true); // the library stays; the owner can delete it
  });
});

describe('watch list through applyImport', () => {
  it('asks watchOffsetsFor per ROM and bakes the answer into the sidecar', async () => {
    const asked: string[] = [];
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    await applyImport(fs, plan, {
      ...applyOpts,
      watchOffsetsFor: async (rom) => {
        asked.push(rom);
        return [5792, 5793, 5901];
      },
    });
    expect(asked).toEqual(['mb_106b']);
    expect(fs.text(sidecarPathFor(MB))).toContain('Castcade_WatchBytes Array(5792, 5793, 5901)');
  });

  it('C18.2, C18.4: a Stern SAM balls-played audit joins the watch list with the extra-balls audit after it (16 bytes each) and the manifest keeps its offset', async () => {
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    await applyImport(fs, plan, { ...applyOpts, watchOffsetsFor: async () => [5792], samBallCounterFor: async () => 0x2440 });
    // 0x2440..0x244F is balls played, 0x2450..0x245F extra balls (smanve_101).
    const audit = Array.from({ length: 32 }, (_, i) => 0x2440 + i);
    expect(fs.text(sidecarPathFor(MB))).toContain(`Castcade_WatchBytes Array(${[5792, ...audit].join(', ')})`);
    expect((await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(MB))))?.samBallCounter).toBe(0x2440);
  });

  it('C18.2: a SAM table patched before its ROM had an .nv is re-made once the audit can be found, and only then', async () => {
    let found: number | null = null;
    const samBallCounterFor = async () => found;
    await applyImport(fs, await planImport(fs, { paths: [MB], manifestDir: MANIFESTS }), { ...applyOpts, watchOffsetsFor: async () => [5792], samBallCounterFor });
    expect((await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(MB))))?.samBallCounter).toBeNull();
    expect((await checkSidecar(fs, MB, MANIFESTS, samBallCounterFor)).state).toBe('ok');
    found = 0x2440;
    expect(await checkSidecar(fs, MB, MANIFESTS, samBallCounterFor)).toMatchObject({ state: 'stale', kind: 'version', why: expect.stringContaining('balls-played audit') });
    const again = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS, samBallCounterFor });
    expect(byPath(again.items, MB).action).toBe('repatch');
    await applyImport(fs, again, { ...applyOpts, watchOffsetsFor: async () => [5792], samBallCounterFor });
    expect((await checkSidecar(fs, MB, MANIFESTS, samBallCounterFor)).state).toBe('ok');
    // A builder that does not ask (an older caller) sees the table as current.
    expect((await checkSidecar(fs, MB, MANIFESTS)).state).toBe('ok');
  });

  it('without watchOffsetsFor the sidecar carries no watch list', async () => {
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    await applyImport(fs, plan, applyOpts);
    expect(fs.text(sidecarPathFor(MB))).not.toMatch(/^Castcade_WatchBytes Array/m); // the STUB names the sub; no call line
  });
});

describe('B12: machines whose live score the hook cannot see', () => {
  const cpuRam = async (rom: string) =>
    rom === 'mb_106b' ? { readable: false, reason: 'gottlieb-system80: scores, game_over, current_ball, current_player in CPU RAM' } : { readable: true, reason: 'live fields in NVRAM' };

  it('plans such a table as unreadable with the reason, and the apply leaves it unpatched', async () => {
    const asked: string[] = [];
    const plan = await planImport(fs, {
      paths: [MB, AFM],
      manifestDir: MANIFESTS,
      liveSupportFor: async (rom) => {
        asked.push(rom);
        return cpuRam(rom);
      },
    });
    expect(asked.sort()).toEqual(['afm_113b', 'mb_106b']);
    expect(byPath(plan.items, MB)).toMatchObject({ action: 'unreadable', rom: 'mb_106b', reason: 'gottlieb-system80: scores, game_over, current_ball, current_player in CPU RAM' });
    expect(byPath(plan.items, AFM).action).toBe('patch');
    expect(plan.counts.unreadable).toBe(1);
    const res = await applyImport(fs, plan, applyOpts);
    expect(res.patched).toEqual([AFM]);
    expect(fs.has(sidecarPathFor(MB))).toBe(false);
  });

  it('B12.1: a table patched before the rule is unreadable, and the apply removes its patch (sidecar, .stale copy, manifest)', async () => {
    await applyImport(fs, await planImport(fs, { paths: [MB], manifestDir: MANIFESTS }), applyOpts);
    fs.put(stalePathFor(MB), fs.text(sidecarPathFor(MB))); // an older copy the stale guard set aside
    expect(fs.has(manifestPathFor(MANIFESTS, tableIdFor(MB)))).toBe(true);
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS, liveSupportFor: cpuRam });
    expect(byPath(plan.items, MB)).toMatchObject({ action: 'unreadable', removeSidecar: true });
    expect(byPath(plan.items, MB).reason).toMatch(/Castcade's earlier patch will be removed/);

    const res = await applyImport(fs, plan, applyOpts); // nothing to patch: the removal still runs
    expect(res).toMatchObject({ patched: [], unpatched: [MB], failed: [] });
    expect(fs.has(sidecarPathFor(MB))).toBe(false);
    expect(fs.has(stalePathFor(MB))).toBe(false);
    expect(fs.has(manifestPathFor(MANIFESTS, tableIdFor(MB)))).toBe(false);
    expect(fs.has(MB)).toBe(true);

    const again = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS, liveSupportFor: cpuRam });
    expect(byPath(again.items, MB)).toMatchObject({ action: 'unreadable' });
    expect(byPath(again.items, MB).removeSidecar).toBeUndefined();
  });

  it('B12.1: a table not yet patched plans as unreadable with nothing to remove', async () => {
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS, liveSupportFor: cpuRam });
    expect(byPath(plan.items, MB).removeSidecar).toBeUndefined();
    expect((await applyImport(fs, plan, applyOpts)).unpatched).toEqual([]);
  });

  it('is never asked about a table with no ROM name or a script that is not recipe A', async () => {
    const asked: string[] = [];
    const plan = await planImport(fs, { paths: [IRON, NOKEYS], manifestDir: MANIFESTS, liveSupportFor: async (rom) => (asked.push(rom), cpuRam(rom)) });
    expect(asked).toEqual([]);
    expect(plan.counts.unreadable).toBe(0);
  });
});

describe('B15: a re-make for a new recipe does not re-hash an unchanged table', () => {
  const FAKE = 'ab'.repeat(32);
  const bumpRecipe = async (sha: string) => {
    const path = manifestPathFor(MANIFESTS, tableIdFor(MB));
    const m = (await readManifest(fs, path))!;
    await writeManifest(fs, path, { ...m, vpxSha256: sha, recipeVersion: '0.3.0' });
  };

  it('keeps the recorded hash when path, size and timestamp are unchanged', async () => {
    await applyImport(fs, await planImport(fs, { paths: [MB], manifestDir: MANIFESTS }), applyOpts);
    await bumpRecipe(FAKE);
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    expect(byPath(plan.items, MB).action).toBe('repatch');
    await applyImport(fs, plan, applyOpts);
    const m = (await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(MB))))!;
    expect(m.recipeVersion).toBe(RECIPE_VERSION);
    expect(m.vpxSha256).toBe(FAKE);
  });

  it('hashes again when the table file moved', async () => {
    await applyImport(fs, await planImport(fs, { paths: [MB], manifestDir: MANIFESTS }), applyOpts);
    await bumpRecipe(FAKE);
    fs.put(MB, vpxWithScript(crlf(VPM_SCRIPT)), T0 - 60_000); // same bytes, new timestamp
    await applyImport(fs, await planImport(fs, { paths: [MB], manifestDir: MANIFESTS }), applyOpts);
    const m = (await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(MB))))!;
    expect(m.vpxSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(m.vpxSha256).not.toBe(FAKE);
  });
});

describe("C10: the VPX editor saved Castcade's patch into the table's own script", () => {
  const latin1 = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
  const stripGuard = (s: string): string => s.replace(/^Castcade_Guard .*$/m, '');

  /** Patch MB, then do what the editor does: the sidecar's text becomes the table's own script (new size and time). */
  async function saveFromTheEditor(): Promise<string> {
    await applyImport(fs, await planImport(fs, { paths: [MB], manifestDir: MANIFESTS }), applyOpts);
    const sidecar = latin1(await fs.readFile(sidecarPathFor(MB)));
    now += 600_000;
    fs.put(MB, vpxWithScript(sidecar, 2048));
    return sidecar;
  }

  it('plans the table from the script underneath (repatch, with the cause), and the fresh sidecar is what a clean table gets', async () => {
    const before = await saveFromTheEditor();
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    const item = byPath(plan.items, MB);
    expect(item).toMatchObject({ action: 'repatch', cls: 'A', rom: 'mb_106b', embeddedPatch: true });
    expect(item.reason).toMatch(/size \d+ vs \d+.*the table's own script carries Castcade's patch \(the VPX editor saved it there\).*script underneath/);

    const applied = await applyImport(fs, plan, applyOpts);
    expect(applied.patched).toEqual([MB]);
    const fresh = latin1(await fs.readFile(sidecarPathFor(MB)));
    expect(fresh.match(/Castcade_Init /g)).toHaveLength(1); // patched once, not on top of itself
    expect(stripGuard(fresh)).toBe(stripGuard(before));
    expect(fresh).toContain(`"${formatLocalStamp(now)}"`); // the guard stamp is the saved table's
    // Current now: the next look leaves it alone, and the manifest pins the saved table.
    expect(byPath((await planImport(fs, { paths: [MB], manifestDir: MANIFESTS })).items, MB)).toMatchObject({ action: 'already', embeddedPatch: true });
    const manifest = await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(MB)));
    expect(manifest?.vpxMtimeMs).toBe(now);
  });

  it('after the guard disabled the sidecar (.stale beside the table), the plan is patch and the apply clears the .stale', async () => {
    await saveFromTheEditor();
    await fs.rename(sidecarPathFor(MB), stalePathFor(MB));
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    expect(byPath(plan.items, MB)).toMatchObject({ action: 'patch', embeddedPatch: true });
    expect(byPath(plan.items, MB).reason).toMatch(/disabled as stale.*script underneath/);
    await applyImport(fs, plan, applyOpts);
    expect(fs.has(sidecarPathFor(MB))).toBe(true);
    expect(fs.has(stalePathFor(MB))).toBe(false);
  });

  it('with no sidecar at all (deleted by hand) the table is patched again from the script underneath', async () => {
    await saveFromTheEditor();
    await fs.unlink(sidecarPathFor(MB));
    const plan = await planImport(fs, { paths: [MB], manifestDir: MANIFESTS });
    expect(byPath(plan.items, MB)).toMatchObject({ action: 'patch', embeddedPatch: true });
    expect(byPath(plan.items, MB).reason).toMatch(/ROM mb_106b; the table's own script carries/);
  });

  it("a Castcade_Init that is not our sidecar's (no block-0 markers) is still refused as already patched", async () => {
    const plan = await planImport(fs, { paths: [PATCHED], manifestDir: MANIFESTS });
    expect(byPath(plan.items, PATCHED)).toMatchObject({ action: 'already', reason: 'the embedded script already contains Castcade_Init' });
    expect(byPath(plan.items, PATCHED).embeddedPatch).toBeUndefined();
  });
});

describe('C1.4: a table only an anchor override can read', () => {
  it('plans a GLF table (Dark Chaos, class E until recipe B 0.3.0) as a recipe-B patch, names the override, and writes its sidecar', async () => {
    const DARK = `${TABLES}/Dark Chaos (apophis 2025) 2.0.vpx`;
    fs.put(DARK, vpxWithScript(crlf(GLF_B_SCRIPT)));
    const plan = await planImport(fs, { paths: [DARK], manifestDir: MANIFESTS });
    expect(plan.items.map((i) => [i.action, i.cls, i.reason])).toEqual([['patch', 'B', 'original table (script anchors), recipe B, anchors from the glf override']]);
    const res = await applyImport(fs, plan, applyOpts);
    expect(res.failed).toEqual([]);
    expect(res.patched).toEqual([DARK]);
    const sidecar = fs.text(sidecarPathFor(DARK)) ?? '';
    expect(sidecar).toContain('Castcade_Init "Dark Chaos (apophis 2025) 2.0", "B", "0.3.3", ""');
    expect(sidecar).toContain("    Castcade_B_BallEnd   ' Castcade: ball end");
    const m = await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(DARK)));
    expect(m).toMatchObject({ class: 'B', recipe: 'B', recipeVersion: '0.3.3', warnings: [] });
    expect(m?.partial).toBeUndefined();
    expect(m?.anchors['override']).toBe('glf: VPX Game Logic Framework (GLF)');
    expect((await planImport(fs, { paths: [DARK], manifestDir: MANIFESTS })).items[0]).toMatchObject({ action: 'already' });
  });
});

describe('C1.1: originals get recipes B / C / D', () => {
  const TNA = `${TABLES}/Total Nuclear Annihilation (Spooky 2017) VPW v2.3.vpx`;
  const TERR = `${TABLES}/Scorbit Original (2024).vpx`;
  const SS = `${TABLES}/ScoreServer Original (2025).vpx`;
  const SSX = `${TABLES}/ScoreServer Odd (2025).vpx`;
  beforeEach(() => {
    fs.put(TNA, vpxWithScript(crlf(JPSALAS_B_SCRIPT)));
    fs.put(TERR, vpxWithScript(crlf(SCORBIT_C_SCRIPT)));
    fs.put(SS, vpxWithScript(crlf(SCORESERVER_D_SCRIPT)));
    fs.put(SSX, vpxWithScript(lf(SCORESERVER_D_UNKNOWN_SCRIPT)));
  });

  it('plans each with its recipe (a table skipped before C1.1 has no sidecar, so it is a plain patch), naming a partial one', async () => {
    const plan = await planImport(fs, { paths: [TNA, TERR, SS, SSX], manifestDir: MANIFESTS });
    expect(plan.items.map((i) => [i.action, i.cls, i.reason])).toEqual([
      ['patch', 'C', 'original table (Scorbit-anchored), recipe C'],
      [
        'patch',
        'D',
        expect.stringMatching(
          /^original table \(ScoreServer-integrated\), recipe D \(partial: ScoreServer left unredirected, the shim could stop the table: ScoreServer\.SetHighScoresArray \(line 6\) passes 2 arguments/,
        ),
      ],
      ['patch', 'D', 'original table (ScoreServer-integrated), recipe D'],
      ['patch', 'B', 'original table (script anchors), recipe B'],
    ]);
    const res = await applyImport(fs, plan, applyOpts);
    expect(res.patched.sort()).toEqual([SSX, SS, TERR, TNA].sort());
    for (const [p, recipe] of [
      [TNA, 'B'],
      [TERR, 'C'],
      [SS, 'D'],
    ] as const) {
      const m = await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(p)));
      expect(m).toMatchObject({ class: recipe, recipe, recipeVersion: recipe === 'B' ? '0.3.3' : recipe === 'C' ? '0.2.0' : '0.1.0', warnings: expect.any(Array) });
      expect(fs.text(sidecarPathFor(p))).toContain(`' --- end Castcade recipe ${recipe} ---`);
    }
    expect((await readManifest(fs, manifestPathFor(MANIFESTS, tableIdFor(TNA))))?.anchors).toMatchObject({ gameEnd: 'end of Sub EndOfGame (line 48)' });
    expect(await checkSidecar(fs, TNA, MANIFESTS)).toMatchObject({ state: 'ok' });
  });

  it('a recipe-B version change re-makes the B sidecar only; a recipe-A sidecar stays current', async () => {
    await applyImport(fs, await planImport(fs, { paths: [MB, TNA], manifestDir: MANIFESTS }), applyOpts);
    const path = manifestPathFor(MANIFESTS, tableIdFor(TNA));
    const m = await readManifest(fs, path);
    if (!m) throw new Error('no manifest');
    await writeManifest(fs, path, { ...m, recipeVersion: '0.0.9' });
    expect(await checkSidecar(fs, TNA, MANIFESTS)).toMatchObject({
      state: 'stale',
      kind: 'version',
      why: `rendered with recipe 0.0.9 / lib ${LIB_VERSION}; this build is 0.3.3 / ${LIB_VERSION}`,
    });
    expect(await checkSidecar(fs, MB, MANIFESTS)).toMatchObject({ state: 'ok' });
  });

  it('an editor-saved recipe-B patch is undone exactly and patched again from the script underneath', async () => {
    await applyImport(fs, await planImport(fs, { paths: [TNA], manifestDir: MANIFESTS }), applyOpts);
    const sidecar = Buffer.from(await fs.readFile(sidecarPathFor(TNA))).toString('latin1');
    now += 600_000;
    fs.put(TNA, vpxWithScript(sidecar, 2048));
    const plan = await planImport(fs, { paths: [TNA], manifestDir: MANIFESTS });
    expect(byPath(plan.items, TNA)).toMatchObject({ action: 'repatch', cls: 'B', embeddedPatch: true });
    await applyImport(fs, plan, applyOpts);
    const fresh = Buffer.from(await fs.readFile(sidecarPathFor(TNA))).toString('latin1');
    expect(fresh.match(/Castcade_Init /g)).toHaveLength(1);
    expect(fresh.match(/Castcade_B_Scores : Exit Sub/g)).toHaveLength(1);
    expect(fresh.replace(/^Castcade_Guard .*$/m, '')).toBe(sidecar.replace(/^Castcade_Guard .*$/m, ''));
  });
});
