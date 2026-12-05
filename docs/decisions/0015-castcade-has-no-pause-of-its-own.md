# ADR 0015 — While Castcade runs it watches: no pause of its own, Quit as on the cabinet

**Status:** Accepted (2026-12-04)
**Owner rulings:** 2026-12-04, while B37 put ArcAid's Pause to practice on Status: "this shouldn't be 'stop watching'
and instead should be like a close/exit stop Castcade processes. Same as exiting from system tray. It mirrors the Arcaid
Witness. If they truly want to stop watching this game, they need to pause attempts, or change in Arcaid the 'where do
scores post to'."
**Builds on:** ADR 0003 (Castcade is the desktop Arcaid Witness). **Code:** WORK C21, B37 (PR #160, 0.2.54):
`renderer/src/views/Status.tsx` `quitCastcade`, IPC `app:quit`, `main/tray.ts`.

## Context

Castcade had a Pause of its own (Status and the tray) that stopped the witness without quitting. What it did to a game
was unclear to players (Misterskinner 2026-12-01: "There may be sessions I don't want counted if I'm just messing
around"): a patched table journals every game whether Castcade watches or not, and live mode posts the current VPX
process's games it has not posted when watching starts again, so a game played during the pause could still count,
late. ArcAid since 2.266.0 has a real answer to "this game should not count", Pause to practice (ArcAid ADR 0043), and
since 2.296.0 Castcade can press it per table (B37). Two different pauses on one screen invited confusion. Arcaid
Witness on a cabinet has no pause, only Force stop.

## Decision

1. Castcade has no pause of its own. While it runs, it watches.
2. The Status button that was the pause is **Quit Castcade**: the same orderly quit as the tray's Quit Castcade
   (with its question when a lobby is open or a game of a match is being played), the twin of Arcaid Witness's Force
   stop.
3. A player who does not want a game to count presses **Pause to practice** on that table (Status, the web card, the
   cabinet), or changes in ArcAid where the device's scores post.
4. A quit is not a promise that nothing counts: games journaled while Castcade was closed are posted when it starts
   with that VPX still open (by design, `posted-games.ts`). The words for "not counting" belong to ArcAid's Pause to
   practice only.

## Consequences

### Easier
One meaning of "pause" (ArcAid's, about attempts); the PC and the cabinet behave alike; no state where Castcade runs
but sees nothing.

### Harder
A player who wanted Castcade quiet for a while without quitting has no switch; they quit and start it again.

### Locked out
A watch/stop-watching toggle in Castcade; any Castcade control that claims a game will not count.
