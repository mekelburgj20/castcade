# ArcAid-side changes for Castcade

> **Written for an agent working in `C:\code\repos\ArcAid`.** Castcade (this repo, GPLv3) never
> contains ArcAid code; everything below lands in the ArcAid repo as ordinary PRs under its own
> rules (Docker-first, `SPRINT_STATUS.md` cadence, migrations claimed in `database.ts`, build before
> commit). **The owner pastes these into ArcAid's `ROADMAP.md` / `LAUNCH.md` when they choose; this
> file is the hand-off, not a scheduling decision.** Facts and file paths were verified against
> ArcAid at v2.160.0 on 2026-10-17; re-check line numbers before editing.
>
> Design context: `docs/design/arcaid-integration-gap-analysis.md`, ADRs 0002–0004 in
> `docs/decisions/`, and `docs/design/table-import-and-patching.md` (the desktop-Witness import
> design, which this list's item 9 points ArcAid's own plan at).

Ordering follows the Castcade phase that needs each item. Items 1 and 9 are the only ones needed
before Castcade's first shippable release (Phase 2).

| # | Change | Castcade phase | Size |
|---|---|---|---|
| 1 | Desktop device type on `witness_devices` | 2 | small |
| 9 | Amend `docs/vpx-desktop-witness-plan.md` | 2 | docs |
| 8 | Table-readiness registry | 3 | medium |
| 2 | `tournaments.play_mode` | 5 | small |
| 3 | Roster (invite/accept) — the Duels roster | 5 | medium |
| 4 | `match:<id>` relay channel | 5 | small–medium |
| 5 | `source='castcade'` + `castcade_matches` + public keys | 5 | medium |
| 6 | `RESULT` ingest with N signatures | 5 | medium |
| 7 | ArcAid ADR 0025 | 5 | docs |
| 10 | Room admin's live device view (who is reporting in, where scores route) | 2–3 | small–medium |
| 11 | Integrity mode (Open / Sanctioned), VPS-id matching, per-game required table, evidence per score, runner review | F3 (after Phase 2) | medium |
| 12 | Script baseline + diff reports + preflight endpoint | F5 | medium |
| 13 | Runner stage: who is live, *Feature this player*, one stage URL for the runner's OBS | 4 | small–medium |

## 1. Desktop device type on `witness_devices`

**What.** `witness_devices` is keyed on `atgames_unique_id` and has no type column. Add
`device_type TEXT NOT NULL DEFAULT 'atgames'` (`'atgames'` | `'desktop'`), allow a non-AtGames
device id (a companion-generated UUID, stable per install), and let the pairing route accept both.
`EventLobbyService.roster` and the heartbeat rules should treat a desktop device like a cabinet
(a desktop that has ever heartbeated and is silent > `HEARTBEAT_STALE_SEC` reads `offline`).

**Where.** `src/services/WitnessService.ts` (pairing, `authenticateDevice`), routes in
`src/api/routes/global.ts` ~L161–402 (`GET /api/witness/pair?code&device&username` and the
`/me/witness/devices` list/PATCH/DELETE), a new migration in `src/database/database.ts` (claim the
next free number), `src/services/EventLobbyService.ts` (`no_cabinet` copy becomes device-neutral),
`admin-ui/src/pages/AccountSettings.tsx` paired-devices list (label the type).

**Size.** Small: one column, one id-shape relaxation, one label. **Needed by:** Castcade Phase 2
(the companion pairs as a witness device before any netplay exists).

**Status (2026-10-18).** Done as PR #363 (`castcade/witness-device-type`, v2.163.0; approved and merging
2026-10-18), with one
addition the review settled: **provenance follows `device_type`**. `VpxScoreIngestService.provenanceFor`
is the one mapping for the room write, the Global fan-out, the Global-fallback write and the tournament
device-exclusion check: cabinet → engine `vpx` / device `atgames` / legacy platform `vpxs` (unchanged);
desktop → engine `vpx` / device `pc` / legacy platform `vpx` (`pc` even in VR: the companion cannot tell a
headset from a monitor, and the headset is a display on a Windows PC). Nothing changed on the wire; the
`type=desktop` the companion already sends is honoured once this deploys. **The companion's half** (v0.2.3):
call `GET /api/witness/checkin?device=` with the token whenever no VPX process is running (start, after every
exit, each heartbeat tick while idle), never while a table is open, and show the reply's `sendingTo`; and
send `report` at table launch (no `exit`) so the lobby shows `table_open` during a game and tier-1 verify has
a live session row, then the exit report on the same `(device, table, launch)` key. Without the check-in a
desktop sits at `no_checkin` in every event lobby, because `ready` requires a check-in since the window opened
and the lobby never reads `device_type` (owner ruling: strict on purpose).

## 2. `tournaments.play_mode`

**What.** `play_mode TEXT NOT NULL DEFAULT 'score'` (`'score'` | `'castcade'`). `POST /api/throwdowns`
accepts it; `GET /api/throwdowns/:code` returns it; the Throwdown page renders a Castcade block
(roster, match state, result) when set. Validate: a `castcade` Throwdown is exactly one round,
its game resolves to a catalogue entry (`global_games.id`), and it carries a roster (item 3).

**Where.** Migration; `src/services/ThrowdownService.ts` (`create`), `src/api/routes/global.ts`
~L1906–2071, Zod schema in `src/api/schemas.ts`, `admin-ui/src/pages/ThrowdownDetail.tsx` /
`EventDetail.tsx`.

**Size.** Small. **Needed by:** Phase 5.

## 3. Roster: invite / accept (this IS the Duels roster)

**What.** Throwdowns have no roster today: anyone with the link who is logged in may submit.
Reuse `tournament_participants(tournament_id, user_id, checked_in_at, source, added_by)`
(migration 163) with a new `source='invite'` (the CHECK currently allows `checkin`, `qualifier`,
`admin`). Routes: invite by `@username` (the `@`-resolution contract from v2.141.0), accept,
decline, withdraw. `checkThrowdownSubmission` in `src/services/EventSubmissionGate.ts` requires
roster membership when `play_mode='castcade'` (unchanged for `'score'`). Identity resolved via
`IdentityLinkService.resolveCanonical` on write and read, as events already do.

**Where.** Migration (CHECK rebuild on `tournament_participants.source`), `src/services/EventService.ts`
(`listParticipants`, `isParticipant` already exist), `EventSubmissionGate.ts`, `global.ts` routes,
`ThrowdownDetail.tsx`.

**Size.** Medium. **Needed by:** Phase 5; also unblocks ArcAid's own Duels item (LAUNCH.md Tier 4).

## 4. `match:<id>` relay channel

**What.** `src/api/websocket.ts` has only `join:game` / `join:lobby` / `join:room` and server→client
events; there is no client-to-client relay. Add `join:match` (auth: the JWT in
`handshake.auth.token` OR a witness device token; roster check against item 3) and `match:relay`
that forwards an opaque payload (WebRTC offer / answer / ICE candidate) to the other sockets in
`match:<tournamentId>`. Nothing is persisted; rate-limit per socket; refuse before the roster
exists or after `event_finished_at`.

**Where.** `src/api/websocket.ts` (beside `canJoinRoomChannel`), `src/api/rateLimit.ts`.

**Size.** Small–medium. **Needed by:** Phase 5 (Phases 1–4 use a direct host address or a
dev relay in the Castcade repo).

### 4a. The match-control relay as built in the companion (D10.8, 2026-11-12)

The paragraph above is the Phase 5 plan (a roster-checked channel per tournament). What the alpha needs first, and
what the companion ships against, is smaller: **a relay of the match control messages keyed by the invite code**, so
a host needs no port forward (a tester's host was unreachable on TCP 27401). Media still goes peer to peer; only the
text frames the companion's WebSocket transport would have sent cross ArcAid. Owner ruling 2026-11-12: the relay is
the primary path, a router port mapping (UPnP) the fallback.

The contract (socket.io v4, default namespace, on the ArcAid base URL; a path in the base URL prefixes
`/socket.io`). The companion's side is `companion/src/match/transport-relay.ts`; the server is ArcAid
`src/api/matchRelay.ts` (ArcAid PR #481), and the table below is the contract **as that module has it**. An
in-process double of it, for the companion's tests, is `companion/src/match/relay-fake.test-support.ts`.

| Step | Event | Payload | Answer |
|---|---|---|---|
| connect | handshake | `auth: { deviceId, deviceToken }` (a paired Witness device) | not checked here: any socket connects, and the device is checked at `match:host` / `match:join` |
| host | `match:host` | `{ code }` (six letters A–Z) | ack `{ ok: true, peers }` or `{ ok: false, error }`, `error` one of `bad_code`, `code_in_use`, `rate_limited`, `unauthorized`, `server_busy` |
| client | `match:join` | `{ code }` | ack `{ ok: true, peer }` (12 base64url characters) or `{ ok: false, error }`, `error` one of `no_such_match`, `full`, `locked`, `unauthorized`, `rate_limited` |
| host | `match:lock` | `{}` | ack `{ ok: true }`; from then on `match:join` answers `locked` to a device that never held a seat in the room |
| either | `match:leave` | `{}` | ack `{ ok: true }`; a host leaving closes the room (`host_left`) |
| server → host | `match:peer` | `{ peer, state }`, `state` `joined` or `left` | |
| client → server | `match:relay` | `{ data }` | delivered to the host as `match:relay { from: peer, data }` |
| host → server | `match:relay` | `{ to: peer, data }` | delivered to that client as `match:relay { data }` |
| server → sender | `match:error` | `{ error }`: `rate_limited`, `too_large`, `invalid_message`, `no_such_peer`, `not_in_match`, `unauthorized` | the frame was dropped; `rate_limited` comes once per window per bucket; `unauthorized` to a seated socket means its pairing was revoked and it lost its seat |
| server → room | `match:closed` | `{ reason }`: `host_gone`, `expired`, `host_left`, `replaced`, `server_restart` | to every client, and to the host socket when it is there |

`data` is an opaque string, never read or stored. Limits: 256 KB per message; 8 sockets per room; a room lives 12 h;
one hosted room per device; and a rate limit of 200 `match:relay` per fixed 10 s window, counted **per client
socket** and, for the host socket, **per destination** (a separate bucket for each `to`); every frame counts, one
refused for its size too. `match:host` and `match:join` are limited to 20 a minute per device (60 per address), and
eight `no_such_match` answers in ten minutes lock the device (never its address) out for fifteen. A seated device
is verified again at most once a minute, on its next frame: one whose pairing was revoked gets `match:error
{ unauthorized }` and loses its seat (the host sees `match:peer left`; a revoked host's room closes with
`host_gone`). The room survives its host socket for 30 s: the host emits `match:host` again with the same code from
the same device and has it back. Rooms live in the server's memory: a restart (every deploy) loses them all; a new
room on the same code starts unlocked and knows no one.

**The join page and the pairing cap (ArcAid 2.243.0, W96 / W97, 2026-11-12).** `GET /castcade/join/<invite>` is a
server-rendered page with an Open in Castcade button (`castcade://join/<invite>`), the code in plain text and an
install link; no login, nothing stored or logged, one fixed preview title for every invite, one fixed page for
anything that is not an invite. It takes the code in upper case and no trailing slash. The companion builds the
address for a relay code only (`formatWebJoinLink`, A14.2). An account holds at most 10 active paired devices and
pairs at most 5 new ones in 24 hours (a re-pair is never counted; the refusal is `DEVICE_LIMIT`, 400).

Amended 2026-11-12 (after the companion side was built against the first wording; both sides have these):

- **The host's rate limit is per destination.** The first wording counted the host socket as a whole, and a host's
  send to all is one emit per client: with the host up (STATE at 10 Hz, mirrored to the others) 2 players sat at half
  the limit, 3 at it and 4 over it, and all client-to-client MEDIA_SIGNAL passes through the host's socket too.
- **A client frame sent while the host socket is away is dropped silently.**
- **`match:join` is idempotent** for a socket already in the room: ok, with the same `peer`.
- **A code owned by another device** acks `{ ok: false, error: 'code_in_use' }`.
- **On a host resume** the server sends `match:peer { state: 'joined' }` again for every client in the room.

Aligned to the server as built (2026-11-12, second pass):

- **The device is refused in the ack,** never at connect: "ArcAid did not accept this PC: pair it again" comes from
  `unauthorized` on `match:host` / `match:join`.
- **`match:error` is logged in plain words** (each word once in ten seconds). `no_such_peer` carries no peer id, so
  the host emits `match:host` again (idempotent for the socket that holds the room: the ack lists `peers`) and closes
  the links of the peers that are not listed. `not_in_match` closes a client's link (it joins again) and makes a host
  take its room back.
- **A lost room is opened again.** After `match:closed` with `expired` or `server_restart`, and after a reconnect to
  a server that restarted, the host emits `match:host` with the same code (retried after 3 s, then twice as long each
  time up to 30 s, so it stays under the attempt limit; `code_in_use` ends it). Its former clients
  join again with a new peer id and resume with RECONNECT. `replaced` and `host_left` are final on both sides.
- **A client asks for a missing room a bounded number of times:** five `match:join` at most in ten minutes, 1.5, 3, 5
  and 8 s apart, then it answers "no such match" by itself. This keeps a returning player under the lockout (eight
  misses) while the host is still on its way back.
- **`match:leave`** is emitted when a transport is closed on purpose (Leave, the match ended, the app quits).
- **`match:lock`** is emitted when the host starts the first game, and again after the room had to be opened anew:
  only once the players the match had are linked again (a new room knows no one and would refuse them), or after 60 s.

What the companion relies on, and what it does not:

- **Relied on:** per-socket ordering of `match:relay`; `match:peer left` when a client socket goes; `match:closed`
  to the clients and to the host socket; `match:host` by the owning device succeeding again inside the grace (and,
  after a server restart, creating the room anew), with `peers` in its ack; `no_such_match` for a code with no room;
  `code_in_use` (the host takes a new code, three tries; any other refusal sends it to the direct path, and the tab
  says which: not accepted, held back, no room for another match, not reachable); a bucket per destination for the
  host; a seated device being let back into a locked room.
- **Not used:** `match:peer joined`, the first one and the ones re-sent on a host resume. A socket in the room is not
  yet a player: a peer becomes a link at the host with its first frame, HELLO or RECONNECT. The companion also joins
  again only on a new socket, so it does not need the idempotent `match:join`.
- **A pairing revoked mid-match is final.** The client that is told `unauthorized` (as `match:error` while seated,
  or as the answer to a resume's `match:join`) closes its link, says "This PC is no longer paired with ArcAid" (the
  log, and the Match tab's error line) and never asks ArcAid for the room again: the engine's remaining reconnect
  attempts are answered by the transport. A host told so stops serving the room and does not open it again.
- **Asked of the server, not there:** a peer id in `match:error { no_such_peer }` (the companion works without it).
  A server without `match:lock` never acks it: the companion logs that once and the match goes on.
- **Not in the contract, done between companions (kept):** a client is never told that the host's socket dropped and
  came back, yet frames sent meanwhile are dropped and the client must resume with RECONNECT. The host therefore sends
  the string `castcade-relay:relink` as `data` (not a protocol frame) to the peers it had before the drop and to any
  peer whose frame arrives on no link; the client treats it as its link closing and reconnects. The server relays it
  like any other string.
- **No ack on `match:relay`,** and none needed: the engine's RECONNECT covers loss.

**The limits in a match, and what the companion does.**

- **Rate.** The companion paces itself under the limit (`RelayPacer`: 180 per 10 s; STATE and DMD_FRAME, which are
  latest-wins and never logged, are shed once 120 are used; everything else waits in order): one pacer on a client,
  one per destination on the host. STATE at 10 Hz is 100 per 10 s on any one bucket, so nothing is shed in a normal
  match at any size (a scripted 4-player match that runs in half a second puts 268 emits through the host socket
  with nothing shed and nothing dropped); the pacer only acts on a burst, such as ICE candidates for several peers
  at once while a player is up, which then waits a few seconds rather than being dropped by the server.
- **Size.** The largest frame in a scripted 4-player 5-ball match was 2.7 KB and the whole log 24 KB (about 0.5 KB an
  entry); an SDP is capped at 64 KB by the protocol. Only a RECONNECT_ACK carrying more than about 500 missed log
  entries (a player away for ten games of a series) could pass 256 KB; the companion reports it and does not send it.

**Auth.** The companion sends the same device id and token it uses for `/api/witness/*`, in the handshake; the
server reads them when a room is asked for. An unpaired companion never opens the socket: it hosts and joins direct,
as before.

## 5. `source='castcade'`, `castcade_matches`, participant public keys

**What.**
- A migration handler calling `rebuildScoreHistorySource(db, {label, newValue:'castcade', values:[…]})`
  in `src/database/migrations/rebuildScoreHistorySource.ts`, the way `scoreHistorySourceVpx.ts`
  (172) and `scoreHistorySourceAtgames.ts` (167) do; update the base `CREATE TABLE` CHECK at
  `database.ts` L192.
- Touch list (agent-verified 2026-10-17): the `source` unions in `ScoreHistoryService.log` (~L151)
  and `GlobalScoreService` (~L225, ~L390 — keep `'sync'` rejected); `AutoScoreSuppressionService`
  `AutoScoreSource` / `isAutoScoreSource` (a Castcade row is auto-posted and therefore self-deletable
  with a tombstone, ADR 0024); `WitnessVerifyService` L192 (`atgames || vpx` → include `castcade`);
  the `source IN` lists in `src/api/routes/rooms.ts` L2543 and L7407;
  `admin-ui/src/lib/provenanceDisplay.ts` `isWitnessedScore` (badge). `global_scores.source` is free
  text since migration 174.
- New table `castcade_matches(id, tournament_id, host_user_id, table_hash, rom_name, rom_hash,
  settings_hash, recipe_version, sidecar_hash, log_hash, signatures JSON, host_transfers INTEGER,
  created_at, finished_at)`. No FK cascade from `tournaments` (an audit record that outlives its
  tournament, like `maintenance_runs`).
- `witness_devices.public_key` (Ed25519, base64url) registered at pairing or on first `HELLO`;
  ArcAid issues no keys itself.

**Where.** `src/database/database.ts` + `src/database/migrations/`, the services and routes above.

**Size.** Medium. **Needed by:** Phase 5.

## 6. `RESULT` ingest with N signatures

**What.** A device-authenticated route (GET, to match the witness family, or POST if the companion
is the only caller — decide in the PR) that accepts the host's `RESULT`: per-participant final
scores, `log_hash`, `signatures[]`. For each participant write a `score_history` row
(`source='castcade'`, engine `vpx`, device from the companion's declared rig, `created_at` = the
match's game-over time threaded through `ScoreHistoryService.log`'s `createdAt`) via
`checkThrowdownSubmission` → `ScoreHistoryService.log` → `GlobalScoreService.fanOutAutomatedScore`,
then insert the `castcade_matches` row. Verify every signature over `log_hash` against the stored
public keys; a mismatch or a missing signature is **stored and badged `flagged`, never rejected**
(badge, never gate — ArcAid ADRs 0020/0021). Standings come from `EventResultService` unchanged.

**Where.** New service `src/services/CastcadeResultService.ts`, route in `global.ts` beside the
witness routes, verdict surfaced through `WitnessVerifyService` so the Throwdown page's existing
badge renderer shows it.

**Size.** Medium. **Needed by:** Phase 5.

## 7. ArcAid ADR 0025 — "Castcade matches are Throwdowns"

**What.** Record the decision on the ArcAid side in ArcAid's own ADR series (next free number 0029
as of 2026-10-21, 0025–0028 went to Seasons, Pick by poll, integrity mode and the work tracker; recent style: `# ADR NNNN — Title`, `**Status:**`, Context / Decision /
Consequences), cross-linking Castcade ADR 0002 and ArcAid ADR 0018. Add the row to
`docs/decisions/README.md`.

**Size.** Docs. **Needed by:** Phase 5 (write it with the first Phase 5 PR).

## 8. Table-readiness registry

**What.** ArcAid's ROADMAP ("VPX score ingestion") already plans a GLOBAL scorability table seeded
from the Legends Unchained manifest `romVersion` × the maps corpus. Shape it so the companion can
report per-table outcomes keyed on `global_games.id` + `recipe_version`:
`witness_live_ready` / `castcade_ready` / `unsupported(reason)`, with a count of distinct reporting
devices, so the Throwdown page and the companion's import screen can say "N players verified this
table". Device-authenticated GET, idempotent per (device, game, recipe). `castcade_matches` records
`recipe_version` + `sidecar_hash` (item 5).

**Where.** Wherever the scorability table lands (not built yet; ROADMAP item), a route beside the
witness routes, a read endpoint for the public Throwdown page.

**Size.** Medium. **Needed by:** Castcade Phase 3 (registry sharing); optional for Phase 5.

## 9. Amend `docs/vpx-desktop-witness-plan.md`

**What.** Three edits so the two plans stop drifting: (a) §4 "Live mode": gains two install paths —
per-table *Import a table* (primary; also covers originals) and the shared `core.vbs` patch as a
setup-wizard **forced-choice** opt-in bulk mode (Castcade ADR 0004); (b) §4 and §6: the Windows
desktop producer ships inside the Castcade companion from `C:\code\repos\castcade` under GPLv3
(Castcade ADR 0003); the cabinet app and the server contract stay in ArcAid; (c) §6 phases P2–P5
now map to Castcade Phases 2–3; P6 (originals) is covered by the per-table recipes. Point at
`castcade/docs/design/table-import-and-patching.md` for the import design rather than restating it.
Also add one line to ROADMAP "VPX score ingestion" arc 2 and LAUNCH.md Tier 4 "Arc 2" saying where
the desktop agent now lives.

**Where.** `docs/vpx-desktop-witness-plan.md`, `ROADMAP.md` L56–62, `LAUNCH.md` L63.

**Size.** Docs. **Needed by:** Castcade Phase 2 (before anyone builds a second desktop agent).

## 10. Room admin's live device view (owner ask, 2026-10-18)

**What.** A view for the people who run a room's tournaments (ArcAid's `game_room_admins`, roles
`owner`/`admin`; there is no "tournament director" role, the room admin is the runner) that shows, near
real time, every paired Witness device belonging to a room member that is reporting in: player, device
label and type (cabinet / desktop), online (heartbeat within `HEARTBEAT_STALE_SEC`), last check-in, the
table open right now (an open `witness_observations` session row), and **where that device's scores are
routed** (the P9b designation: this room + tournament, this room any matching game, undesignated → event
rounds only, Global fallback on/off). For an **event** tournament this is the lobby seen from the runner's
side: how many players are checked in and `ready` right now, who is `table_open`, who is `no_checkin` or
`offline`, so the runner knows when to start. The data already exists (`EventLobbyService.roster` computes
the per-player status for the player-facing lobby; `WitnessService.describeTarget` words the routing), so
this is mostly a new aggregation endpoint scoped to the room plus a page/tab, polled every ~20 s like
`EventDetail` or pushed on the existing `room:<roomId>` socket channel.

**Where.** `src/services/EventLobbyService.ts` (reuse `roster`), `src/services/WitnessService.ts`
(`describeTarget`), a new admin route under `src/api/routes/rooms.ts` gated on room admin, a tab on the
room's admin page and a "Lobby" panel on `EventDetail.tsx` for admins.

**Size.** Small–medium. **Needed by:** Castcade Phase 2 testing (the first event run with desktop
devices) and every event after it. Privacy note: only room admins see it, only for members of their room,
and it shows what the device already reports (table names and timestamps), nothing from the player's PC.

## 11. Integrity mode: Open play / Sanctioned play (owner ruling 2026-10-18, Castcade ADR 0005)

> **Status 2026-10-20:** the backend half is **ArcAid PR #370** (v2.165.0, ArcAid ADR 0027) — migration 184, the
> rules as a pure function (`src/utils/sanctionedRules.ts`), the evidence trail, the VPS-id-first match, the
> `not_sanctioned` wire status (desktops only; cabinets get `no_match`), the integrity router and the catalogue's
> per-game table list. The admin UI (tournament integrity settings, required-table picker, per-score review,
> board badges) and the ROM → VPS endpoint are the next PR. Decisions taken there that refine the text below:
> no adjustments map = *unverifiable* (skipped, never failed); the default allow-list is `['Free Play']`; a
> tournament update that omits the integrity fields keeps them; the Global fallback still applies to a refused
> score; evidence rows are written for every outcome in both modes. The same PR carries a fix found on the
> owner's rig 2026-10-20: the witness ingest never cleared the room `leaderboard_cache` (no expiry), so a Witness
> score reached the tournament's scores page but not the room board until somebody's manual submission to the
> same game flushed it; migration `185_flush_leaderboard_cache` recomputes the stale boards on deploy. **#370 merged and
> deployed 2026-10-20 (2.165.0). Part 2 = ArcAid PR #371 (2.166.0, 2026-10-21):** the admin UI (tournament form Integrity
> section, Integrity panel with the required-table picker and the evidence review, board badges on the game page), `play_device`
> (`pc` | `vr_headset`) on the device axis for desktop witnesses, `globalGameId` on the integrity read, `tournamentId` on the
> per-game leaderboard read, "Pair a device" copy.

**What.** `tournaments.integrity_mode TEXT NOT NULL DEFAULT 'open'` (`'open'` | `'sanctioned'`; names
are working names, the owner may rename before this ships). Per tournament game, in Sanctioned mode:
`required_vps_table_id`, `required_rom`, `required_fingerprint` (blessed by the runner from their own
copy: the companion shows it in Status, the runner pastes or the device posts it), `require_stock_physics`,
`require_factory_adjustments`, `require_known_build`, and the accelerometer rules the runner can tune per
tournament: `min_tilt_sensitivity` (default 300, provisional; VPX's own default is 400, higher tilts sooner,
0 = analog tilt off), `max_accel_gain` (percent, default 150 = VPX default) and `require_nudge_filter`
(default off). The full rationale and field meanings are in
`castcade/docs/design/fairness-and-table-identity.md` (accelerometer rules in §5a).

**Ingest.** `GET /api/witness/score` accepts new optional params and ignores them when absent:
`vps_game`, `vps_table`, `table_sha256`, `table_save_rev` (shipped in companion 0.2.4), `ini`, `adjustments`,
`build` (shipped in 0.2.5, exact shapes below), `play_device` (0.2.10: `pc` | `vr_headset`, how the game was
displayed; ArcAid 2.166.0 puts it on the score's device axis for desktop devices, so the badge says VR headset;
absent = monitor; the companion decides "headset" when the SteamVR runtime client `vrclient_x64.dll` is loaded
in the VPX process and `vrcompositor`/`vrserver` is running, because VPX 10.8.0's VR builds turn VR on at
player start whenever OpenVR reports a headset, not from any ini key; B22, 2026-10-31: also when an OpenXR runtime
is in the process, Virtual Desktop's `virtualdesktop-openxr.dll` on the owner's rig, which read `pc` before), and later `fingerprint`,
`script_sha256`, `script_diff` (a short JSON summary: counts per class plus the restricted hunks' identifiers).

As shipped by companion 0.2.5–0.2.8 (JSON strings, URL-encoded as query params; each absent when not measured):

- `ini`: `{"set":0,"set_name":null,"flippers":false,"stock":true,"difficulty":0.56,"difficulty_override":null,
  "slope":6.56,"nudge":0.0008,"legacy_nudge":false,"nudge_filter":false,"nudge_sensitivity":null,"accel":true,
  "accel_gain_x":115,"accel_gain_y":115,"accel_max_x":100,"accel_max_y":100,"accel_velocity":false,
  "analog_gain_x":1965,"analog_gain_y":1996,"tilt_sens":500,
  "tilt_sens_set":true,"options":{"Outlane Difficulty":1},"overrides":[],"table_ini":true}`
  — `set` is the table's physics-set override (0 = stock), `stock` = no set and no flipper override,
  `difficulty` the table's own (0–1), `difficulty_override` the tweak-menu value when set, `slope` the
  effective degrees, `options` the 10.8 table options by the author's names, `overrides` the other
  `[TableOverride]` keys present. Sanctioned's `require_stock_physics` reads `stock === true` and
  `difficulty_override === null`. The accelerometer keys (0.2.8): `accel` = `PBWEnabled` (null = key absent =
  VPX default on), `accel_gain_x/y` = `PBWAccelGainX/Y` in percent (VPX default 150), `accel_max_x/y`,
  `accel_velocity` = `AccelVelocityInput`, `nudge_filter` = `EnableNudgeFilter`, `tilt_sens` = the
  `TiltSensitivity` VPX actually uses (stored value, else VPX's default 400; **higher tilts sooner**, 0 =
  analog tilt off), `tilt_sens_set` = whether the key was present. `min_tilt_sensitivity` reads `tilt_sens`,
  `max_accel_gain` reads both gains; both apply only while `accel !== false`. `analog_gain_x/y` (0.2.9) is
  `AnalogNudgeGainX/Y`, a key stock 10.8.0 does not have: the Panasony VR build's in-game nudge page writes it
  (the owner's rig: 1965/1996), scale unconfirmed, sent raw for the runner's eyes and read by no rule yet.
  The rest is for the runner's eyes.
- `adjustments`: `{"total":52,"items":[{"l":"Balls Per Game","v":3,"d":3},{"l":"Replay System","v":1,"t":"Fixed","d":0}],
  "non_factory":["Replay System"]}` — `v` and `d` are the stored values the map's `default` describes, `t`
  the enum/special text. Absent for the many ROMs whose map has no adjustments block (never treat absence as
  factory). `require_factory_adjustments` reads `non_factory.length === 0` and should let the runner
  whitelist labels (free play is routinely non-factory and harmless).
- `build`: `{"vpx":{"sha256":"…","version":"10.8.0.2079.Panasony","known":null,"family":"panasony"},
  "vpinmame":{"sha256":"…","version":"3, 7, 0, 222","known":null,"family":"nightly"},"cheat":false}` — `known` is
  the companion's id for an official release build (`vpx-10.8.0-2051-gl-x64`, `vpinmame-3.6.0-1227-x64`, …) or
  null. `family` (0.2.7) is `official` (proven by hash), `panasony` (the Panasony VR community builds: tag
  `.Panasony` in the exe's version resource), `nightly` (an upstream-style build number past the release with no
  builder tag; VPinMAME 3.7.x) or `unknown`. The three non-official families are read from the version resource,
  so they are declared rather than proven; Sanctioned play accepts that under the honest ceiling (§5 of the
  fairness design). **Expect `known: null` often:** VR players run community builds (the owner's rig does) and
  many run VPinMAME nightlies. `require_known_build` therefore means: `official` and `panasony` pass by default
  (**owner ruling 2026-10-19: the Panasony VR mod of VPX is allowed even in Sanctioned play**), `nightly` passes
  by default behind a runner toggle, and (widened 2026-11-24 by the owner; ArcAid 2.267.0, W125) any other VPX
  from 10.8.0 and VPinMAME from 3.6.0 passes by its `version` text whatever the family (the Castcade fork,
  self-compiled), so Castcade needs no family of its own (F36 dropped; B30 is the companion's wording). An older
  build, or one with no version, passes only when the runner has blessed that hash for the tournament (their own,
  or one several devices report). Never "official only". `cheat` is VPinMAME's per-ROM
  cheat option. **Owner ruling 2026-11-24 (Castcade B27.1): it matters in no kind of tournament.** It is the
  checkbox VPinMAME calls "Skip Pinball Startup Test" (a boot shortcut; fairness §5), so it is evidence a reviewer
  may read and never a reason to refuse. As built, ArcAid still refuses `true` in every Sanctioned tournament and flags it in Open play, with
  no runner toggle (`src/utils/sanctionedRules.ts`, the `cheat` rule), and the admin panel labels the value
  "VPinMAME cheat: ON" (`admin-ui/src/components/IntegrityPanel.tsx`). **Asked of ArcAid (Castcade F30, ArcAid W127):** drop the
  `cheat` rule from the verdict in both modes (keep parsing and storing `build.cheat`), and where the value is shown,
  say "startup test skipped: yes / no". `VpxScoreIngestService`: match candidates by `vps_game` against
`global_games.vps_id` **first**, falling back to today's name keys (so every v0.2.x companion keeps
working); in a Sanctioned tournament apply the per-game rules the way `engineExcluded` already refuses a
score, returning a new wire status `not_sanctioned` with `reasons: string[]` (the companion maps it to
`rejected` with the reasons in the detail). A refused score still falls through to the Global record when
the device's `globalFallback` allows it. **Store the evidence** on every score, both modes: a
`witness_evidence` table keyed by `score_history.id` (and the global row id) holding the JSON above,
so the runner can review and so Open-mode runners see what Sanctioned would have flagged.

**Runner review.** On the tournament's admin side: per score, the evidence with pass/flag per rule;
per game, the required table and the blessed fingerprint with a "bless the one I just played" button
(**open as Castcade F12**: the column, the rule and the `PATCH` exist; the form field and the button do not; the
companion sends `fingerprint=pf1:<sha256>` from 0.2.14)
(reads the runner's own device's latest evidence). Badges on the board: *sanctioned* when every rule
passed, *flagged* when a rule failed but the score landed (Open mode). Room boards never filter or
re-rank (ADR 0020/0021).

**Catalogue.** `global_games.vps_id` already holds the VPS game id. Add a `global_game_tables`
table (`global_game_id`, `vps_table_id`, `name`, `authors`, `version`, `table_format`) filled by
`VpsImportService` from `tableFiles[]` (it already reads the array for authors and download URLs),
so the runner's "required table" picker lists the game's tables by name, and so the companion's
TableInfo → table id resolution can be served from ArcAid (`GET /api/witness/tables?vps_game=`)
rather than shipped. Also serve the ROM → VPS game map (`GET /api/witness/roms`) seeded from VPS
`romFiles` and the maps corpus' `romnames.json`, corrected by consensus from device reports.

**Where.** Migration (claim the next free number after 183), `src/services/VpxScoreIngestService.ts`,
`src/services/VpsImportService.ts`, `src/api/routes/global.ts` (witness routes), tournament admin pages
in `admin-ui`, `EventDetail.tsx` / rotation game settings for the per-game rules.

**Size.** Medium. **Needed by:** Castcade F3 (companion F1/F2 ship first and work against today's server).

## 12. Script baseline, diff reports and preflight (Castcade F5)

**What.** Per Sanctioned tournament game, the runner uploads the baseline script from their own copy
(stored privately per tournament game, never published, deleted with the tournament; the owner to confirm
the licensing stance in `fairness-and-table-identity.md` §8). `GET /api/witness/preflight?device&vps_table&
script_sha256&fingerprint&...` answers, for the device's routed tournament, the rules that apply, the
baseline's download URL (device-token gated) and the verdict ArcAid would give for the evidence sent, so the
companion can show "will count / will not count, because …" before ball one. `GET /api/witness/score`
carries `script_diff`; the runner review shows the classified hunks; a per-tournament setting
`diff_reports_visible_to: 'runner' | 'participants'` (default runner) controls who else sees them.
Unknown hunks the runner approves are stored against the baseline so the next player is not asked.

**Already sent (companion ≥ 0.2.14, B5.2).** `script_diff`, compact JSON: `{ v, ran: 'embedded' | 'castcade' |
'castcade_edited' | 'foreign', baseline: 'embedded' | 'runner', baseline_sha256, ran_sha256, counts: { allowed,
restricted, unknown }, hunks: [{ at, cls, why, del: [...], add: [...] }], truncated }` (statements normalised and
lower-cased outside strings; at most 3,000 characters, restricted hunks first). It is absent when the script that ran
matches the baseline. Today the baseline is the table's own embedded script; with item 12 it becomes the runner's.
Read it like the other evidence (optional, malformed = dropped, never a 400); until item 12's rules exist it is a
flag for the runner review, never a gate.

**Where.** Same files as item 11 plus a small upload route and storage for baselines (text, ~100–500 KB).

**Size.** Medium. **Needed by:** Castcade F5.

## 13. Runner stage: feature a live player on the runner's stream (owner ask, 2026-10-19)

**What.** The event lobby (item 10's runner side) also shows which checked-in devices are **live**: the
companion's heartbeat gains `live: 'off' | 'recording' | 'streaming' | 'watchable'` and, when watchable, a
feed id. The runner clicks **Feature** on one player; ArcAid stores `tournaments.featured_device_id` (or a
small `event_stage` row with history) and pushes the change on the existing `room:<roomId>` socket channel
and to the companions through `GET /api/witness/checkin` (`featured: bool` in the reply, so the featured
player's companion knows to start or keep pushing its feed). A fixed **stage page** per tournament,
`/stage/:tournamentId` (admin-token gated, meant to be added once to the runner's OBS as a browser
source), renders whichever feed is featured plus the Castcade overlay (player, table, score, ball, Witness
badge, tournament standing). The runner's YouTube or Twitch stream never changes keys; switching players is
a click in ArcAid. Nothing about the video itself touches the ArcAid server: the stage page plays the feed
from the relay Castcade's Phase 4 provides (peer-hosted ruling), ArcAid only says *which* feed.

**Where.** `witness_devices` or the heartbeat handler for the `live` state, `EventLobbyService.roster`,
a tournament admin route, the stage page in `admin-ui` (public-ish route, token in the URL), the checkin
reply shape in `src/api/routes/global.ts`.

**Size.** Small–medium on ArcAid's side; the feed relay and the overlay are Castcade Phase 4 / 4a work.
**Needed by:** Castcade Phase 4. Design context: `docs/design/arcaid-integration-gap-analysis.md` §6
(phases 4a and 4).

## 14. Engine evidence: `engine` on the score call (Castcade F6 / B6, hook 0.4.0)

**Shipped: ArcAid 2.168.0 (PR #377, 2026-10-23).**

**What arrives.** Live-mode scores from companion ≥ 0.2.12 carry one more evidence param, `engine`, compact
JSON: `{ start: <sample> | null, changes: [<sample>…] }`, each sample `{ t, difficulty, slope_min, slope_max,
physics_set, gravity, friction, elasticity, elasticity_falloff, scatter, nudge_time, nudge: { xmax, ymax, xgain,
ygain, dead_zone, tilt } | null }` (four decimals; a field is `null` when that read failed inside VPX). `start`
is what VPX had in force when the game started; `changes` are the samples the hook wrote during the game (it
samples at every key-down and writes only on change). Read it the way the other evidence is read
(`parseWitnessEvidence`: optional, malformed = dropped, never a 400); a cabinet never sends it.

**What it is for.** The ini says what VPX *loaded*; the tweak menu and a community build's own pages change
difficulty, slope and nudge in memory and write nothing to disk until the player saves. `engine` is the only
evidence of the values the game was actually played under.

**Sanctioned rule (`evaluateSanctioned`, same pure function).** When `engine` is present and the tournament
is Sanctioned:
- `changes` non-empty ⇒ fail, reason `engine_changed` ("physics or difficulty changed during the game").
- `start.physics_set` ≠ 0 ⇒ the existing stock-physics rule applies to it (a global physics set in force).
- `start.difficulty` must equal the table file's difficulty (`vps_table` row / `table_sha256` baseline when
  known) unless the rules allow a difficulty override — the same `difficulty_override` rule the `ini` object
  already feeds, now checked against the live value.
- `start.nudge.tilt` is the live tilt sensitivity: apply `min_tilt_sensitivity` to it in preference to the ini's
  `TiltSensitivity` when both are present (the ini may be stale by one session).
- Absent `engine` on a live-mode score is "unverifiable, skipped", never a failure (hook < 0.4.0).

**Trail and UI.** Store the raw `engine` with the other evidence on `witness_evidence`; the Integrity panel's
evidence review shows "In the game: difficulty 20%, slope 6.50°, tilt 400" and, when `changes` is non-empty,
"changed during the game" with the last values. Badge text unchanged.

**Correction (Castcade B6.2, 2026-10-25; ArcAid side is F10, shipped in ArcAid 2.170.0, PR #379).** Companion 0.2.12 sends `difficulty` on VPX's
script-API scale, **0–100** (Medieval Madness: table file 0.5, `engine` 50); from 0.2.13 it sends 0–1 like the
`ini`. ArcAid reads a `difficulty` above 1 as a percentage (÷100), in both `start` and `changes`, so the rule and
the panel are right for 0.2.12 companions still in the field and for the rows already stored.

## 15. Score plausibility: `score_plausibility` on the score call (Castcade B6.1)

**Shipped: ArcAid 2.170.0 (PR #379, 2026-10-25; ArcAid W41).**

**What arrives.** Live-mode scores from companion ≥ 0.2.13 carry `score_plausibility`, compact JSON:
`{ samples, gcd, step, off_step, largest: { points, t, ball } | null, flag }`. `samples` is how many times player
1's score changed during the game; `largest` the biggest single upward jump (`t` seconds since the table loaded);
`gcd` the greatest common divisor of every upward jump; `step` the step the jumps were checked against (10 for ROM
games, `null` for original tables); `off_step` how many jumps were not a multiple of it; `flag` a sentence when
`off_step` > 0, else `null`. Read it like the other evidence (`parseWitnessEvidence`: optional, malformed =
dropped, never a 400); a cabinet never sends it.

**What it is for.** A memory editor that writes a score shows up as one jump. No ceiling is applied (the maps carry
no award values; a hand-written per-game maximum was ruled out, owner 2026-10-25), so `largest` is a number for a
runner to read, and the only thing flagged is a jump off the ROM's step of 10.

**Flag only, never a gate (owner ruling 2026-10-25).** No Sanctioned rule reads it and no board, rank or ingest
decision changes on it. Store it with the other evidence on `witness_evidence`; the Integrity panel's evidence
review shows "Score: 414 changes, largest jump +11,450,000 on ball 2, all in steps of 10", and, when `flag` is set,
the flag in the panel's warning style. Badge text unchanged.

## 16. A quit game: `quit` and `quit_ball` on the score call (Castcade B16)

**Owner ruling 2026-10-27:** a game the player quits before game over still posts and counts, and the board marks
it as quit. In a limited-attempts tournament it uses its attempt either way (a quit must not buy a free retry).

**What arrives.** From the companion release after 0.2.17, `/api/witness/score` may carry:

- `quit=1`: the game was quit before game over (live mode: the table closed mid-game, `reason=shutdown`; basic mode:
  the `.nv` at exit says the game was still running, `reason=exit_sample`).
- `quit_ball=<n>` with `quit=1`, when the machine reports the ball in play (1–10). Absent on Stern SAM (no ball in
  NVRAM) and on machines whose map has no current ball.
- `quit=0`: the game reached game over.
- Neither: unknown (basic mode on a map with no `game_over`). Read it as today.

Optional like the other evidence: malformed = dropped, never a 400; a cabinet never sends it.

**What to do.** Store both on the score's observation or evidence row. Where the board shows a desktop score, mark a
quit one: "quit on ball 2", or "quit" with no ball. Badge, never gate: no rank, filter or ingest decision changes on
it. The Integrity panel shows the same line. Older companions send nothing; their scores read as unknown.

## 17. A `vps_game` that matches no open game: fall back to the ROM's game (Castcade B19)

**What happened (Krobs, Arcaid Witness Demo, 2026-10-29).** Three Tron games went to the Global Scoreboard as
`start not reported` and used three attempts. The companion's start call (`GET /api/witness/attempt`) carried the VPS
game its file-name match had chosen, VPS's 2016 original "TRON Legacy" (`pif7TsS27U`); the score call, re-matched by
ROM, carried the licensed game `akYNyhNO`. `VpxScoreIngestService.match` tries the catalogue game named by `vps_game`
first and consults the ROM (`catalogueGameForRom`, W12) only when the catalogue does not know that VPS id at all, so
the start matched nothing (the name fallback loses on "Disney TRON Legacy (Limited Edition)" vs "tron legacy") while
the score matched the room game by catalogue id. Companion B19 fixes the start call's identity; this is the server
half that would have saved the attempts anyway.

**What to do.** In `match`, when the `vps_game` catalogue game yields no open game, try the ROM's catalogue game
(`rom`, through `global_game_roms`) before the device-name fallback, on both the start and the score call. Answer the
start call with the same miss reason the score call records (`notCounted` / `reason`), so the companion can show why
a start counted nowhere. Badge, never gate: this widens matching, it refuses nothing.

## 18. The score answer names the tournament that took the play (Castcade D1.7)

**Why.** The companion records every session (D1.2) and keeps the newest three; a session holding a score that a
Sanctioned tournament took is never pruned until that tournament closes (owner ruling 2026-10-25). Today's score
answer says `ingested` and the game's name, never which tournament took it or in which integrity mode, so the
companion cannot tell a Sanctioned recording from any other.

**What to add** to the `GET /api/witness/score` answer, additive and optional (older companions ignore it):

- `tournament`: `{ id, name, integrity_mode, closes_at }` for the FIRST landing (the one the top-level `status`
  describes) whenever that landing is `ingested` or `duplicate` in a tournament: `id` the tournament's id, `name` its
  name, `integrity_mode` `open` or `sanctioned` (ArcAid ADR 0027), `closes_at` the ISO time the tournament stops
  taking plays (its end or its check-in close, whichever ends play), or `null` when it has no end date.
- The same object on each `landed[]` row (W37) for plays tried in several tournaments.
- Nothing when the play went to Global or nowhere.

**What the companion does** (D1.7, companion 0.2.22): the recording manifest's `score_posted` line carries
`sanctioned: true` and `tournament: { id, name, closesAt }` when `integrity_mode` is `sanctioned`; retention keeps
that session while `closesAt` is in the future or `null`, and prunes it by the normal rules afterwards. Badge, never
gate: nothing on the board changes.

(Item 19, the Sanctioned "trusted build" rule, is Castcade F17 and waits on the sanctioned-build design, I1/I4.)

## 20. A known `vps_game` must not lose to a name match (Castcade F22)

**What happened (owner's rig, 2026-11-01T07:15Z).** One Freddy – A Nightmare on Elm Street game (ROM `freddy`, score
159,846,020, read at close) went to `GET /api/witness/score` with `vps_game: "SrcagQN8"` (the VPS game, resolved by the
companion from the ROM and the file) and `rom: "freddy"`. ArcAid answered: *no open game or catalogue entry matched this
table: "Freddy A Nightmare on Elm Street (Gottlieb 1994)" matches 2 catalogue games*, and the score was skipped. The
catalogue holds two rows that answer to that name (a duplicate import, or the 1994 Gottlieb game beside the 2025
original "Freddy's Nightmares"), and the name fallback refused to choose, although the VPS id and the ROM both name
one game.

**What to do.** In `VpxScoreIngestService.match` (and the start call, item 17), resolve in this order and stop at the
first hit: the catalogue game whose `vps_id` equals `vps_game`; the ROM's catalogue game (`global_game_roms`); the
device-name match. A name match that finds several rows must not override an earlier unique hit, and when two
catalogue rows share one `vps_id` the admin UI should show them as a duplicate to merge. Answer the miss with the
reason, as today. Badge, never gate: this widens matching, it refuses nothing.

**Shipped in ArcAid 2.301.1 (W137, #569, 2026-12-02).** A unique approved catalogue row whose `vps_id` equals
`vps_game` is the Global landing. Inside one tournament, when several open games match, the one linked to that row
breaks the tie. A desktop table name is also read with `_` as a space, never for a ROM id (F42). **Still open (F22):**
two approved rows that share one `vps_id` fall back to the name match. The admin UI should show them as a duplicate
to merge.

## 24. Log pull for desktop devices (Castcade E8 / F27; ArcAid W99, ADR 0040)

ArcAid's log pull (branch `feature/witness-logs-and-self-update`, 2.246.0, not merged on 2026-11-13) is for cabinets:
`logsSupported()` in `src/utils/witnessVersion.ts` returns false unless `device_type` is `atgames`, and ADR 0040 puts
Castcade out of scope. The owner asked on 2026-11-13 for testers' Castcade logs through the same path.

**What the companion does from 0.2.41 (E8), to the contract as built on that branch:**

- reads `logs` (32 lowercase hex) on the heartbeat answer; one answer per id;
- `POST /api/witness/logs?device=<id>&request=<id>` with `x-witness-token`, body one uncompressed ustar archive
  (`content-type: application/x-tar`), at most 12 MB: `manifest.txt`, `companion.log`, `companion.log.1`,
  `vr-layer.log`, `vr-layer.log.1`, `vr-report/<newest>.md` + `.json`, `journal/<six newest>.jsonl`;
- on a failure, `GET /api/witness/logs/fail?device&request&reason` with `collect_failed` or `upload_failed`.

**Asked of ArcAid:**

1. Let a `desktop` device answer: `logsSupported` true for it, Get logs enabled in `WitnessDeviceSupport.tsx`. The
   companion sends no `v` on its heartbeat (a version there would meet the cabinet update offer); if a minimum
   build is wanted, say which parameter carries it. A request to a companion before 0.2.41 expires unanswered.
2. The owner's ask is to "just grab" a tester's logs. As built, the tester presses Get logs, then Send to Arcaid
   support. Decide whether that stays (two presses by the tester, their consent each time) or whether a Super
   Admin may request a bundle from a device whose player opted in once.

No change to the upload route, the tar check or the storage.

**From the app (Castcade E8.3, 2026-11-24; nothing asked of ArcAid).** ArcAid answered point 2 for cabinets with W105
(2.249.0): `GET /api/witness/logs/request?device` on the device token makes the player's own request marked share
on receipt, and the bundle is in the Super Admin's list when it arrives. The route takes any device that
`logsSupported` allows, so a Castcade PC too. The companion's **Settings → Send logs to Arcaid support** calls it and
uploads to the id it returns, at once (not at the next heartbeat). What the companion relies on:

- `200 {status: 'requested' | 'pending', id}`; `429 {code: 'LIMITED'}` (one device-started request per device in 10
  minutes, counted from the newest such row whatever its state, unless one is still pending); `400 {code:
  'LOGS_UNSUPPORTED'}` (a device row that is not `desktop`: a pairing from before #363, fixed by pairing again);
- a pending request is answered with its own id again, so an upload that failed on the network is sent again to the
  same request; the companion sends `logs/fail` only for a refusal of the bundle itself;
- the bundle carries no note: `sendToSupport` gets `null` from the on-receipt path. A note typed in the app would need
  a `note` parameter on this route (not asked for).

**The bundle is wider from Castcade E8.4 (2026-11-24, owner).** The same tar, to the same route, also holds
`vpx/VPinballX.ini` (VPX's settings file, secret-looking values removed), `vpx/vpinball.log`, `vpx/crash.txt` and
`vpx-stream-<match|play|watch>.log`. Nothing in the route, the tar check or the storage changes.

**Asked of ArcAid (one line of wording, Castcade F37):** the sentence under **Send to Arcaid support** for a
Castcade PC in `WitnessDeviceSupport.tsx` reads "Sends Castcade's logs, its VR layer log and recent table journals
from that PC to the Arcaid team." It is the player's consent line, so it should name what is new: Visual Pinball's
settings file (VPinballX.ini), its log and its last crash report. ADR 0040's amendment lists the same four items.

## 25. Midnight Madness: a tournament option, refuse or flag (Castcade B26.6 / F29, owner ruling 2026-11-22)

**Live in ArcAid 2.300.0 (2026-12-02).** PR #571 (W123.1) stores both params and marks the score; PR #572
(W123.2, with ArcAid ADR 0050) is the tournament's box, off by default. The companion sends its half from 0.2.49;
scores ArcAid took before #571 was live kept neither param and cannot be flagged.

**The ruling.** "I want for both Cabinet witness and desktop witness to have the option in the tournament config to
refuse or flag (check box to refuse, not checked means flag only) Midnight Madness scores. This will be based on
device time for the score submittal, and if the game start to game end window included midnight, for games that have
this option. Eventually though, I want to be able to inspect whether or not the option is disabled, and if so,
midnight scores will be permitted." A refused game still uses its attempt on a Limited-attempts board (same day):
otherwise a player who sets the PC clock to 23:58 can void a bad game.

**Why the clock.** Some 1995 to 1997 Williams / Bally WPC machines start a one-minute multiball when the machine's
clock passes midnight during a game. PinMAME takes that clock from the device (`wpc_systime()`: `time()` then
`localtime()`), so it is each device's own local midnight, and a player can bring it on by setting the clock.

**What arrives on `GET /api/witness/score`.**

- `utc_offset`: an integer, the device's offset from UTC in minutes EAST (Los Angeles in winter `-480`), read at the
  game's start. Sent with every score by companion ≥ 0.2.49, in both modes. The cabinet app sends it, when
  known, from 1.2.0 (F32): the launcher's timestamps carry the offset. Not yet seen on a real cabinet (F32.1).
- `midnight`: compact JSON, only from a rig that knows something: `{ "setting": "on" | "off", "adjustment":
  "A.2 14 Special Mode", "ran": true | false, "ran_span": true }`, each part present only when known. `setting` is
  the operator adjustment as it reads in the NVRAM bytes the score came from (today `congo_21` and Johnny Mnemonic;
  confirmed on the owner's rig for `congo_21` on 2026-11-21). `ran` is the ROM's own audit of the mode going up
  during the game (live mode on a ROM with that audit; from basic mode only `false`, when the audit did not move
  while the table was open); absent means not monitored, never "did not run". `ran_span`: the audit went up between
  two readings that hold this game and possibly others, so it cannot be placed in one game (the companion's basic
  mode, where the span is the whole sitting and only its last game is posted; a cabinet whose readings do not
  separate two games).

Read both like the other evidence (`parseWitnessEvidence`: optional, malformed = dropped, never a 400).

**Where a cabinet gets it (found 2026-11-22; the app's half is F32).** The cabinet app has no NVRAM, but the
ScoreServer in the Legends Unchained build decodes it and writes a state file beside the score file the app already
reads: `external/vpx-<slug>/scoreserver/vpx-<slug>.json`. On a ROM table whose map has audits that file holds
`audits.entries[]` (`group`, `label`, `value`) with its own `timestamp`, rewritten at game start, at game end and at
other moments. A tester's WHO dunnit file of 2026-08-22 has `B.4 FEATURE AUDS.` / `SPECIAL MODES` = `0`. Legends
Unchained's own maps package (2026-10-28) has that audit for all five Midnight Madness titles in its catalogue
(`congo_21`, `dh_lx2`, `jm_12r`, `nbaf_31`, `wd_12`; Junk Yard is not in the catalogue) and the enabling adjustment
for Johnny Mnemonic only, so `setting` arrives from a cabinet on that title alone. The app samples the file as it
changes, and a game whose reading before and reading after differ is a game the mode ran in. `utc_offset` is the
offset on the launcher's session journal times. Not confirmed: that today's launcher still writes the block (the
samples are from August), that the audit counts Midnight Madness (the same open check as on desktop, B26.1), and that
the cabinet's PinMAME clock is the local time the launcher stamps. One game of Congo across the cabinet's midnight
answers all three.

**The rule.** For a game of a Midnight Madness title, with `utc_offset` present: local time = UTC + `utc_offset`
minutes; the game is a *midnight game* when a local 00:00:00 lies in [`started`, `ended`]. Then:

- the tournament's box unchecked (the default): the score lands as ever, flagged "in play at the device's midnight";
- checked: the score is kept off that tournament's board, answered like a Sanctioned refusal (`not_sanctioned` with
  the reason in `reasons`, which the companion already shows) and falls to the player's Global record. The attempt
  the game used stays used.

The option is its own switch on the tournament, usable in Open play and in Sanctioned play (confirmed by the owner
2026-11-24: not a Sanctioned rule, since Sanctioned play refuses every score without evidence, a cabinet's among
them). No `utc_offset` (an older
companion, a cabinet app before 1.2.0): the game cannot be checked; say so on the trail, refuse nothing.

**Which titles.** Congo, Dirty Harry, Johnny Mnemonic, Junk Yard, NBA Fastbreak and WHO dunnit (a players' list;
no official one was found; the maps corpus has the mode's audit for five of them, not Junk Yard). Match on the
catalogue game the score resolved to, with the ROM family as the fallback (`congo_*`, `dh_*`, `jm_*`, `jy_*`,
`nbaf_*`, `wd_*`): a cabinet's `rom` can be free text.

**The counter in the rule (proposed 2026-11-22, when the owner asked for the mode itself to be detected on both
producers; confirmed by the owner 2026-11-24).** `midnight.ran` `true` makes a game a midnight game whatever the clock says: it
covers a cabinet whose time zone is wrong and a score with no `utc_offset`. `ran_span` and an absent `ran` decide
nothing: the clock rule above stands. `ran` `false` clears a game the clock rule caught (owner 2026-11-25), on all
five titles that send `midnight`; Junk Yard sends none, so the clock alone decides there. The counter has been seen
going up with the mode on `congo_21` only (B26.1). The clock rule reads the device's own times, with no
`clock_offset` correction (§27): a changed PC clock is what it is there to catch.

**Later, the owner's end state.** `midnight.setting` `off` permits a midnight game. The companion sends it now so the
switch is one line when the owner wants it. Store `midnight` whole and show it on the Integrity panel.

**What would make the cabinet's reading as strong as its score (an ask of Legends Unchained, not a dependency).**
The state file is unsigned and holds only the latest reading. Three additions, in order of value: (1) in the signed
`game_end` record of each game, the audits that changed during that game (`label`, before, after), which joins the
`adjustments` field of the Record Proposal v1 and needs no sampling by the app; (2) the A.2 "Special Mode"
adjustment in their Congo, Dirty Harry, NBA Fastbreak and WHO dunnit maps (Castcade has it for `congo_21`: two bytes
at NVRAM 7265, 1 = YES), so the setting is read on a cabinet; (3) a fixed emulated clock for tournament play, which
prevents the mode outright: PinMAME's source has one since 2026-09-28 (`rtc_set_start` in `src/timer.c`, B26.2),
and whether their libpinmame build exposes it is not known.

## 26. The cross-device approved catalogue (Castcade B29 / F31, owner rulings 2026-11-22)

**Not built.** One list of tables that count on cabinets and on PCs alike, so a cross-device tournament needs no
setup from a player and one choice from a runner.

**What it is built on.** The Legends Unchained manifest ArcAid already imports. Read on 2026-11-21, its 377 entries
each carry `tableFileUrl` (a link to the author's file, mostly VPUniverse and VPForums; nothing is redistributed, the
player downloads it), `tableChecksum`, `tableVpsId`, `romVersion`, `romFileUrl`, `romChecksum`, `configVersion`,
`repoConfigChecksum`, and for 19 tables a `diffFileUrl` patch. Ask Legends Unchained before building on it.

**The rulings.**

1. The cabinet's shipped config is the baseline; the PC is checked against it (the cabinet rebuilds its ini at every
   launch and the player cannot change it). Known conflict: cabinets ship `PBWAccelGainX/Y` 230 / 630, the Sanctioned
   default caps a PC at 150.
2. A PC file passes on the exact checksum OR on the playfield fingerprint (a re-saved or VR-edited copy of the same
   table passes; a moved flipper does not).
3. A cabinet score passes now on the catalogue slug and ROM; it is tightened when the cabinet reports file hashes
   (W15, or the signed record's `table_md5` / `config_version`).
4. A pilot of about 20 of the most played tables first (Castcade B29.1 has the candidates).

**What ArcAid adds per entry.** The manifest's table identity (W88); a blessed playfield fingerprint, taken from the
first PC score whose file matches the manifest checksum (the companion will send `table_md5`, B29.3); a check of what
the cabinet bundle changes against the author's file (ini keys, a replaced `table.vbs`), sorted into neutral or
touches play. The tournament form picks an entry, which sets the required table, fingerprint and ROM.

**Not known yet (Castcade B29.2).** What the 19 patches do; whether `tableChecksum` is of the download or of the
`.vpx` inside an archive; whether the cabinet's VPX fork and desktop 10.8.0 play the same physics for one file.

## 27. Several players on one PC: Playing as (ArcAid W131, ADR 0045; Castcade B34)

**Built in ArcAid, server side (2.286.0 to 2.291.0); nothing more is asked of ArcAid.** A family can now put
several Arcaid accounts on one paired device. Each game is credited to whoever was "Playing as" when the game
STARTED, and a game credited to the wrong person can be moved to the right one when both agree (Account Settings →
Arcaid Witness devices). Design: ArcAid `docs/shared-device-plan.md` (§4, §5, §8).

**The companion's part (asked of Castcade, all optional and additive; a companion that sends none of it behaves as
today):**

1. **`clock_offset=<seconds>` on every call** (pair, heartbeat, check-in, attempt, score, logs): integer seconds to
   ADD to the PC's clock to get the server's. The pair, heartbeat, check-in, players and play-as answers carry `now`
   (server unix seconds) to work it out from; recompute it on each of them. Malformed or more than 10 days is ignored, never a 400. **This is the switch:**
   ArcAid refuses a second player on a device (`DEVICE_NOT_READY` on Add a player) until one of its calls has carried
   a valid `clock_offset` (ruling 5), so a companion that never sends it can never be shared.
2. **Show who is playing.** On a SHARED device only, the heartbeat, check-in, players and play-as answers carry `playingAs`
   (a display label) and `playerSlot` (8 lowercase hex). Neither field = not shared: show nothing. A switch made on
   arcaid.app reaches the companion in its next answer.
3. **A Playing as picker in the companion.** `GET /api/witness/players?device&token` answers `playerCount`,
   `player<N>Slot`, `player<N>Name`, `player<N>Playing` (`"1"` / `"0"`); `GET /api/witness/play-as?device&token&slot=<slot>`
   switches (`400 {code: 'NO_SUCH_PLAYER'}` for a slot not on the device). Switch between games: a game already
   under way stays with whoever was playing when it began.
4. **`player=<slot>`: optional, and only for a switch made IN the companion.** Changed 2026-11-28 (ArcAid W131.5):
   ArcAid lets a device's `player=` win over every other rule, including its own sessions, so a slot learned from a
   heartbeat answer is up to one heartbeat late after a switch made on arcaid.app, and a game started in that gap would
   go to the previous player. The cabinet (Arcaid Witness 1.2.0) therefore sends no `player=` at all. Castcade may
   skip it too: without it, ArcAid uses the game's own attempt (`attempt=<key>`, already sent by the companion,
   decided by the session open when the start call arrived), then the session open at the game's start on the server
   clock (needs `clock_offset`), then the session open when the score arrived. If Castcade sends it, send only a
   slot the companion itself switched to (its own play-as call) since the last answer it read, never one read back
   from an answer.

**Why the companion is the easy case.** Its game-start attempt call is live, so ArcAid already knows who was
playing when each game began; `clock_offset` matters mostly as the switch in point 1 and for a score whose start
call never arrived. The cabinet (Arcaid Witness 1.2.0, ArcAid W131.5) reports after the fact, so it relies on `clock_offset` and sends no
`player=`.

## 28. A ghost challenge: a recorded game sent to a player (Castcade A19, ADR 0016; WORK F44)

**Not built; not opened in ArcAid's tracker yet. Asked after Castcade's file version works on two PCs (A19.7).**

Castcade records a player's whole game as one file, `.castghost` (a tar: a manifest, the table's state stream, the
table sound and, when the player chose it, their voice; 30 to 120 MB a game; `docs/design/ghost-match.md` §4). Another
player later plays a match against it with nobody else online. Version 1 passes the file by hand. This section is what
makes it "challenge a friend" inside the two apps. Owner rulings 2026-12-12: the package lives in **a storage bucket,
not on the ArcAid server**; the form on the server is **a Throwdown**, never a new entity (ADR 0002, ArcAid ADR 0018;
ArcAid's own item A11 "Duels" is the same storage question).

1. **The challenge is a Throwdown.** Created by the recording player's companion or from arcaid.app, for the game the
   ghost was recorded on. The recorded game's score is the creator's score in it (it already posted as a Witness score;
   the Throwdown takes that score, it is not sent twice). The challenger's score arrives as any Witness score.
   "Challenge back" is the existing rematch. A window of up to 7 days exists today (`ThrowdownService`); a ghost
   challenge wants up to 30.
2. **A ghost attached to a Throwdown.** A row per package: Throwdown, owner (the device's canonical user), ghost id,
   size, sha256, the manifest's table identity (title, VPS game, ROM, the stream's part count and hash, the Castcade
   VPX build), state (`pending` → `ready` → `expired`), created and expiry times. The table identity is shown on the
   Throwdown page so a challenger knows which table file and build they need before they download 100 MB.
3. **The bytes go to a bucket, never through the app server.** An S3-style bucket (Cloudflare R2, Backblaze B2 or
   Hetzner Object Storage; ArcAid's notes already name these for backups). Device-authed routes, the same token as
   every `/api/witness/*` call:
   - `POST /api/witness/ghosts` `{throwdown, ghostId, bytes, sha256, table…}` → an upload id and signed part URLs
     (multipart, parts of 8 to 16 MiB, so no request nears Cloudflare's 100 s cut or a body limit);
   - `POST /api/witness/ghosts/<id>/complete` → ArcAid completes the multipart upload and marks the row `ready`;
   - `GET /api/witness/ghosts/<id>/download` → a short-lived signed GET URL, for a device whose user is on the
     Throwdown (or anyone holding the code, for an open ghost: Castcade A19.12).
   Limits ArcAid sets: bytes per package (suggest 300 MB), packages per user per day, a bucket lifecycle rule that
   deletes at expiry. The companion verifies the sha256 and the manifest's signature after the download.
4. **Getting there from a link.** The Throwdown page gains "Play in Castcade": `castcade://ghost/<throwdown code>`
   (the join page pattern of §4a). The companion resolves the code to the ghost id through the download route.
5. **Telling the challenged player.** "The link IS the notification" stays true for a challenge sent to nobody in
   particular. For a challenge addressed to a friend (`@username`, the roster of §3): one notification through
   `NotificationService` with a new opt-in type, the pattern of `WitnessPlayMoveService` (`notifyRequest`).
6. **The player's voice.** The package may hold the recording player's voice. Deleting the Throwdown, the account or
   unpairing the device deletes the bucket object; the Throwdown page says a voice track is inside.
7. **Later (Castcade A19.9, A19.10):** the challenger's reply is itself a package (Rally), attached to the rematch.

## 29. Held controller tilts: `nudge` on the score call (Castcade B7.3)

**Built in Castcade, not released; not built in ArcAid.** Until ArcAid reads it, the parameter is ignored.

**What arrives.** Live-mode scores carry `nudge`, compact JSON, always with `v` (1) and `state`:

- `measured`: the controller was read during the game. `play` (seconds of play, a match's waiting time left out), `seen`
  (0-1, the share of it the controller was read), `holds` and `held` (how many tilts were held for 0.5 s or more, and
  their seconds in all), `top` (the five longest: `ball` or null, `t` seconds into the game, `s` seconds held, `x` mean
  push as a multiple of the pull of a 6.5 degree slope, `up` its part up the table), `idle` (holds with no score change
  and no button press in them: a controller put down), `nudges` and `hardest` (the shorter pushes), `flag` (one sentence,
  or null).
- `off`: VPX takes no nudge from an accelerometer. `unsupported`: VPX reads the controller in a way Castcade does not
  follow (`InputApi` other than XInput, or a VPX that is not 10.8.0). `no_pad`: no controller answered. `failed`: the
  reader did not run. Each with `why`.

Absent: basic mode, an older companion, a cabinet. Read it like the other evidence (`parseWitnessEvidence`: optional,
malformed = dropped, never a 400). **Only `measured` with a `seen` near 1 and no `holds` means "no held tilt"**; every
other state, and an absent parameter, means "not checked" and must be shown as that.

**Flag only, never a gate**, as `score_plausibility` (§15): store it on `witness_evidence`, show it on the Integrity
panel. A Sanctioned-play limit (WORK B7.4) waits for probe runs from other players and controllers: the cutoff comes
from one player, one controller and one table. Pushes shorter than 0.5 s, repeated, are not caught.

## Not asked of ArcAid

- No media, TURN or SFU on the ArcAid server (peer-hosted by ruling). A ghost package (§28) is stored in a bucket and
  moves over signed links; ArcAid keeps the record, never the bytes.
- No subscription or paid-tier gate (none exists in ArcAid; the handoff doc's assumption was wrong).
- No new "Challenge" entity, page or clock (ADR 0002 / ArcAid ADR 0018).
- No change to the cabinet Witness app for Castcade.
