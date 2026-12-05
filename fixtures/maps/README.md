# fixtures/maps/

A **subset** of the [Pinball Memory Maps](https://github.com/tomlogic/pinmame-nvram-maps) corpus
(formerly `pinmame-nvram-maps`) by Tom Collins, vendored so the companion's witness tests run with
nothing outside this repository: only the maps and platform files the recorded journals in
`fixtures/nvram/` need, plus the family maps the detector and `liveSupport` tests decode synthetic bytes with.

- Source: `https://github.com/tomlogic/pinmame-nvram-maps`
- Commit: `f0c422099f0b50b69bfdf6d071a6653a8b25a6fd` (the pin in `.github/workflows/ci.yml`; also in `VERSION`)
- Files are byte-identical to that commit except `index.json` and `romnames.json`, which are cut down to the ROMs below
  (`romnames.json` is what the companion falls back to for a table name when VPX gave it none).

| ROMs | Map | Platform |
|---|---|---|
| `mb_106`, `mb_106b` | `maps/williams/wpc/mb_106.map.json` | `platforms/williams-wpc-12K.json` |
| `mm_109`, `mm_109b`, `mm_109c` | `maps/williams/wpc/mm_109.map.json` | `platforms/williams-wpc-12K.json` |
| `tftc_104` … `tftc_400` | `maps/dataeast/version3/tftc_400.map.json` | `platforms/dataeast.json` |
| `acd_170h` | `maps/stern/sam/acd_170h.map.json` | `platforms/stern-sam.json` |
| `twd_160h` | `maps/stern/sam/twd_160h.map.json` | `platforms/stern-sam.json` |
| `smanve_100`, `smanve_101`, `smanve_101c` | `maps/stern/sam/smanve_101.map.json` (C18: the match night with no ball end) | `platforms/stern-sam.json` |
| `mtl_180h` | `maps/stern/sam/mtl_180h.map.json` (C18.2: ball ends from the balls-played audit, the unattended recording of 2026-12-04) | `platforms/stern-sam.json` |
| `afm_113`, `afm_113b` | `maps/williams/wpc/afm_113.map.json` (has an `adjustments` block; used by `adjustments.test.ts` with synthetic bytes, no recording) | `platforms/williams-wpc-12K.json` |
| `eballd14`, `eballdld`, `eballdlx` | `maps/bally/as-2518-35/eballdlx.map.json` (B10.2 Bally detector, synthetic bytes, no recording yet) | `platforms/bally-35-8K.json` |
| the 13 Stern M100 ROMs (`stars`, `stingray`, `trident`, …) | `maps/stern/m100/generic.map.json` (B10.2, synthetic bytes) | `platforms/stern-m100.json` |
| `freddy`, `freddy4` · `cueball`, `cueball1`–`3` · `teedoff`, `teedoff1`, `teedoff3` | `maps/gottlieb/system3/{freddy,cueball,teedoff}.map.json` (the System 3 ball-nibble mask, synthetic bytes) | `platforms/gottlieb-system3.json` |
| `dvlrider` · the 30 System 80 ROMs of `generic` (`spirit`, …) · the 9 M200 ROMs of `m200-7digit-A` (`cheetah`, …) | `maps/zaccaria/gen2/dvlrider.map.json` · `maps/gottlieb/system80a/generic.map.json` · `maps/stern/m200/m200-7digit-A.map.json` (`liveSupport` negatives, B10.3) | `platforms/zaccaria-gen2.json` · `platforms/gottlieb-system80-1prom.json` · `platforms/stern-m200.json` |
| the 5 Congo ROMs (`congo_21`, …) · the 3 Johnny Mnemonic ROMs (`jm_12r`, …) · the 9 Who Dunnit ROMs (`wd_12`, …) | `maps/williams/wpc/{congo_21,jm_12r,wd_12}.map.json` (B26.4: the audit that counts Midnight Madness, and Johnny Mnemonic's adjustment that enables it; `midnight.test.ts`, synthetic bytes) | `platforms/williams-wpc-12K.json` |
| the 13 Theatre of Magic ROMs (`tom_13`, …) · `fh_l9`, `fh_l9b`, `fh_d9`, `fh_d9b` | `maps/williams/wpc/tom_13.map.json` · `maps/williams/wpc/fh_l9.map.json` (B26.4 negatives: Theatre of Magic's "Midnight" and FunHouse's "MIDNIGHT GAMES" audits count the machine's own in-game clock and must not be taken for Midnight Madness) | `platforms/williams-wpc-12K.json` · `platforms/williams-wpc-8K.json` |

## Licence and attribution

The map files are made available under the
[Open Database License (ODbL) v1.0](http://opendatacommons.org/licenses/odbl/1.0/) (`LICENSE-ODbL.md`);
rights in their individual contents are licensed under the
[Database Contents License (DbCL) v1.0](http://opendatacommons.org/licenses/dbcl/1.0/) (`LICENSE-DbCL`).

*This program makes use of content from the Pinball Memory Maps project
(https://github.com/tomlogic/pinmame-nvram-maps).*

The full corpus the shipped companion bundles is **not** committed: `npm run fetch-maps -w companion`
fetches the pinned commit into `companion/resources/maps/` (gitignored) and writes the same `VERSION`
file, which the app reports as `mapsVersion` and shows with this attribution in About.

Do not edit the vendored files; to move the pin, re-run the vendoring from the new commit and update
`VERSION`, this README, `fixtures/README.md` and `ci.yml` together.
