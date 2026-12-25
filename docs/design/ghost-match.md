# Ghost match: play against a recorded game

**Ruling:** ADR 0016 (2026-12-12). **Tracker:** WORK A19 (engine, package, UI), F44 (ArcAid).
**Status:** design; nothing here has run. Every statement about the fork is from reading
`C:\code\repos\castcade-vpx` at `castcade/i11-4-17-watch-start` (3adc312e) on 2026-12-12; line numbers are that
branch's. "Unverified" marks what only a run can settle (§10).

Player A plays a game alone while it is recorded. Player B later plays a match in which A is a recorded member, the
**ghost**: B plays a ball; then B's own VPX shows A's recorded ball in 3D, with A's table sound and voice; then B plays
again, to a result. A is not online.

## 1. What a recording is, and is not

The state stream is what a table looked like: ball positions, moving parts, and the property puts and calls the script
made (lights, reels, a script-drawn DMD). It is not the game. So:

- **No ball, turn or score is in it.** Messages are HELLO, KEYFRAME, FRAME, BYE only (`CastcadeWire.h:189-202`). Ball
  ends and scores come from the companion's detector (`companion/src/witness/journal-detector.ts:38-43`).
- **No ROM sound is in it**, and no external VPinMAME DMD window, backglass or PuP.
- **A game cannot be resumed from it** (ADR 0016 decision 6).
- **It replays only on the same table parts** (part count + name hash, checked in the HELLO) **and, by our own rule,
  the same Castcade VPX build**: the physics state blob carries no version that a reader could branch on.

## 2. The stream, as the companion must speak it

All integers little endian. `varu` = unsigned LEB128 (7 bits a byte, at most 5 bytes). `blob` = `varu n` + n bytes;
`str` = a blob of UTF-8 (`CastcadeWire.h:31-61`).

**Framing** (`CastcadeWire.h:189-202`): `u32 length` (of everything after this field), `u8 type`, `u8 flags`, payload.
`flags` bit 0: the payload is `u32 raw length` + a raw deflate stream (no zlib header; `node:zlib` `inflateRawSync`).
The fork deflates payloads of 512 bytes or more when that is smaller. The fork closes a connection on any of five
things (`CastcadeWire.cpp:857-893`): a length under 2 or above 64 MiB, a flag bit other than bit 0, a deflated payload
under 4 bytes, a raw length above 64 MiB, an inflate that does not yield exactly the raw length.
Types: `HELLO 1`, `KEYFRAME 2`, `FRAME 3`, `BYE 4`.

**HELLO payload** (`CastcadeStream.cpp:1667-1681`): `"CCST"`, `u16 version` (1), `u8 role` (1 play, 2 watch),
`u32 partCount`, `u64 hash`, `str tableFile`, `str build`, `u8 features` (a player sends 1 = its frames carry its
physics clock; a watcher sends 0; the byte may be absent from an old build). A player accepts a watcher whose version,
role, part count and hash match (`CheckHello`, 1705-1725); table name and build are not compared. The table name in
a HELLO is the file name in the PC's ANSI code page, written raw (984, 1675); only the `.castrec` header holds it as
UTF-8 (2027).

**FRAME and KEYFRAME payloads** (1631-1665) both begin `u64 stamp` (microseconds on the player's physics clock),
`u32 seq`. One `seq` counter serves the whole session (every connection sees the same numbers); a watcher never
checks it. A KEYFRAME carries the `seq` of the last FRAME already sent: it is built in `PlayService` (1765) before the
tick's `EmitFrame` increments the counter and builds the FRAME (1950-1951), so the first FRAME on a new connection is
the KEYFRAME's `seq` + 1. (The fork's own file recorder renumbers with a counter of its own, 1970 and 2053: a
fork-written `.castrec` has KEYFRAME 0 and FRAMEs 1, 2, 3…)

**Order on a connection.** Both ends send HELLO. The player answers a valid watcher HELLO with one KEYFRAME built at
that moment, then every FRAME (1750-1774). After its HELLO a watcher sends nothing but BYE. A watcher takes a KEYFRAME
at any time (it resets and rebuilds: `ApplyKeyframe`, 2255-2272) but **drops the connection on a second HELLO**
(2414-2418). A watcher places frames by their stamps against a clock offset it measures from arrivals
(`CastcadeTimeline.h:490-496`): only the relative pace matters, and a frame sent early is not shown early.

**The control line** between a fork in role `match` and its companion (`docs/design/state-stream-in-match.md` §3):
`hello 1 <build> <partCount> <hash16> <streamPort>` gives the same part count and hash as the HELLO (3108-3109), and
the loopback port the fork's player side listens on.

**The fork's `.castrec` file** (`CastcadeWire.h:306-324`), which the companion writes and reads unchanged:

```
 0  8 bytes  "CCSTREC" 0x1A              24  u64  duration, usec (0 until closed)
 8  u16      file format version (1)     32  u32  chunk count (0 until closed)
10  u16      header size                 36  u32  table part count
12  u16      stream protocol version     40  u64  table hash
14  u16      reserved, 0                 48  u16 n + table file name; u16 n + build string
16  u64      start, FILETIME UTC
chunks: u64 usec since the first chunk, u32 n, n bytes = one framed message
```

A reader scans chunks and stops at the first incomplete one.

## 3. Recording (A's PC)

**3.1 Session.** A recording session is a lobby of one person. It already brings the panel page (the mic), the fork's
control server and the fork started in role `match`; a table start the lobby refuses for want of a second player
settles as the player's own game with the table unlocked (`companion/src/match/controller.ts:3366-3424`).

**3.2 The recorder is a watcher of the player's own fork.** No fork change.

- It connects to `127.0.0.1:<streamPort>` and sends a watcher HELLO (version 1, role 2, the part count and hash of the
  control `hello`, the table's file name, a build string naming the companion, features 0).
- It writes the player's HELLO, the KEYFRAME and every FRAME into one `.castrec` per game. **BYE is never stored.**
- **Chunk times come from each message's own stamp** (the first u64 of the payload, inflated when flag bit 0 is set),
  as `stamp − the first KEYFRAME's stamp`, not from when Node read the socket; the HELLO has no stamp and is written
  with that KEYFRAME, at 0. Every stamp is the fork's one physics clock (`PhysicsStamp`, `CastcadeStream.cpp:1933-1941`).
  The fork's working tree clamps it so it never goes back (`PlayStamp::Stamp`, `CastcadeTimeline.h:85-100`), but no
  build in the field has that yet: on df9d3bd, 9e78aef and the hand-off build a KEYFRAME and the FRAME of the same
  tick can be stamped 1 µs apart the wrong way (1 to 5 joins in 13). The recorder writes such a FRAME at the
  KEYFRAME's time and counts it (`timesHeld`), so a turn's `startUs` is always exactly its KEYFRAME's chunk time. A player whose
  HELLO lacks the features bit (a fork older than the physics stamps) is recorded on arrival times instead, and the
  result says so (`usedArrivalTime`).
- **The recorder is started close to the game's start**, not at table load: turn 0 holds everything from the
  recorder's first KEYFRAME on, so an early start would put the attract mode into the ghost's first ball. The score
  timelines are placed on the stream through the wall clock of the first chunk, so the turn tracker runs on the real
  clock.
- **At each turn boundary** it opens a second connection, reads its HELLO (discarded) and KEYFRAME, notes the
  KEYFRAME's `seq` = S, keeps FRAMEs from the old connection with `seq ≤ S` (the new connection's first FRAME is
  S + 1, §2), then closes the old one. The file then holds `HELLO, KEYFRAME₀, FRAMEs…, KEYFRAME₁, FRAMEs…`: one
  HELLO, a keyframe at the start of every turn, no gap.
  Read in the code, not yet run against a real fork (§10).
- The socket is read in a worker thread (pattern: `companion/src/witness/journal-pipe.ts:194`,
  `journal-pipe-worker.ts`), because the fork drops a peer that is 8 MiB behind and a file write must never wait on
  the main thread.
- The player-side fork builds frames only when a watcher or a recorder exists, so a recorded solo game pays a
  per-frame capture cost a plain solo game does not. The fork's own recorder measured 22 to 42 µs a frame (WORK I11.7).

**3.3 Turns.** A pure tracker turns detector events into `turnBegan`, `ballEnded {finalScore, shootAgain}` and
`gameEnded`, with the match's own settle rule (a ball end waits for the next `current_scores` or 2 s:
`controller.ts:478, 1457-1495`). A turn is one grant: a ball that ends with shoot-again is followed by another turn
with the same ball number. The tracker also keeps the **score timeline**: `[ms since the turn began, score]` for each
`current_scores` of the turn.

The recorder has one input interface, `TurnSource` (§7), with two drivers: **solo** (detector events, version 1) and
**match** (the controller's own grant and ball end, for Rally, A19.9). A turn that began and got no ball end before
the game ended is not part of the game: the recorder drops it.

Version 1 records a one-player game on a table whose ball ends are read (`WitnessStatus.ballEnds`). A game with more
than one player, or a table whose ball ends are not read, is refused in plain words before the recording starts.

**3.4 Sound.** Two tracks, recorded in the panel page (`companion/src/media/panel-page.ts`) in its existing 48 kHz
audio context, each into its own record-only `MediaStreamAudioDestinationNode`:

- **Table** (96 kbit/s, stereo): fed by the table-sound worklet. The audio helper's tap is on only while this rig is
  up in a match (`media/table-audio-policy.ts`), so `tableAudioPlan` has a `recording` input (`recordMine` in the
  plan, `tapWanted`) that holds the tap on for the whole recording. The tap is a passive loopback: nothing the player
  hears is muted or changed. In a lobby of one the page had a microphone and no table track (the worklet was made
  per connection, and frames were dropped unless sent to a peer): a take starts the worklet itself, and the frames
  pass while a recording runs (`TableAudioFlags.record`).
- **Voice** (32 kbit/s, mono): fed by a source on the mic track, re-attached in `openMic` (the track is replaced on a
  device change). Off unless the player ticks "Record my voice too" (remembered, `ghostRecordVoice` in
  `media-settings.ts`); the mark "Recording your voice" while it runs; a muted microphone records silence; "Save
  without my voice…" leaves it out of the package. The voice files exist only in the pending folder and in a package
  saved with them.

Each is a `MediaRecorder` (`audio/webm;codecs=opus`, a piece a second, written to disk as it arrives). Support is
asked with `MediaRecorder.isTypeSupported` at page load and logged once; `--smoke` asks the same of a hidden page
and prints `ghost-sound ok|FAILED|unknown` (not yet run in the packaged Electron 44). A PC that cannot record makes
the ghost without sound and says so on the card; a sound failure never fails a ghost.

**One file per turn and track** (`table-01.webm`, `voice-01.webm`, …): `ghost-host.ts` starts a take with the
recording and a new one at every turn boundary (the page stops the take before in the same step), so no file is
ever sought into and no drift builds up over a game. The page reports, for each track of a take, the wall-clock time
its recorder started; the recorder reports the wall-clock time of the first stream chunk; the manifest stores, per
turn, the difference to the turn's KEYFRAME (§4). The files of a turn that began and got no ball end are deleted with
the turn. About 0.96 MB a minute with the voice, 0.72 MB without.

## 4. The package (`.castghost`)

A ustar archive, members stored as they are (the stream's large messages are already deflated; Opus is compressed).
The tar header code of `companion/src/witness/log-bundle.ts` is reused; a streaming writer and a reader are new
(`log-bundle.ts` builds in memory and has no reader). No new dependency.

Members, in this order: `manifest.json`, `game.castrec`, then for each turn that has them `table-NN.webm` and
`voice-NN.webm` (NN is the turn's number from 01; both optional, turn by turn).

`manifest.json`:

```jsonc
{
  "format": 1,
  "ghostId": "<uuid>",
  "recordedAt": "<ISO 8601 UTC>",
  "player": { "displayName": "…", "publicKey": "<base64, the match key>" },
  "table": {
    "title": "…", "fileName": "….vpx", "fileHash": "<launch/table-hash.ts>",
    "vpsGame": "…|null", "rom": "…|null",
    "stream": { "protocol": 1, "partCount": 1175, "hash": "<16 hex>", "build": "<fork build string>" }
  },
  "ballsPerGame": 3,
  "turns": [
    { "ballNumber": 1, "shootAgain": false, "finalScore": 1234560,
      "startUs": 0, "endUs": 93500000,          // chunk times in game.castrec; startUs is the turn's KEYFRAME
      "scores": [[0, 0], [4210, 10000]] }       // [ms since startUs, score]
  ],
  "finalScore": 9876540,
  "audio": {                                    // a list per track, as long as "turns"; null: that turn is silent
    "table": [{ "file": "table-01.webm", "offsetMs": -40 }, null],
    "voice": [{ "file": "voice-01.webm", "offsetMs": -37 }, null]   // the key is absent when the track was not recorded
  },
  "witness": { "scoreRef": "…|null" },
  "members": { "game.castrec": { "bytes": 0, "sha256": "…" } },
  "signature": "<signCanonical over the manifest without this field>"
}
```

`offsetMs` is the wall-clock time the file's recorder started minus the wall-clock time of the turn's KEYFRAME (the
stream's first chunk on the wall clock plus `startUs / 1000`); negative: the sound began first (`ghostOffsetMs`,
`media/ghost-sound.ts`). The format number stays 1. The reader refuses a list that is not as long as `turns`, an
entry whose file is not the turn's own name, a file named and not listed, and a sound file listed that no turn
plays; more than 200 turns is refused.
The signature (`match/keys.ts` `signCanonical`) proves the manifest and the member hashes were made by the holder of
`player.publicKey`. It does not prove who that is: B has no trust anchor for A's key until ArcAid holds device keys
(`docs/arcaid-side-changes.md` §5-6).

## 5. Playing against a ghost (B's PC)

**5.1 Preflight**, in plain words. Refused when the file is opened: a package that does not verify (hashes,
signature), a recording with no game, a stream protocol version this companion does not speak. The lobby is opened
with the manifest's balls per game, so that cannot differ. What makes the 3D view impossible is **a warning passed
with one press** ("Play anyway"), never a refusal (ADR 0007): B's fork has not said `hello` (plain VPX, 3D watch off),
its part count or hash is not the manifest's, its build string is not the manifest's. The ghost takes its place in
the lobby only once the check holds or the warning was passed, so no match starts before it was seen; a match passed
that way is played in the radio view (§5.4).

**5.2 The ghost is a member.** A scripted `ClientMatch` (`companion/src/match/client.ts`), modelled on `fakeclient`'s
`FakePlayer` (`fakeclient/src/lib.ts:98-501`), on a `MemoryBus` link (`match/transport.ts:259`) whose host end is one
more part of the host's `CompositeTransport` (`match/transport-relay.ts:1373`; built in `main/match-host.ts` near 3475
and 4036). It joins B's lobby with stance play, B's own table pick and its own key pair and player id. B is first in
the order of play. Protocol 7 is unchanged.

On its TURN_GRANT the ghost asks the replay to start turn *i* (its own turn counter, not the ball number), sends STATE
along the turn's score timeline on the replay's clock, and when the replay reports the turn's end sends BALL_END with
the recorded `finalScore` and `shootAgain`; after its last turn, GAME_OVER. It signs LOG_SIGN as any client does.

**5.3 What a member that is not a peer must not cause** (each is an edit, §8):

1. No video or tunnel connection to it: `mediaPeersOf` (`main/match-host.ts`) leaves out the ids in `LocalMembers`
   (`ghost/local-members.ts`; `MatchHost.setLocalMembers`, called before the ghost joins). **Voice is opened elsewhere**,
   by `MatchController.syncVoice` (`match/controller.ts:2393-2409`): the media adapter the controller is given must
   ignore `addPeer` / `removePeer` for a local member (A19.6's wiring).
2. No 45 s first-start wait for its 3D connection: `Stream3dHost.setLocalPeer(id, {port, caps})` gives the machine its
   caps and keeps giving them, because `Stream3d.setPeers` drops the caps of ids not listed and `reset()` clears them
   (`match/stream3d.ts:463, 547`). The machine's `decide()` compares the table identity only; the same-build rule
   lives in the preflight alone.
3. No 20-minute ball-end pause in a long recorded ball: `ghostLobbyOptions(turns)` gives a `ballEndTimeoutMs` above
   the longest recorded turn. `HostMatch` reads it once, in its constructor (`host.ts:701`): **the lobby must be opened
   for the ghost**; a lobby that already exists cannot take one.
4. Never a host hand-over target (`transferHost` throws in a lobby, `host.ts:1877`); never AWAY (its link cannot drop).
5. A ghost lobby is **this PC's alone** (`MatchHost.hostLocal`): no listener, no relay room, no invite code, no UPnP,
   a member limit of 2, so a second person is refused as from a full lobby; its table cannot be changed. Another PC
   would open voice and video to the ghost (A19.14 is the protocol flag that lifts this). Its id is `ghost.<ghost id>` and its name `<recorded name> (ghost)`
   (`ghostPlayerId`, `ghostDisplayName`, `isGhostPlayerId`): the mark the lobby's rows can show, with no protocol change.
6. **The restart record** (`main/match-resume.ts`) saves the ghost's row like any member's and, after a restart, waits
   for a HELLO signed with that row's key (`host.ts:785-857, 2449`). A ghost lobby is not resumed in version 1: the
   record leaves it out (A19.6).
7. The ghost sends GAME_OVER only while the engine still counts it as playing (a recording shorter than the match):
   the engine rejects one from a player already finished (`host.ts:3749`).

**5.4 The replay.** A loopback listener in a worker thread. `Stream3dDeps.aim(peer)` (`match/stream3d.ts:312`; wired to
`tunnel.watch` in `main/stream3d-host.ts:403`) returns the replay server's port for the ghost's id, so the fork is told
`watch 127.0.0.1:<port>` as for any player.

- On the fork's connection: read the watcher's HELLO; send the recorded HELLO, then the turn's KEYFRAME and FRAMEs,
  each at `turn start time + (chunk time − startUs)`. **Never early.** Late by a few milliseconds is harmless (the
  match's watch delay is 100 ms); a gap of 3 s makes the fork give up (`WATCH_STALL_USEC`), and the first KEYFRAME is
  due within 4 s of the `watch` (`WATCH_FIRST_USEC`), so the turn's bytes are read and indexed before `aim` answers.
- The recorded BYE does not exist (§3.2) and none is sent. At the turn's end the ghost's BALL_END moves the grant to
  B; the existing machine then sends `play` and the fork puts B's game back. BALL_END is sent no sooner than the watch
  delay after the last frame, so the last 100 ms are seen.
- **Shoot-again**: the watch target does not change, so the connection stays open and the next turn begins with its
  KEYFRAME on the same connection (no second HELLO). A turn that follows the one before it in the recording within
  1 s, on the connection that got that whole turn, keeps its clock running on (`followOnMs`).
- **A watcher that connects late or again** gets the HELLO, the turn's KEYFRAME and every FRAME already due in one
  burst, then the rest at pace. No frame is skipped, because frames carry the script's calls as changes: a dropped
  frame leaves a lamp wrong for the rest of the turn. The burst does not upset the watcher's clock: its offset is the
  smallest `arrival − stamp` of the last 300 frames, cleared at a HELLO, and burst frames only give larger samples.
  Past 30 s late (`catchUpLimitMs`) the watcher gets the HELLO only and sits the turn out.
- **The turn's end is reported 100 ms after its recorded length** (`DEFAULT_END_HOLD_MS`, the fork's watch delay), so
  the last frames are seen before `play`.
- **The replay position is the master clock** for the STATE scores and both sound tracks.
- **Never a stuck turn.** If the fork never connects (no fork, 3D off), connects late, or the watch fails midway, the
  replay's clock runs on regardless and the turn ends at its recorded length. B then sees the scoreboard, the score
  and hears the sound ("radio" view).
- **Skip** ends the turn now: stop sending, BALL_END. No pause in version 1.
- **The headset panel opens with the menu key only** (A19.17, 0.2.62; the owner after his first ghost, 2026-12-13: it "should
  close now and only open when we press the quest menu button"). An ordinary lobby shows its panel for 8 s at each
  change and through a start's countdown; a ghost lobby does neither, and neither does a lobby of one from Record a
  ghost to the recorded game's end (`MatchHost.setLobbyPanelQuiet`, `lobbyQuiet` in `main/match-host.ts`). The moment
  between the countdown's end and the first ball is clear as well. What still comes by itself: the scoreboard of the
  radio view (there is nothing else to see of a recorded ball), and the result.

**5.5 Sound on B's side.** At a turn's start `ghost-host.ts` reads the turn's two members out of the checked package
(by offset, no temporary file, no listener) and sends their bytes to the panel page with the turn's clock
(`positionMs()` and the wall-clock time it was read). The page plays each from a Blob URL through an element of its
own, a fade, and the existing `gains.table` or `gains.voice` (so the volume keys and "hear the other table" apply as
for a live peer). Where a file must stand, with P the turn's clock:

```
the picture on screen at P is the recorded moment P − watchDelayMs      (the fork's 100 ms watch delay)
file time f holds the recorded moment offsetMs + f − lagMs              (what a recorder got was already lagMs old)
so f = P − watchDelayMs − offsetMs + lagMs                              (ghostFilePos; lag: table 60 ms, voice 30 ms)
```

A negative f is waited out; past 250 ms the file starts inside; then every 250 ms the file is held against the
turn's clock: within 30 ms nothing, further off 5 % faster or slower, past 750 ms put in place (`ghostStartPlan`,
`ghostSyncStep`; the numbers are `GHOST_SOUND`). The two lags are estimates, not measured. At the turn's end and at
Skip the sound fades over 60 ms and stops. A turn with no file plays silently; a ghost with no sound says so in its
summary ("with a voice track" / "no voice track"). B's own table is already muted while another player is up, and
the sound plays in the radio view as well.

## 6. Sending

1. **A file** (version 1): Save ghost… on A's PC, Play a ghost… on B's (a file picker; a dropped file).
2. **Through Arcaid** (F44, `docs/arcaid-side-changes.md` §28): a Throwdown, a bucket, signed links,
   `castcade://ghost/<code>`.

## 7. Modules and the interfaces between them

New folder `companion/src/ghost/` (part of WORK section A's lane for this item). Pure unless marked I/O.

| File | Holds |
|---|---|
| `stream-wire.ts` | `varu`, `blob`; `frameMessage`, a streaming `MessageSplitter` (bytes in, framed messages out); `inflatePayload`; `buildHello`, `parseHello`; `peekStampSeq(message)` |
| `castrec.ts` | `CastrecWriter` (header, chunks, close fills duration and count), `readCastrecHeader`, `indexCastrec` (chunk offsets, times, types; stops at a partial chunk), `CastrecTurnReader` |
| `turn-tracker.ts` | `GameEvent`s in, `TurnSource` events out, score timeline |
| `recorder.ts` | the stitcher: connections' messages in, chunks out, rotation by `seq`; a lost connection is repaired once with a keyframe that is not a turn; a boundary whose keyframe never comes fails the ghost |
| `recorder-io.ts`, `recorder-worker.ts`, `recorder-host.ts` (I/O) | the sockets and the file in a worker; the main thread's proxy (`startGhostRecorder`) |
| `ghost-recording.ts` | a `TurnSource` and a recorder tied into one recording: turns, scores on the stream's clock, the result for the package |
| `bytes.ts` | random-access readers (a member is read in place inside the package), byte hashes |
| `local-members.ts` | which lobby members live inside this process |
| `replay-scheduler.ts` | which chunk is due when, on `Clock` (`match/clock.ts`); turn start, end, skip |
| `replay-server.ts` (I/O) | the loopback listener and the send loop, in a worker |
| `ghost-player.ts` | the scripted `ClientMatch` |
| `package.ts` | tar stream writer and reader, manifest type and checks, member hashes, signature |
| `preflight.ts` | §5.1 |

```ts
/** What drives a recording: the solo detector (v1) or the match controller (Rally). */
export interface TurnSource {
  onTurnBegan(cb: (t: { ballNumber: number }) => void): () => void;
  onScore(cb: (score: number) => void): () => void;
  onBallEnded(cb: (b: { ballNumber: number; finalScore: number; shootAgain: boolean }) => void): () => void;
  onGameEnded(cb: (g: { finalScore: number }) => void): () => void;
}

/** One recorded turn, as the manifest holds it. */
export interface GhostTurn {
  ballNumber: number; shootAgain: boolean; finalScore: number;
  startUs: number; endUs: number; scores: [number, number][];
}

/** What the ghost player needs from a replay. The real one is the replay server; tests use a fake on ManualClock. */
export interface GhostReplay {
  /** Begin turn `index`. Resolves when the turn's clock has started (at once if no fork ever connects). */
  startTurn(index: number): Promise<void>;
  /** Milliseconds into the current turn, on the replay's clock. */
  positionMs(): number;
  /** Fires once per turn, at its recorded end or at a skip. */
  onTurnEnded(cb: (index: number) => void): () => void;
  skip(): void;
  close(): void;
}
```

## 8. Edits to existing files

| File | Edit |
|---|---|
| `companion/src/main/stream3d-host.ts` | `forkFacts()` (build, part count, hash, stream port of the connected fork); `setLocalPeer(id, { port, caps })`, read by the `aim` dep and given to `machine.peerCaps` |
| `companion/src/main/ghost-host.ts` (new) | both flows: open a package, the ghost lobby, the replay, the ghost member, the preflight warning, Skip; arm a recording, the recorder and the turn tracker at the detector's game start, the pending recordings under `<userData>/ghosts/pending`, Save ghost |
| `companion/src/main/match-host.ts` | `hostLocal` (a lobby of this PC alone, the ghost's link as its only transport part, `size: 2`, the recording's `ballEndTimeoutMs`, no restart record); local members left out of `mediaPeersOf` and of the voice adapter (`remoteVoice`); the radio view in `syncVrMode`; the recording override in `syncTableAudio` |
| `companion/src/media/table-audio-policy.ts` | a `recording` input to `tableAudioPlan` |
| `companion/src/media/ghost-sound.ts` (new) | the numbers, the offset and file-position arithmetic, the port main records and plays through |
| `companion/src/media/panel-page.ts` | the two record destinations and `MediaRecorder`s; ghost playback; their IPC channels; the radio view (no stage while a recorded player is up) |
| `companion/src/media/rtc-host.ts` | `ghostSound` (the port), the `record` flag of the table sound |
| `companion/src/match/match-menu.ts` | "Skip this recorded ball" while a ghost is up |
| `companion/src/witness/log-bundle.ts` | export the tar header builder |
| `companion/renderer/**` | Match tab: Record a ghost, Save ghost…, Play a ghost…, the ghost's row, Skip |

## 9. Build order and gates

| Step | Work | Gate | Where |
|---|---|---|---|
| A19.1 | wire, castrec, turn tracker, package | unit tests | CI |
| A19.2 | replay scheduler and server; a harness that serves a `.castrec` the fork recorded to a real fork in role `match` (pattern: `companion/scripts/match-stream-harness.ps1`) | `state watching` inside 4 s; a mid-connection KEYFRAME taken; `state playing` after `play`; the own game intact; 20 turns clean; send error under 20 ms | CI + dev PC |
| A19.3 | recorder and worker | a TypeScript watcher accepted by a real fork; the stitched file plays in the fork's `castcade-replay.ps1` and in A19.2's server | CI + dev PC |
| A19.4 | ghost player, host filters, 3D seams, preflight | a whole match to RESULT over `MemoryBus`, both signatures | CI |
| A19.5 | sound: record and play | Opus asserted in `--smoke`; in step by ear | owner's rig |
| A19.6 | Match tab, radio view, Skip, Save / Play a ghost | the whole flow in the headset on two tables | owner's rig |
| A19.7 | [CHECK] a ghost sent to Krobs as a file | he plays it to a result | two PCs |
| A19.9 | Rally | game 2 against the reply ghost | CI + rig |

### 9.1 Measured: the replay against a real fork (A19.2, 2026-12-12, one PC, Nudge Test table, no headset)

`companion/scripts/ghost-replay-harness.ps1` (plain Node, one real fork in role `match`, ports 48300-48399). Fork
builds `10.8.0.9999.unknown` (castcade-vpx-wt-handoff) and `castcade-9e78aef`; a recording made by the first replays
cleanly in the second.

| Gate | Result |
|---|---|
| `state watching` after `watch` (limit 4 s) | 20 of 20 turns; 43 to 76 ms, median 61 ms |
| A KEYFRAME on an open connection | taken, no `state failed`: the same turn again, and a second turn that follows on |
| `state playing` after `play` | 20 of 20; 1 to 17 ms |
| Send lateness (limit 20 ms) | worst 16.5 ms over 18,480 frames, mean 7.8 ms: Node's 15.6 ms timer tick, no spinning |
| The fork's own log | starved 0, gaps 0, failed calls 0, its own physics identical after 20 watches |

Also run: a whole recording as one 62.5 s turn (9,697 frames, starved 0); a watcher 2 s and 10 s late (317 and 1,510
frames at once, `state watching` about 50 ms later, starved 0); a second `watch` mid-turn (reconnect, 641 frames at
once, no failure); Skip mid-turn (`state playing` 16 ms after `play`); a turn that ends with no `play`
(`state failed stalled` 3,014 ms after the last frame: the 3 s limit, confirmed). A second turn that follows on showed
starved 2: the 100 ms end hold plus the round trip is just over the fork's 100 ms buffer.

Not run: a ROM table, a headset.

### 9.2 Measured: the recorder against a real fork (A19.3, 2026-12-12, one PC, Nudge Test table, no headset)

`companion/scripts/ghost-replay-harness.ps1 -Harness ghost-record-harness.mjs -Ports 48400-48499` (two real forks: one
plays with keys fired inside VPX, the recorder watches it, the stitched file is replayed into the other). Builds
`castcade-df9d3bd` (the testers'), `castcade-9e78aef` and the hand-off build; all three send the physics-stamps bit.

| What | Result (df9d3bd) |
|---|---|
| The real fork takes the TypeScript watcher, and a second one beside it | first try; recording 45 ms after the start |
| 12 boundaries, 13 turns, 66 s | one HELLO, a KEYFRAME at every turn start, FRAME seqs 1..4294 with no break, every KEYFRAME's seq = the FRAME before it; lost frames 0, repairs 0 |
| A boundary asked → its KEYFRAME in the file | 16 to 20 ms; two asked at once 16 ms apart |
| Size | 3.4 MB a minute at 65 fps; a KEYFRAME 0.8 to 1.0 kB (1.2 kB inflated: this table has little state) |
| The player's frame time | with the recorder against without: median 15.5 / 15.5 ms, p99 16.3 / 16.3, max 16.7 / 16.7; at a rotation no frame of 25 ms or more (0 of 155), the stream's own part at most 0.9 ms |
| Replayed into a second fork | 13 of 13 turns, `state watching` in 55 to 62 ms, starved 0 over the whole hand-overs |
| The fork's own `castcade-replay.ps1 -List` | reads the file: 4,294 frames, closed, playable |
| The table closed while recording | the recording ends by itself (`bye`) with a closed, readable file |
| VPX killed while recording | the recording fails with a plain reason and a readable file |
| Recorded on df9d3bd, replayed in 9e78aef, and the reverse | both clean |

**Open from these runs.** A turn that follows on the open connection (shoot-again) starves about 2 frames at the join
(7 to 9 over 4 joins in every run): the 100 ms end hold plus the round trip of BALL_END and the next grant is longer
than the fork's 100 ms buffer (WORK A19.15). The cost of a rotation on a table with a large state (a keyframe of
hundreds of kB) is not measured: Nudge Test only.

## 10. Not settled by reading

- The stitch rule `seq ≤ S` (§3.2) is from reading the fork; A19.3's gate runs it.
- **The last ball's bonus.** With balls per game known, a game ends at the last ball's settle (2 s), as in a live
  match (`controller.ts:1508`: a `game_end` after the last BALL_END reports nothing). On the recorded Iron Maiden
  journal the bonus counts for 15 s after the last `ball_end`: the match's final is 259,760 where the table shows
  384,260. A ghost scores as a live match does; the rule itself is WORK A20.
- The size of a KEYFRAME and what building one costs the player's render thread at a rotation.
- B's own game held frozen for a recorded ball of ten minutes (measured only for short watches); a table script with
  no `<Table>_Paused` handler leaves VPinMAME running meanwhile (a known limit of the match role).
- `MediaRecorder` Opus in the packaged app (`--smoke` prints `ghost-sound …`; the release workflow does not read the
  line yet). The two lags of §5.5 (table 60 ms, voice 30 ms) are estimates: in step by ear is A19.5's gate. A file a
  turn long cannot drift over a game; within a ball of ten minutes the sync step holds it.
- Cross-build replay: `castcade/restart-and-score-bar` differs from this branch in state code. The preflight's equal
  build rule is the guard.
- `main/match-resume.ts` (the restart record) with a ghost in the lobby; what B's witness posts.

## 11. After version 1 (WORK A19.9 onward)

1. **Rally** (ruled 2026-12-12): the `TurnSource` driver from `MatchController`; B's voice kept during A's replayed
   balls; Send it back.
2. **Reactions and the match film**: the reply holds the whole match, both players' balls and voices in order.
3. **Skip to the last 30 seconds, highlights**: a rotation every 30 s gives seek points; highlights from the biggest
   jumps in the score timeline.
4. **Open ghost**: one ghost, many challengers, pinned to an ArcAid room; a self-ghost of one's own best game.
5. **Sealed taunts**: two short clips, one played if the challenger wins, one if they lose.
6. **Ghosts in a lobby with other people**: a protocol flag, so everyone's PC knows a member is a ghost.
