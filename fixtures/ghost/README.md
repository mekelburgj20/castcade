# fixtures/ghost/

`nudge-test.castrec`: the first 3.56 s (551 chunks: the HELLO, the KEYFRAME, 549 FRAMEs; 299,890 bytes) of a recording the
Castcade VPX fork made on the dev PC on 2026-11-16 (`Nudge Test and Calibration.vpx`, WORK I11.7): state bytes of a test
table, no ROM, no game of anyone's. Its HELLO has no features byte (a build from before the byte existed). The tests of
`companion/src/ghost/` read it (WORK A19.1). Made by `npx tsx companion/scripts/ghost-make-fixture.ts`, which copies the
source's chunks, message bytes untouched, through this repo's own `CastrecWriter` and stops under 300 KB.
