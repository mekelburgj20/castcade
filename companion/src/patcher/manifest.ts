/**
 * The import manifest (`docs/design/table-import-and-patching.md` §6): one JSON file per imported
 * table under the companion's manifest dir, pinning the original `.vpx` (sha256, size, mtime), the
 * script, the recipe and library versions and the rendered sidecar. `checkSidecar` compares a table
 * against it; `HELLO` (C4) will carry its hashes.
 */
import { isNotFound, type WitnessFs } from '../witness/fs.js';
import type { ScriptClass } from './classify.js';
import { isRecipe, type Recipe } from './render.js';

export interface ManifestVerification {
  at: string;
  result: 'ok' | 'failed';
  detail: string;
}

export interface Manifest {
  tableId: string;
  vpxPath: string;
  /** sha256 of the whole original `.vpx`; `null` when the import skipped hashing (`hashOriginals: false`). */
  vpxSha256: string | null;
  vpxSize: number;
  vpxMtimeMs: number;
  /** sha256 of the extracted script bytes. */
  scriptSha256: string;
  class: ScriptClass;
  /** The recipe the sidecar was rendered with (B/C/D since C1.1; older builds read only an `A` manifest). */
  recipe: Recipe;
  recipeVersion: string;
  libVersion: string;
  rom: string | null;
  sidecarPath: string;
  sidecarSha256: string;
  anchors: Record<string, string>;
  warnings: string[];
  /**
   * C11: of `warnings`, the ones that mean a game cannot be journaled whole (recipes B/C/D: no scores, no game start
   * or no game end anchor); absent on recipe A and in manifests written before C11. The witness names it when such a
   * table still posts at close.
   */
  partial?: string[];
  /**
   * C18.2, recipe A: the NVRAM offset of the Stern SAM balls-played audit the sidecar journals (its 16 bytes are on the
   * watch list, and from recipe 0.3.4, C18.4, the 16 of the extra-balls audit after it); null when the ROM is not SAM
   * or had no `.nv` to find it in. Absent in manifests written before C18.2.
   */
  samBallCounter?: number | null;
  /** ISO 8601. */
  renderedAt: string;
  /** The verification launch (§7); `null` until a table verifies on first play. */
  verified: ManifestVerification | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Structural check of a parsed manifest; a file that fails it is treated as absent. */
export function isManifest(v: unknown): v is Manifest {
  if (!isRecord(v)) return false;
  return (
    typeof v['tableId'] === 'string' &&
    typeof v['vpxPath'] === 'string' &&
    (typeof v['vpxSha256'] === 'string' || v['vpxSha256'] === null) &&
    typeof v['vpxSize'] === 'number' &&
    typeof v['vpxMtimeMs'] === 'number' &&
    typeof v['scriptSha256'] === 'string' &&
    typeof v['class'] === 'string' &&
    typeof v['recipe'] === 'string' &&
    isRecipe(v['recipe']) &&
    typeof v['recipeVersion'] === 'string' &&
    typeof v['libVersion'] === 'string' &&
    (typeof v['rom'] === 'string' || v['rom'] === null) &&
    typeof v['sidecarPath'] === 'string' &&
    typeof v['sidecarSha256'] === 'string' &&
    isRecord(v['anchors']) &&
    Array.isArray(v['warnings']) &&
    (v['partial'] === undefined || Array.isArray(v['partial'])) &&
    (v['samBallCounter'] === undefined || v['samBallCounter'] === null || typeof v['samBallCounter'] === 'number') &&
    typeof v['renderedAt'] === 'string' &&
    (v['verified'] === null || isRecord(v['verified']))
  );
}

/** The manifest at `path`, or `null` when it is missing or not a manifest. */
export async function readManifest(fs: WitnessFs, path: string): Promise<Manifest | null> {
  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(path);
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeManifest(fs: WitnessFs, path: string, manifest: Manifest): Promise<void> {
  await fs.writeFile(path, JSON.stringify(manifest, null, 2) + '\n');
}
