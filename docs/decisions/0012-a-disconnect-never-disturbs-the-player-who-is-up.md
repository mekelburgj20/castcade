# ADR 0012 — Another player's disconnect never disturbs the player who is up

**Status:** Accepted (2026-11-24)
**Owner rulings:** 2026-11-24, after a match night where the owner's own link dropped several times while Krobs played
on: "We never want another player's disconnect to cause the active player to have a messed up session."
**Builds on:** ADR 0002 (a match is a Throwdown), the peer-hosted architecture in `CLAUDE.md`. **Code:** WORK A18
(PR #126), the lobby A17 (PRs #127 to #144, `docs/design/alpha-match.md` §11).

## Context

Before A18 a dropped relay link of any player paused the match for everyone, rebuilt the voice and video connections,
and could leave the player who was up with a paused or locked table (match nights of 2026-11-23 and 2026-11-24: one
ArcAid deploy and three host-side closes; later the owner's own network adapter). The player who is up is the one
person whose experience cannot be paused without spoiling the game: their ball is live on their own PC.

## Decision

1. A link that drops is given a grace (5 s, `DEFAULT_DISCONNECT_GRACE_MS`) before anyone is told; within it nothing
   happens anywhere.
2. Only the player who holds the turn can pause their own game by being away. Anyone else who drops is marked AWAY;
   the game waits for them only at their own turn, and the lobby's PC can play on without them.
3. Media is never rebuilt for the player who is up because someone else dropped: their voice, picture and 3D
   connections with the others stay as long as those connections themselves are up.
4. A player who is up and out of reach but still seen playing (their picture or 3D still arrives) is never forfeited by
   a clock: the lobby's PC is asked whether to keep waiting, end their ball at the score as it stands, or play on.
5. The same holds when the arbitrating PC (the host, the lobby's PC) is the one away or restarting: the ball in play
   goes on, its end is kept and counted once when that PC is back.

## Consequences

### Easier
Testers on unreliable connections can play; a blip on a watcher's PC is invisible to the player.

### Harder
Every change to the match engine, the shell or media must be checked against this rule; the reviews of A17 and A18
each tested it explicitly (`match-host-lobby.test.ts`, `lobby-away.test.ts`, `lobby-restore.test.ts`).

### Locked out
A global pause on any disconnect; rebuilding all media on a reconnect; a turn clock that forfeits a player who is still
seen playing.

## Alternatives rejected

- **Pause everyone until the link is back** (the pre-A18 behaviour): fair on paper, spoils the live ball of the player
  who is up, and the owner ruled it out.
- **Forfeit by clock alone**: a player whose control link dropped but who is visibly playing would lose a ball they
  are in the middle of.

## Amendment (2026-12-07): a player who drops is out after 30 seconds, or sooner by hand

**Owner ruling, 2026-12-07:** "When in a match with (example) three players, and one player drops either expected or
unexpectedly, match needs to continue between two players no problem. Currently, if someone drops and it is their
turn, it messes up the match because it's waiting on their turn. Castcade should auto remove them from the match after
a disconnect (or some other indicator) of about 30 seconds. This gives them time to rejoin within 30 seconds if it was
a simple blip. The other players or the lobby host should be able to manually drop player - mid-match - as well."
**Code:** A18.2 (`companion/src/match/host.ts` `reviewDrops`, `dropPlayer`; `docs/design/alpha-match.md` §11.8b).

6. **The drop clock.** A player of the game being played whose link to the lobby's PC has been down for 30 s
   (`DEFAULT_DROP_AFTER_MS`, counted from the moment the link went, A18's 5 s grace included) is out of that game: the
   lobby's PC logs a FORFEIT with the reason "no link for 30 seconds". It runs wherever the turn is: a player who drops
   while waiting is out before their turn comes, so it is never waited for; a player who is up is out and the turn
   passes at once. A link that is back inside the 30 s changes nothing. Points 1 to 5 stand: nobody is told inside the
   grace; a player who is up and still seen playing (point 4) is not taken out while they are seen (looked at again
   every 5 s); the clock does not run while the lobby's PC is itself cut off, and starts from its return (plus any
   time to return it named). The 3-minute turn clock and Play on without them stay, under the drop clock; the drop
   clock can be turned off (`LobbyOptions.dropMs: null`), and the tests of the clocks under it do so.
7. **A drop by hand.** During a game the lobby's PC, and any player of that game who is not out of it, can drop
   another player of it (the Match tab, or the in-game menu, with a second choose to confirm). A member's drop is a
   request (PARTICIPANT_UPDATE `dropPlayer`); the lobby's PC carries it out as its own FORFEIT, reason "dropped by
   <name>", or answers with the sentence why not. Nobody drops themselves (that is Give up or Leave lobby).
8. **What a drop is.** Exactly a forfeit, as Give up and Play on without them always were: the player's score stays
   as the log has it, the result is posted for everyone with that player's status (`disconnected` when the game had
   paused for their link, `forfeit` otherwise), the others' order, balls and scores are untouched, a game left with
   one player goes on for that player, and the dropped person stays a member of the lobby (in the next game of the
   match again). Every PC writes who was dropped, by whom and why in `companion.log`, and a drop is said on every
   panel's message line for a while.

The wire change is additive and stays **protocol 7**: HELLO_ACK `lobby.dropClock` (who is out in how long, never
logged) and PARTICIPANT_UPDATE `dropPlayer` (never logged). A member whose lobby's PC does not send `dropClock` runs
an older Castcade: its Drop is off with that sentence. An older member ignores both keys, and still sees the FORFEIT.

### Alternatives considered for the amendment

- **Count the 30 s from the end of the grace** (35 s in all): the owner named about 30 s after the disconnect; the
  grace is inside it.
- **Only the lobby's PC may drop**: the owner asked for the other players too; a member's drop goes through the lobby's
  PC, so the log still has one writer.
- **Remove the person from the lobby too**: a blip longer than 30 s would cost them the evening; they stay a member and
  play the next game.
- **A new result status `dropped`**: would change RESULT and ArcAid's side; a drop is reported as the forfeit it is.
