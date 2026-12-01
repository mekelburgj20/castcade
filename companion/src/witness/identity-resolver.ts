/**
 * Composes the three identity modules into a `TableIdentity` for one session (F1 of
 * `docs/design/fairness-and-table-identity.md`).
 *
 * Two phases, because the evidence arrives at two moments: at LAUNCH the companion knows the file
 * (from `-Play`, or found under the tables folder from the editor title) and reads its TableInfo,
 * which names the game by table name / manufacturer / year and the table by author / version; at
 * CAPTURE it also knows the ROM, which pins the game more reliably than any name. The second phase
 * only ever upgrades: a ROM hit replaces a name-based game, never the other way round.
 *
 * The player's one-time confirmation ("this file is VPS table X") wins over the matcher whenever the
 * confirmed table belongs to the resolved game. The whole-file hash is computed in the background
 * after the cheap facts and filled in when it lands; identity never delays a post.
 */
import type { WitnessFs } from './fs.js';
import type { IdentityStore } from './identity-store.js';
import type { GameMatch, MatchConfidence, TableIdentity, TableMatch, VpsGameEntry, VpsIndex, VpsTableEntry, VpxFileFacts } from './identity-types.js';
import { matchGame, matchTable, matchTiedGames } from './table-match.js';
import { tableLabel } from './vps-index.js';
import { readVpxFacts, sha256File } from './vpx-file.js';
import { readPlayfieldFingerprint } from './playfield-fingerprint.js';

export interface IdentityResolverDeps {
  fs: WitnessFs;
  index: VpsIndex;
  store: IdentityStore;
  now: () => number;
  log?: (line: string) => void;
}

export interface IdentityResolver {
  /** Phase 1: what the file (or, failing that, the file name) says. Never throws. */
  fromFile(filePath: string | null, fileName: string | null): Promise<TableIdentity>;
  /** Phase 2: upgrade the game (and re-match the table) with the ROM seen at capture. Never throws. */
  withRom(identity: TableIdentity, rom: string | null, romName: string | null): Promise<TableIdentity>;
  /** Compute the whole-file SHA-256 and the playfield fingerprint (cached by path/size/mtime). Resolves to the identity with both set. */
  hash(identity: TableIdentity): Promise<TableIdentity>;
  /** Re-apply the stored confirmation for the identity's file (after `confirmTable`). */
  applyConfirmation(identity: TableIdentity): TableIdentity;
}

const EMPTY: Omit<TableIdentity, 'filePath'> = {
  vpsGame: null,
  gameConfidence: 'none',
  gameSource: 'none',
  vpsTable: null,
  tableConfidence: 'none',
  confirmed: false,
  tableChoices: [],
  sha256: null,
  fingerprint: null,
  saveRev: null,
  tableInfo: null,
  physics: null,
  notes: [],
};

function gameRef(g: VpsGameEntry) {
  return { id: g.id, name: g.name, manufacturer: g.manufacturer, year: g.year };
}

function tableRef(t: VpsTableEntry) {
  return { id: t.id, label: tableLabel(t) };
}

/** A picker choice while several games share the name: the label says which game, the ref carries it. */
function tiedTableRef(g: VpsGameEntry, t: VpsTableEntry) {
  const made = [g.manufacturer, g.year].filter(Boolean).join(' ');
  return { id: t.id, label: `${g.name}${made ? ` (${made})` : ''}: ${tableLabel(t)}`, game: gameRef(g) };
}

const RANK: Record<MatchConfidence, number> = { none: 0, ambiguous: 1, likely: 2, exact: 3 };

export function createIdentityResolver(deps: IdentityResolverDeps): IdentityResolver {
  const { fs, index, store } = deps;
  const log = deps.log ?? (() => {});
  /** Facts keyed by the store key, kept in memory for the hash step (the store caches them on disk too). */
  const facts = new Map<string, { key: string; facts: VpxFileFacts }>();

  const applyGame = (identity: TableIdentity, match: GameMatch, fileName: string | null): TableIdentity => {
    const next: TableIdentity = { ...identity, notes: [...identity.notes] };
    if (!match.game) {
      return match.candidates.length > 1 ? applyTie(next, match, fileName) : next;
    }
    const changed = next.vpsGame?.id !== match.game.id;
    next.vpsGame = gameRef(match.game);
    next.gameConfidence = match.confidence;
    next.gameSource = match.source;
    // Choices left from a tie name other games' tables: the game is settled now, so they are replaced.
    if (changed || next.tableChoices.length === 0 || next.tableChoices.some((t) => t.game)) {
      const tm: TableMatch = matchTable(match.game, { fileName, tableInfo: next.tableInfo });
      next.tableChoices = tm.candidates.map((c) => tableRef(c.table));
      next.vpsTable = tm.table ? tableRef(tm.table) : null;
      next.tableConfidence = tm.confidence;
      next.confirmed = false;
      if (tm.table && tm.candidates[0]?.reasons.length) next.notes.push(`table matched on ${tm.candidates[0].reasons.join(', ')}`);
      if (tm.confidence === 'ambiguous') next.notes.push('several VPS tables fit; please confirm which one in Status');
    }
    return applyConfirmation(next);
  };

  /**
   * Several games share the name and nothing about the game tells them apart. Their tables may (the
   * author the file names); otherwise the player picks one of them once, which also picks the game.
   */
  const applyTie = (identity: TableIdentity, match: GameMatch, fileName: string | null): TableIdentity => {
    const evidence = { fileName, tableInfo: identity.tableInfo };
    const tied = matchTiedGames(match.candidates, evidence);
    const next: TableIdentity = {
      ...identity,
      gameConfidence: 'ambiguous',
      gameSource: match.source,
      tableChoices: tied.choices.map((c) => tiedTableRef(c.game, c.candidate.table)),
      tableConfidence: tied.choices.length > 0 ? 'ambiguous' : 'none',
    };
    if (tied.game) {
      const tm = matchTable(tied.game, evidence);
      next.vpsGame = gameRef(tied.game);
      next.gameConfidence = 'likely';
      next.vpsTable = tm.table ? tableRef(tm.table) : null;
      // The table cannot be surer than the game it belongs to.
      next.tableConfidence = tm.confidence === 'exact' ? 'likely' : tm.confidence;
      next.notes.push(`${match.candidates.length} VPS games share this name; picked on ${tied.choices[0]?.candidate.reasons.join(', ')}`);
    } else {
      next.notes.push(`${match.candidates.length} VPS games could match; not guessing${tied.choices.length > 0 ? ', please pick the table in Status' : ''}`);
    }
    return applyConfirmation(next);
  };

  const applyConfirmation = (identity: TableIdentity): TableIdentity => {
    if (!identity.filePath) return identity;
    const c = store.confirmation(identity.filePath);
    if (!c || !c.vpsTableId) {
      if (identity.confirmed && identity.tableChoices.some((t) => t.game)) {
        // The pick had settled which game it is too, so both are open again.
        return { ...identity, confirmed: false, vpsGame: null, gameConfidence: 'ambiguous', vpsTable: null, tableConfidence: 'ambiguous' };
      }
      if (identity.confirmed) {
        // The confirmation was forgotten: fall back to the matcher's own answer.
        return { ...identity, confirmed: false, vpsTable: identity.tableChoices[0] ?? null, tableConfidence: identity.tableChoices.length === 1 ? 'exact' : identity.tableChoices.length > 1 ? 'ambiguous' : 'none' };
      }
      return identity;
    }
    const chosen = identity.tableChoices.find((t) => t.id === c.vpsTableId);
    if (!chosen) return identity; // confirmed for a different game than the one resolved now
    const game = chosen.game ? { vpsGame: chosen.game, gameConfidence: 'exact' as const } : {};
    return { ...identity, ...game, vpsTable: chosen, tableConfidence: 'exact', confirmed: true };
  };

  return {
    async fromFile(filePath, fileName) {
      let identity: TableIdentity = { ...EMPTY, filePath, notes: [] };
      if (filePath) {
        try {
          const st = await fs.stat(filePath);
          const key = store.key(filePath, st.size, st.mtimeMs);
          const cached = store.facts(key);
          let f: VpxFileFacts;
          if (cached) {
            f = { path: filePath, size: st.size, mtimeMs: st.mtimeMs, fileVersion: cached.fileVersion, tableInfo: cached.tableInfo, physics: cached.physics, scriptBytes: cached.scriptBytes };
            identity.sha256 = cached.sha256;
            identity.fingerprint = cached.fingerprint ?? null;
          } else {
            f = await readVpxFacts(fs, filePath);
            await store.setFacts(key, { fileVersion: f.fileVersion, tableInfo: f.tableInfo, physics: f.physics, scriptBytes: f.scriptBytes, sha256: null, computedAt: new Date(deps.now()).toISOString() });
          }
          facts.set(filePath, { key, facts: f });
          identity.tableInfo = f.tableInfo;
          identity.physics = f.physics;
          identity.saveRev = f.tableInfo.saveRev;
          identity.notes.push(`table info read from the file${cached ? ' (cached)' : ''}`);
        } catch (err) {
          identity.notes.push(`could not read the table file: ${err instanceof Error ? err.message : String(err)}`);
          log(`identity: ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        identity.notes.push('table file not found; identity from the name only');
      }
      try {
        const gm = await matchGame(index, { rom: null, romName: null, fileName, tableInfo: identity.tableInfo });
        identity = applyGame(identity, gm, fileName);
      } catch (err) {
        identity.notes.push(`VPS index unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
      return identity;
    },

    async withRom(identity, rom, romName) {
      if (!rom) return identity;
      try {
        const fileName = identity.filePath ? identity.filePath.replace(/^.*[\\/]/, '').replace(/\.vpx$/i, '') : null;
        const gm = await matchGame(index, { rom, romName, fileName, tableInfo: identity.tableInfo });
        if (!gm.game) return identity;
        const better = RANK[gm.confidence] > RANK[identity.gameConfidence] || gm.source === 'rom';
        if (!better && identity.vpsGame) return identity;
        const next = applyGame(identity, gm, fileName);
        next.notes.push(`game pinned by ROM ${rom}`);
        return next;
      } catch (err) {
        return { ...identity, notes: [...identity.notes, `ROM lookup failed: ${err instanceof Error ? err.message : String(err)}`] };
      }
    },

    async hash(identity) {
      if (!identity.filePath || (identity.sha256 && identity.fingerprint)) return identity;
      const known = facts.get(identity.filePath);
      let next = identity;
      if (!next.sha256) {
        try {
          const sha256 = await sha256File(fs, identity.filePath);
          if (known) await store.setSha256(known.key, sha256);
          next = { ...next, sha256 };
        } catch (err) {
          next = { ...next, notes: [...next.notes, `hash failed: ${err instanceof Error ? err.message : String(err)}`] };
        }
      }
      if (!next.fingerprint) {
        try {
          const fp = await readPlayfieldFingerprint(fs, identity.filePath);
          if (known) await store.setFingerprint(known.key, fp.id);
          next = { ...next, fingerprint: fp.id, notes: [...next.notes, `playfield fingerprint ${fp.id.slice(0, 16)}… over ${Object.values(fp.counts).reduce((a, b) => a + b, 0)} collidable items`] };
        } catch (err) {
          next = { ...next, notes: [...next.notes, `playfield fingerprint failed: ${err instanceof Error ? err.message : String(err)}`] };
        }
      }
      return next;
    },

    applyConfirmation,
  };
}
