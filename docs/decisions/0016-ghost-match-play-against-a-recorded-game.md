# ADR 0016 — Ghost match: play against a recorded game

**Status:** Accepted (2026-12-12); nothing built or run yet (WORK A19), every claim about behaviour is unverified
**Owner rulings:** 2026-12-12: "I want to also be able to play a game and record this entire session. Then send this
session to another player to challenge me async - as if I was the second player. The key here is, I don't need to
actually be there. Everything else is the same when they are playing so when it's their turn, they play their ball and
when they drain, it shows the replayed session of my ball 'n' while they spectate in 3D, then back to their turn."
Choices the same day: the name is **Ghost match**; the package travels as **a file first, then through Arcaid**; a
package Arcaid carries lives in **a storage bucket**, not on the ArcAid server; the back-and-forth form is **Rally,
built right after the ghost match**.
**Builds on:** ADR 0011 (state streaming in the fork; its §7 says a recording replayed at its pace is a live player to
a watcher), ADR 0013 (the lobby), ADR 0002 (a match is a Throwdown, never a Challenge entity), ADR 0007.
**Design:** `docs/design/ghost-match.md`.

## Context

A match needs every player present. The fork already records a game (`CASTCADE_STREAM_RECORD`, WORK I11.7) and a fork
in role `match` already shows another player's table and puts its own game back
(`docs/design/state-stream-in-match.md`). What a recording lacks for a match, read in the code on 2026-12-12:

- The stream has no ball, turn or score marker, and a recording has one keyframe, at its start
  (castcade-vpx `src/castcade/CastcadeWire.h:189-202, 306-324`). Ball ends are the companion's
  (`companion/src/witness/journal-detector.ts:38-43`).
- ROM sound is never in the stream; the companion carries table sound itself (`companion/src/media/audio-helper.ts`).
- `HostMatch` wants two players (`companion/src/match/host.ts:1452`; protocol `min(2)` on `playerOrder`).
- A recording is 2 to 8 MB a minute (ADR 0011); ArcAid has no object storage, its largest upload is 16 MiB and its
  relay carries 256 KB messages from memory (`ArcAid/src/api/matchRelay.ts:37-59`).

## Decision

### 1. A ghost is a recorded participant in an ordinary match
The challenger hosts a lobby of one person; the recorded player joins it as a scripted member inside the challenger's
own companion (a `ClientMatch` on an in-memory link). The arbiter, the log, the grants, the turn lock and the result
are the match's own. Protocol 7 is unchanged: no other PC is in the lobby, so nobody needs to be told.

### 2. Order and reveal
The challenger plays first each round. The ghost's score for a ball appears only as that ball is replayed; its final
score is not shown before the end.

### 3. The recording is made by the companion, with no change to the fork
The companion watches its own fork's stream on loopback and writes it in the fork's `.castrec` format, taking a fresh
keyframe at each turn boundary the detector reports. With it: a score timeline, the table sound and, when the player
turns it on, their voice, as two audio tracks. One package file, `.castghost`.

### 4. The replay is the existing 3D watch
The challenger's companion serves the recorded turn on loopback and the fork is told `watch` and `play` as in any
match. A turn never sticks: when 3D cannot start or fails, the turn goes on as scoreboard, score and sound, and ends on
time. A replay can be skipped; it cannot be paused in the first version.

### 5. Sending
First as a file the players pass any way they like. Then through Arcaid: a challenge is a Throwdown (ADR 0002), the
package goes to a storage bucket through links ArcAid signs, and the ArcAid server never holds the bytes
(`docs/arcaid-side-changes.md` §28).

### 6. Ball-for-ball correspondence is not built; Rally is
A game cannot be resumed after VPX closes: a recording holds what the table looked like, not the ROM's memory, the
script's variables or the physics, VPX has no save state, and replaying inputs does not reproduce a game (ADR 0011
rejected determinism). **Rally** is the back-and-forth form: the challenger's game against the ghost is recorded too,
with their voice while watching, and goes back; the first player plays the next game against that ghost.

## Consequences

### Easier
A match with nobody online; a tester proves a table and build alone; every match engine rule (shoot again, turn lock,
result) applies unchanged; Rally, reactions and a whole-match replay fall out of recording a ghost match.

### Harder
A ghost replays only on the same Castcade VPX build and the same table parts, so it has a shelf life; the challenger's
own game is held frozen for the whole of a recorded ball, which is measured only for short watches; a player's voice
travels in a file (opt-in, removable before saving); a member that is not a real peer must be kept out of voice, video,
tunnels, host hand-over and the disconnect rules.

### Locked out
A ghost on stock VPX (it needs the fork, as any 3D watch does); pausing a replay in the first version.

## Alternatives rejected

- **A `mark` line in the fork that writes keyframes into its own recording:** a new fork build on every recorder's PC
  for what a second watcher connection already gives.
- **The ghost injected straight into `HostMatch.handle()`:** it would repeat the client's sequence numbers, signatures,
  log copy and log signing.
- **Resume a game from a recording or from replayed inputs:** not possible, decision 6.
- **The package through ArcAid's relay or onto its disk:** the relay is sized for control messages and lost at every
  deploy; the server's disk has filled before, and the hand-off list says no media on the ArcAid server.
- **A new Challenge entity in ArcAid:** ruled out by ADR 0002 and ArcAid ADR 0018.
