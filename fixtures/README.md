# fixtures/

**Status: first three fixtures recorded 2026-10-17 (Phase 0, `docs/phase-0-spike.md` §8): `nvram/mm_109c`, `nvram/tftc_400`,
`script/iron-maiden-lotb`; a fourth, `nvram/mb_106b/2026-10-23-1` (hook 0.3.0, three table loads, five games: the C7
live-mode gate), recorded 2026-10-23; a fifth, `nvram/mm_109c/2026-10-25-1` (hook 0.4.0 on real VPX, two games, the
first `engine` line), recorded 2026-10-25; two Stern SAM sessions, `nvram/acd_170h/2026-10-25-1` and
`nvram/twd_160h/2026-10-26-1` (every NVRAM byte journaled, B10), recorded 2026-10-25/26; one Gottlieb System 3 session,
`nvram/cueball/2026-11-01-1` (hook 0.4.1, one game; the ball byte is cleared 3.5 s before game over, the finding behind
"System 3 posts at close"), recorded 2026-11-01; two Stern SAM sessions of Spider-Man Vault Edition,
`nvram/smanve_101/2026-11-05-1` (three table loads) and `nvram/smanve_101/2026-11-21-1` (the owner's side of a two-player
match in which no ball end reached the match: C18, "Stern SAM ball ends" below), watched bytes only; and
`nvram/mtl_180h/2026-12-04-1` (Metallica, three games played unattended with every NVRAM byte journaled: the C18.2
ball ends), recorded 2026-12-04; and `nvram/smanve_101/2026-12-20-1` (Spider-Man Vault Edition's ROM played headless,
three games with an extra ball in each: C18.4; **not the hook's journal**, see its meta file), 2026-12-20.
Used by CI from Phase 2–3.** A fourth, hand-played MM session (2026-10-17, two games + one abandoned at
exit) is archived locally only, 18.7 MB gzipped is too large for git; see `docs/phase-0-spike.md` §8 "Owner's hands-on pass". Journals are written by the hook to
`%LOCALAPPDATA%\Castcade\journal\<table-id>.jsonl`; copy a session here under the names below. NVRAM journals are large
(the 0.1.0 hook writes every changed byte: 37 MB for two games of Medieval Madness) so they are stored **gzipped**
(`.jsonl.gz`, `gzip -9 -n`); the tailer reads both. Replay: `python vpx-hook/spike/tail-journal.py fixtures/nvram/mm_109c/2026-10-17-1.jsonl.gz`.

Recorded evidence the detector and the patcher are tested against: NVRAM journals written by the
in-VPX hook, script-event logs from originals, and (later) RetroArch memory-read traces. The
handoff design proposed a `rommaps/` folder of hand-written RAM maps; that is replaced by the
`tomlogic/pinmame-nvram-maps` corpus as a dependency, and by **these recordings** as the test input.
Nothing here is authored by hand except the expected-outcome sidecar files.

`nvram/congo_21/2026-11-30-1` (the owner's rig, four table loads) is the one with starts and no game (B28): the boot's and
the operator's menu's, beside five games played to the end and one VPinMAME crashed out of.

## Layout and naming

```
fixtures/
  nvram/<rom>/<yyyy-mm-dd>-<n>.jsonl[.gz]   journal lines from one VPX session on ROM <rom>
  nvram/<rom>/<yyyy-mm-dd>-<n>.meta.json      table file + hashes, VPX version, how it was played, expected outcome (prose)
  nvram/<rom>/<yyyy-mm-dd>-<n>.expected.json  ball ends, player-up changes, game over, final scores (machine-readable; Phase 3)
  script/<table-slug>/<yyyy-mm-dd>-<n>.jsonl  script-channel events from an original table
  arcade/<rom>/<yyyy-mm-dd>-<n>.jsonl         RetroArch memory-read traces (Phase 6)
  README.md
```

`<rom>` is the PinMAME ROM short name (`tftc_400`, `ij_l7`), never the table's display name.
`<n>` disambiguates several sessions on one day. The `.expected.json` is the oracle a CI run must
reproduce exactly.

## What a fixture must prove (Phase 3 gate)

100 ball ends across 5 tables, at least one an original, zero missed and zero false handoffs when
replayed through the detector in CI. Edge cases that need their own recording: ball save returning
the ball (no ball end), multiball draining to one ball (no ball end), tilt, extra ball (same
player stays up), a ball-1 restart, and the chaining guard with the bulk patch and a sidecar both
present.

## Rules

- **Never commit a ROM, a `.vpx` table file, a `.nv` file from someone else's machine, or a pairing
  token.** A journal is ours; a ROM or table is not.
- Record on the owner's rig or a consenting tester's, with the table and VPX version noted in a
  sibling `.meta.json`.
- Journals are append-only evidence; a bad recording is deleted and re-recorded, never edited.

## CI check

Two replays run on every push. `companion/src/witness/journal-detector.test.ts` (vitest, `npm test`) feeds each fixture
through the companion's own detector and asserts the same counts as below plus the final scores. The Python oracle stays:
`python fixtures/check.py` replays every `*.jsonl[.gz]` that has a sibling `.meta.json` through
`vpx-hook/spike/tail-journal.py --quiet-scores` and asserts, from `meta.games` (and
`meta.balls_per_game`, default 3): `game_start == games`, `game_end == games`,
`ball_end == balls_per_game * games`, balls seen ending `== [1 .. balls_per_game]`. Recipe A fixtures
are judged on the detector's `derived:*` counts, script recipes on the raw script events. One
`PASS`/`FAIL` line per fixture, exit 1 on any failure. `CASTCADE_NVRAM_DIR` is pointed at an empty
temp dir so no on-disk `.nv` is consulted. The `fixtures` job in `.github/workflows/ci.yml` runs it on
every push and pull request against pinned clones of the corpus and parser:

| Dependency | Env var | Pinned commit |
|---|---|---|
| `tomlogic/pinmame-nvram-maps` | `CASTCADE_MAPS` | `f0c422099f0b50b69bfdf6d071a6653a8b25a6fd` |
| `tomlogic/py-pinmame-nvmaps` | `CASTCADE_NVPARSER` | `00ea7847545c9edd84613db99c7dd54976ddf568` |

Locally, point both variables at the clones under `C:\code\repos\ArcAid\tmp\vpx-desktop-witness\`.
A meta with `"oracle": false` is skipped there (Stern SAM: the tailer has no rules for it) and judged by the vitest
replay alone. A new fixture needs only its `.meta.json` with `games` (and `recipe`) set; bump the pins here and in
`ci.yml` together.

## Stern SAM ball ends: from the balls-played audit (C18, C18.2, C18.4)

The maps put a Stern SAM machine's ball in play, player up and game over in CPU RAM, which `ChangedNVRAM` never
reports. Before C18.2 live mode followed SAM for its scores and its game end (`samEndCounter`) and derived **no ball
end**; a match on such a table took its turns by hand (Pass the turn). `nvram/smanve_101/2026-11-21-1` is the night that
showed it (match JTWURE, 2026-11-21): between the game's start and its end every journal line is player 1's score. A
pause in the score cannot stand in for a ball end: that game has four pauses of 11 s or longer for two ball changes.

**C18.2 reads them from the machine's balls-played audit.** A SAM audit record is 16 bytes: the value (u32,
little-endian), 0, the value again, and 0xFFFFFFFF minus the byte sum of those twelve (`samAuditValue`; the end-of-game
record has the same check word). The audits stand in a run of such records, and the eighth of the first run of three or
more is "balls played" (`samBallCounter`, `SAM_BALL_AUDIT_INDEX` 7). It goes up by one when a ball drains, before the
bonus is added and before the end-of-game record of the last ball:

| Recording | Run starts | Balls played | What it shows |
|---|---|---|---|
| `acd_170h/2026-10-25-1` (B10, by hand) | `0x2638` | `0x26A8` | 13 rises: 3, 3, 6 (2 players), 1 (game left) |
| `twd_160h/2026-10-26-1` (B10, by hand) | `0x2770` | `0x27E0` | 9 rises: 3, 6, 0 (game left on ball 1) |
| `mtl_180h/2026-12-04-1` (C18.1, unattended) | `0x2690` | `0x2700` | 12 rises: 3, 3, 6 in turn order P1 P2 P1 P2 P1 P2 |
| `smanve_101` (table-load snapshots only) | `0x23D0` | `0x2440` | read 0, 3, 6, 8 across four loads (the C18 candidate) |

The offset is found in the ROM's `.nv`, not in the map (no SAM map of the corpus has an `audits` block). The import
asks `TablesHost.samBallCounterFor` (map is SAM, then `<nvram>\<rom>.nv`), puts the record's 16 bytes on the watch list
and keeps the offset in the manifest (`samBallCounter`); recipe A is 0.3.3 for it. A table whose ROM had no `.nv` yet is
patched without it and re-made by the sidecar watch once the `.nv` exists (`checkSidecar`, kind `version`). The witness
promises ball ends on SAM only when the manifest names the audit and the patch VPX ran is 0.3.3 or later
(`samBallsJournaled`); the detector finds the audit itself in the hook-time snapshot (`JournalDetector.samBallAudit`)
and turns a rise of 1 to 4 with a game open into that many `ball_end`s, player and ball from the count and the player
count (`samBallEnds`).

**C18.4: a drain an extra ball answers is not a ball end.** The balls-played audit rises on every drain, the one before
"shoot again" included, and until 0.3.4 nothing told the two apart: in the match MDBKLE (2026-12-19, smanve_101) each
player's extra ball passed the turn. The record after it, index 8 (`samExtraBallCounter`: `0x2450` on smanve_101),
counts extra balls, and rises when one is awarded, with the ball that earned it still in play. The detector counts the
awards of the open game; while one is pending a drain is the same player's ball going on: no `ball_end`, the pending
count goes down by one and the ball numbering does not move, which is what the generic rule does on a machine whose
ball number is read (no ball end until the ball number or the player changes). Recipe A 0.3.4 puts that record's 16
bytes on the watch list after the 16 of balls played; a journal from an older patch never shows it move, so on it
every drain is a ball end as before (the witness's log line of the load says which). `extraBalls` stays null on the
ball ends that are reported.

| Evidence | Balls played | Extra balls | What it shows |
|---|---|---|---|
| `smanve_101/2026-12-20-1` (headless libpinmame; the truth is the ROM's own ball and player bytes) | 16 rises | 4 rises | each award in play, 83 to 254 s before the drain it answers; after those 4 drains the machine served the same ball again, after the 12 others it went on; a 2-player game with one each |
| the same driver, a second run (not kept) | 24 | 6 | the same, drain for drain |
| the owner's rig, smanve_101, table-load snapshots 2026-11-05 to 2026-12-19 | 3, 3, 2, 3, 6, 1, 8, 0, 1, 4 per sitting | 0 except +2 with the 8 and +1 with the 4 | it moves only in the sittings whose ball count is not whole games; the 4 is the match night |
| the owner's rig, twd_160h, 2026-10-26 | 7 | 1 | the same record on a second ROM |

In both headless runs the trough filled and the machine served again without ending the ball 12 times (the ball
saver, or a multiball still launching: the driver cannot tell them apart); neither audit moved.

Not recorded yet (WORK C18.3), and what to look for in a hand-played session with every byte journaled:

1. **The same in VPX, by hand.** The extra ball and the returned ball above were measured on the ROM alone (libpinmame,
   a scripted player). One game in VPX on a 0.3.4 patch with an extra ball earned shows the hook journaling the record
   (the owner's rig watches it from its first load on 0.2.63).
2. **An extra ball awarded after its ball has drained** (a replay score passed by the end-of-ball bonus, where the
   replay award is an extra ball). The drain was then already a ball end; the award stays pending and the next drain
   is swallowed, so no ball is lost to the match but the turn passes once too early. Not seen; not provoked.
3. **A tilt**, and a game left in the middle of a ball.
4. **Other SAM ROMs.** The index-7 rule holds on the four ROMs above, and index 8 moved with an extra ball on two of
   them; a ROM whose audit list is laid out otherwise would give no ball end, or a wrong one, until it is recorded.

The journal format does not change.
## What does not live here

- The maps corpus (a dependency, bundled by the companion), the detector code (`companion/match`),
  the hook (`vpx-hook/`).

## Read first

`vpx-hook/README.md` (journal format), ADR 0001 §2 and §5, and the Phase 0 and Phase 3 rows of the
phases table in `docs/design/arcaid-integration-gap-analysis.md`.

## `maps/` — vendored map subset for the companion tests

`fixtures/maps/` holds the `pinmame-nvram-maps` map files (plus their platform files, a cut-down
`index.json`, the ODbL/DbCL licences and a `VERSION` with the commit) that `companion/src/witness/maps.test.ts`
needs to decode the `mm_109c`, `tftc_400` and `mb_106b` journals above with the companion's own TypeScript interpreter.
The files are byte-identical to the pinned commit `f0c422099f0b50b69bfdf6d071a6653a8b25a6fd`; see
`fixtures/maps/README.md` for attribution. Ground truth for those tests (final scores, player count, ball,
game-over, high scores) was taken from the Python reference (`tail-journal.py` → `py-pinmame-nvmaps` at the
pinned commits) on 2026-10-18: MM `[1089510, 0, 0, 0]`, player_count 1, ball 3, game over; TFTC
`[2318430, 0, 0, 0]`, player_count/player/ball 0 (Data East clears them at game over), game over.
Journal deltas are `[index, new, old]`; the first delta of each fixture precedes the first `nvram_full`
and is skipped, exactly as the tailer does.

## `vps/` — vendored VPS index subset for the table-identity tests

`fixtures/vps/index.json` is a 13-game cut of the compact index that `companion/scripts/fetch-vps.ts` builds from
the Virtual Pinball Spreadsheet database (`VirtualPinballSpreadsheet/vps-db`, `db/vpsdb.json`, community-maintained
metadata about games and table files; pinned commit in `VERSION`). The companion fetches the full index at build time
(`npm run fetch-vps -w companion`, ~1.4 MB, gitignored under `companion/resources/vps`); only this subset is committed,
for `vps-index.test.ts` and `table-match.test.ts`. The vps-db repo declares no licence, so both the fixture and the
built index keep nothing but identifiers and attribution: game id/name/manufacturer/year/type, ROM ids, and per table
file id/authors/version/features/format/comment/updatedAt (no download URLs, images or descriptions). The subset holds
the owner's three acceptance games (Monster Bash, Medieval Madness, Tales from the Crypt), the five games that share the
`rollstob` ROM, two same-name pairs (Deadpool 2014/2018, Black Belt Zaccaria/Bally 1986), and one game without ROMs
(Sittin' Pretty). Regenerate with
`npm run fetch-vps -w companion -- --from <vpsdb.json> --out fixtures/vps --subset <the ids in the file>`.

## `nudge/`: a controller's accelerometer through a real game

`congo-two-balls.json.gz` is the owner's probe run of 2026-12-26 (`tools/nudge-probe/`, Congo): ball 1 nudged as usual,
ball 2 steered by holding the controller tilted. Raw XInput stick values and buttons with times from the game's start,
the ball end and score changes from the journal, and the nudge keys of the VPX ini. Read by `nudge.test.ts`.
