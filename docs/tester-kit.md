# Castcade tester kit (v0.2.18, October 2026)

Everything a tester needs on one page. The full guide with details and troubleshooting is
[`phase-2-witness.md`](phase-2-witness.md); this page is the short version to send with the invite.

## The ask (about 15 minutes)

Install a small tray app, pair it with your ArcAid account, play one game of pinball to the end, quit the
player, and tell us what happened. No table file and no setting of Visual Pinball, PinUP Popper, B2S or DOF is
changed; step 5 adds one script file beside each table and one in VPX's `scripts` folder. On a cabinet, use
[`tester-kit-cabinet.md`](tester-kit-cabinet.md) instead of this page.

## What you need

- Windows 10 or 11, 64-bit; **Visual Pinball X 10.8.0** with VPinMAME; launched any way you like (PinUP
  Popper, Pinball X/Y, Baller Installer, or just the editor).
- A **ROM table** with a *last game* map. Known good: **Monster Bash** (`mb_106b`), **Medieval Madness**
  (`mm_109c`), **Tales from the Crypt** (`tftc_400`). Classic Williams/Bally WPC, Data East and
  Sega/Whitestar tables are safe bets. Stern SAM tables post their scores, and from 0.2.55 a match
  on one passes its turns on its own; Stern SPIKE tables post nothing. Original
  (non-ROM) tables post nothing before hook 0.5.0 (WORK C1.1); from it, **Patch my tables** also patches the
  JPSalas-style, Scorbit-anchored and ScoreServer originals (recipes B, C, D) and they post live; other
  originals are listed as skipped.
- An **ArcAid account** at <https://arcaid.app> that is a **member of the test game room, Flippin Fear Fest**
  (<https://arcaid.app/arcaid_flippin_fear_fest_26/>); join it there first if you are not in it yet.
- **VR through OpenComposite** (Virtual Desktop or a Quest without SteamVR): in `VPinballX.ini` (the one beside your
  VPX exe, else `%APPDATA%\VPinballX`), under `[PlayerVR]`, set **`AskToTurnOn = 0`**, with VPX closed. At 1 VPX
  shows *"OpenComposite DLLMain ERROR: Cannot init VR: unsupported apptype 3"* at every table start and plays on the
  desktop. Castcade 0.2.51 or later says so on **Status** and the **Match** tab before you start a table.

## Steps

1. **Download** `Castcade-Setup-0.2.18.exe` from
   <https://github.com/mekelburgj20/castcade/releases/tag/v0.2.18> (an installed 0.2.3 or later updates itself: it checks at launch and every 4 hours).
2. **Install.** It is not code-signed yet, so SmartScreen says *Windows protected your PC*: click
   **More info → Run anyway** (the browser may also ask you to *Keep* the file). No admin prompt.
   Castcade starts in the tray (the **C** icon; click the arrow by the clock if Windows hides it).
3. **Pair.** In ArcAid: **Account Settings → Arcaid Witness → create a pairing code**. In Castcade (click the
   tray icon): type the code, **Pair**.
4. **Route it.** Back in ArcAid's Account Settings, your new device is listed: set **Send scores to**
   **Flippin Fear Fest** and its tournament **Flippin Fear Fest 26**. Without this step the score goes to your Global record instead of
   the tournament board.
5. **Patch your tables** (0.2.11 and later). Castcade → **Settings → Import tables for live scores**: **Browse…** to
   your Visual Pinball `tables` folder, then **Patch my tables**. It writes a small Castcade script beside each ROM
   table (the `.vpx` files are never changed; **Remove all Castcade patches** reverts). Without this step only the
   last game of a session posts, and Castcade tells you so when you open a table. From 0.2.17 it skips machines whose
   live score it can't read yet and lists them as "not patched" (0.2.18 also removes an earlier Castcade patch from
   those tables). From the build after 0.2.27 you press it once: tables you add to the folder later are patched by
   Castcade on its own (one balloon within 30 s), the "table not patched" balloon and Status offer **Patch now**, and
   when a score still posts only as the table closes, Status's "Last close" line and `companion.log` say why (not
   patched, this machine's live score can't be read, no recipe, or live mode saw no game end): send that log.
6. **Play one game, one player, to the end** on a ROM table. Let the last ball drain, wait for game over,
   then **quit the player** (Escape → Quit, or your frontend's exit). Do not kill VPX from Task Manager.
7. **Check.** Open Castcade → **Status**: **Capture: live** while a patched table is open, *Watching*, *Paired*, your VPX exe, the NVRAM folder, **Sending
   to** showing the room and tournament, and **Last capture** with the table, ROM, score and
   *posted to ArcAid*. Within a minute the score is on the tournament board with the Witness badge.

## Send back

- A screenshot of **Status** after the game (and of anything red).
- The log: in Castcade 0.2.50 or later, **Settings → Send logs to Arcaid support**, one press. On an older
  build, or if that fails, the file `%APPDATA%\Castcade\logs\companion.log` (no token in it).
- Which table and ROM you played, your VPX build (`VPinballX64.exe`, `VPinballX_GL64.exe`, VR...) and
  frontend, and what ArcAid showed.
- If the install itself was a problem (SmartScreen, Defender, antivirus), say exactly what you saw.

## Good to know

- Opening a table from the editor without `-Play` is fine; the capture happens when you close the player.
- Editing a patched table in the VPX editor and saving it copies the Castcade script into the table itself (VPX
  asks whether to update the `.vbs` too; either answer is fine). Games still post. The next time the table opens,
  Castcade shows one balloon and puts a fresh script beside the table. If you see the dialog *"This Castcade patch
  was made for an older version of this table"* more than once for the same table, you are on a build before 0.2.20:
  update Castcade, or Settings → Import tables → Patch my tables.
- Two-player games are skipped on purpose. Games under 20 seconds are skipped.
- *skipped: no map for ROM* means that ROM has no last-game map yet; try one of the known-good tables.
- A balloon *"Castcade could not keep a table patch"* means your antivirus removed the `.vbs` Castcade put beside one
  table (Windows Defender did this to one original table whose own script looks obfuscated). The table still plays,
  in basic mode. To get it live: Windows Security → Protection history → allow that file, then Status → **Patch now**.
- Castcade updates itself from GitHub. When a new version has downloaded, a balloon, a banner in the Castcade window
  and the tray menu offer **Restart and update**: the installer shows its progress for about a minute, then Castcade
  starts again by itself. It never restarts during a game, a match or a 3D watch session (it says what it waits for).
  Quitting does not install it; the next start does, the same way. Coming from 0.2.45 or earlier, the first update
  still installs out of sight when you quit: wait a minute, and Castcade comes back in the tray when it is done.
- Uninstall: Castcade → Pairing → **Unpair**, then Windows Settings → Apps → Castcade → Uninstall.
  Delete `%APPDATA%\Castcade` by hand if you want the settings and log gone.

## Copy-paste invite

> I'm testing a small Windows tray app called Castcade that posts your VPX scores to ArcAid
> automatically (it's the desktop version of the Arcaid Witness). Takes about 15 minutes: install,
> pair with your ArcAid account, play one game to the end, quit the player, send me a screenshot and a
> log. It never changes a table file: it adds one small script file beside each table and one in VPX's
> scripts folder, and one button removes the table scripts again. Steps:
> https://github.com/mekelburgj20/castcade/blob/main/docs/tester-kit.md
> Download: https://github.com/mekelburgj20/castcade/releases/tag/v0.2.18
