# A PuP pack's picture for watchers (I11.5.2, option b)

Owner 2026-12-06: "Yes, start (b)". The problem (Blood Machines 2026-12-04, Die Hard Trilogy 2026-12-05): while
Krobs plays, the owner's headset shows the owner's own PuP backglass, frozen where it was at the owner's last ball,
and the other way round. A PuP pack is another program (PinUP Player, `PinUpDisplay.exe`), driven by the table's
script through PinUP's own COM object, which the state stream never sees; a watcher's own game is paused, so its
own PuP sits idle, and VPX's `CapturePUP` shows that idle window in the watcher's headset.

Option (b): the player who is up sends the picture of its backglass window (the PuP backglass screen, or a B2S
backglass) as a **second, low-rate video track** in the native video connection that already exists between
every pair of PCs; a watcher's fork draws it where it draws its own captured backglass while it watches. Every kind
of pack, B2S backglasses included; nothing of the watcher's own PuP to restore; about 1 to 2 Mbps more from the
player up to each watcher.

## 1. What is sent, and when

- **The window:** the same list, in the same order, that VPX 10.8 `CapturePUP` searches (`captureExt.cpp:14-18` in
  the fork): `PUPSCREEN2`, `Form1`, `B2S Backglass Server`, `B2S Background`, `B2S DMD`; each matched as a window
  title, then as a window class. One window, the first found; from castcade-video 0.3.1 hidden or not, as VPX's
  `FindWindow`, and what is sent is its **place** on the monitor with every window over it (§8). This iteration sends the backglass only: no topper
  (`PUPSCREEN0`), no PuP DMD screen (`PUPSCREEN1`/`PUPSCREEN5`; I11.5.2.5).
- **When:** while this PC is the player up (`send on`, the same switch as the main track) and the window exists.
  Nothing is sent otherwise; a PC with no PuP and no B2S sends nothing on the second track.
- **Size and rate:** fit inside 1280x720, aspect kept, never upscaled; 24 fps at most; 1500 kbps at most. No ladder:
  libwebrtc's own adaptation may lower it (degradation `balanced` on this track only); the main track's ladder and
  controller are untouched and keep first claim on the link.
- **Capture:** Windows Graphics Capture, by the helper (`source_wgc.cpp`). As built in 0.3.0 it captured the one
  window, which need not be in front; that was wrong for PuP packs (§8). From 0.3.1 it captures the window's monitor
  and cuts out the window's rectangle, as VPX's own `CapturePUP` copies it out of a desktop duplicate: the window
  must be on a monitor, as it must be for the player's own headset.

## 2. The video helper (`castcade-video.exe`, I11.5.2.1)

One PeerConnection per pair as today, with **two** video m-lines: the main track first, the PuP track second.

- The initiator adds the PuP transceiver at `Start`, after the main one, so the first offer carries both. The
  answerer adds a PuP track for the second m-line. Nothing renegotiates when a PuP window comes or goes: the
  sender sends or not.
- **An older helper (0.2.1) on the other side must keep working**: its offer has one m-line (no PuP track for that
  pair); its answer to our two-m-line offer must leave the main track as it is today (the second m-line rejected or
  inactive). Proven with `tools/drive-pair.mjs` against a helper built from `main` before this change, both roles.
- **The decoded PuP frames must reach the PuP sink, never the main sink.** Today every H264 decoder hands its
  picture to the one session sink and libwebrtc gets a black 16x16. The worker picks how the PuP track is told
  apart and says why; the preferred way is a different codec for it (VP8 from libwebrtc's own libvpx, software,
  if the prebuilt has it: the decoder then returns frames to libwebrtc normally, and a `VideoSinkInterface`
  attached in `OnTrack` to the PuP receiver writes them to the PuP sink), which also keeps the PuP encoders off
  the GPU's encoder session count. With three watchers a sending PC runs three PuP encoders.
- New ring role **`pup`**: `Local\castcade-video-pup-<token>` (+ `-event`), the helper the producer, the fork the
  consumer; the CVR1 layout of `castcade_frame_ring.h` unchanged (BGRA, 3 slots, newest wins), maxima 1280x720.
  `TokenOk` accepts the role.

Protocol additions (`video-helper/README.md`), all optional to the companion (a helper that gets none of them
behaves as 0.2.1 does, apart from the second m-line):

| `cmd` | Fields | Meaning |
|---|---|---|
| `pupsource` | `kind: wgc \| none`, `titles: [string]`, `width`, `height`, `fps` | The window to send on the PuP track: the first of `titles` found (exact title, case-insensitive, then exact class name; visible, not minimised, not cloaked, non-empty client area), searched again every second while missing. `none` stops it. |
| `pupsink` | `kind: ring \| window \| none`, `token?`; window: `over?: [string]`, `title?`, `topmost?`, `x?, y?, width?, height?` | Where decoded PuP frames go: the `pup` ring (the fork draws it), a window of the helper's own (desktop watchers), or nowhere. `over`: titles as in `pupsource`; the window is placed exactly over the first such window of this PC (its own idle PuP backglass), borderless and topmost, and follows it once a second; none found = the given rect or a default one. The window is shown only while PuP frames arrive (hidden 2 s after the last). The last `pupsink` wins. |

| `event` | Fields |
|---|---|
| `pupsource` | `kind`, `state: ok \| missing \| none`, `window?` (title matched), `width?`, `height?`, `fps_in` — on each change and once a second while set |
| `pupsink` | `kind`, `state: open \| closed \| hidden`, `x?, y?, width?, height?` |
| `stats` | a `pup` object on each per-peer line when the PuP track has sent or received in that second: `{dir, fps, kbps, width, height, codec}` |

Version 0.3.0.

## 3. The fork (castcade-vpx, I11.5.2.2)

Branch `castcade/pup-video` from `castcade/state-stream` (32c0746); it must merge cleanly with
`castcade/i11-4-17-watch-start` and `castcade/quit-line`.

- **Control line** (state-stream-in-match.md §3; rule 13 makes an older fork ignore it):
  - companion → fork `pup <token>`: the name of this PC's `pup` ring; sent after each `hello`. `pup off` forgets it.
  - fork → companion `pup showing <w>x<h>` when the first PuP frame of a watch is drawn, `pup none` when a watch
    that showed one ends or its PuP frames stop for 3 s (an older companion ignores both).
- **While the session watches** (from the other player's keyframe, `BeforeKeyframe`, to `LeaveWatch`, and dropped at
  a re-aim to the next player) and the `pup` ring is live with a frame newer than the watch's start: the newest frame
  goes into a texture of the fork's own (`Player::m_castcadeWatchPup`, as `m_castcadeWatchDmd` in 32c0746), and that
  texture is drawn **instead of `m_texPUP`** by `BackGlass::Render` and by any primitive whose image is
  `backglassimage` (`primitive.cpp:1348`), whether or not this PC captures its own backglass (`CapturePUP` 0 shows
  the table's directb2s image at a watcher's own turn and the watched PuP while it watches).
  - `BackGlass::Render` replaces its `m_backgroundTexture` sampler and its box layout with the texture it draws, and
    `UnloadTexture` deletes that sampler: the backglass's own sampler and layout are saved before the first watched
    frame and put back at the end of the watch, so nothing dangles (the fork agent's finding, 2026-12-06).
  - The upload runs on the render thread once per frame at most, only when the ring's `latest` moved; reading the
    ring never blocks (newest wins, a lapped frame is skipped).
  - No frame newer than the watch's start: nothing changes (the watcher's own backglass stays, as today).
- `[Player] CastcadeWatchPUP = 0` keeps the stock behaviour; `CASTCADE_TEST_WATCHPUP=1` forces the path on the
  desktop, where `BackGlass` does not exist outside VR: the test proves the ring read, the texture and the counters
  (`pup frames drawn` in the fork's log at the end of each watch), as I11.5.1's test did.
- The ring consumer is a copy of the layer's (`vr-layer/src/frame_ring.{h,cpp}`: plain Win32), not a dependency.

## 4. The companion (I11.5.2.3)

- **Sender:** while this PC's VPX runs a match table, `pupsource {kind: wgc, titles: [the five of §1], width: 1280,
  height: 720, fps: 24}`; `none` when the table closes. Sending follows the existing `send on/off`.
- **Watcher, 3D (the fork is watching):** `pupsink {kind: ring, token}` and `pup <token>` to the fork after each
  `hello`; the `pup` token is fresh per companion start, as the `send`/`recv` tokens are.
- **Watcher, 2D on a desktop or cabinet (the helper's window sink):** `pupsink {kind: window, over: [the five
  titles]}` while another player is up, `none` at this PC's own turn.
- **Watcher, 2D in a headset without the fork:** `pupsink none` in this iteration (the layer draws only the main
  picture; I11.5.2.6).
- A setting `pupVideo: 'auto' | 'off'` (default `auto`) in `media-settings.ts`: `off` sends no PuP source and opens no
  PuP sink. In Settings beside the other video settings, Arcaid look, plain words ("Send my backglass and PuP video to
  the other players, and show theirs").
- **Log lines** (never with an address): `video: pup source <state> <window> <w>x<h>` on each change;
  `video: pup from <name> <w>x<h> <fps> fps <kbps> kbps` once per turn after 5 s of frames; the fork's
  `pup showing` / `pup none`.
- No protocol change: the capability is the second m-line itself (§2); protocol stays 7.

## 5. What proves it

1. Helper: `drive-pair.mjs` with two helpers, each sending a WGC PuP source (a test window titled `PUPSCREEN2`
   drawn by the script) and a bench main source: each side's `pup` ring gets the other's PuP frames and its main sink
   only the main frames; the same against a 0.2.1 helper in both roles (main video as before, no PuP).
2. Fork: `match-test.ps1` with `CASTCADE_TEST_WATCHPUP=1` and a test producer writing the `pup` ring: frames drawn
   during each watch phase, none after, both games put back identically, 0 failed calls; built with `build.ps1`.
3. Companion: unit tests for the commands each role sends at each turn and for `pupVideo: off`; `npm run check`.
4. **On the rig (I11.5.2.4, owner + Krobs, a PuP table and a B2S table):** while the other plays, each sees the
   other's backglass video in the headset; at their own turn their own; no change to the 3D or the main video.

## 6. Decisions made without the owner (revert if wrong)

- The backglass only in this iteration; a PuP DMD screen, a topper and a 2D headset watcher are follow-ups.
- 24 fps, 1280x720, 1500 kbps, no ladder for the PuP track.
- The capability is the m-line, not a protocol field; protocol 7 stays.
- A desktop watcher's PuP picture covers its own idle PuP window instead of opening a window of its own.

## 7. The DMD picture (I11.5.2.5, owner 2026-12-06: "We need to see the scores of the other player")

Same mechanism as the backglass, as a **third m-line**, before anything is released. It covers every DMD that is a
window of its own on the player's PC: a PuP pack's DMD screen, dmddevice's (freezy's) `Virtual DMD`, FlexDMD /
UltraDMD's `formDMD`, a `pygame` DMD. Watchers then see the player's scores in the player's own colours. A DMD that
the table's script draws inside VPX keeps travelling on the state stream (I11.5.1); when both exist, the video wins
(it is what the player sees).

- **The window:** VPX 10.8's `CaptureExternalDMD` list, in its order (`captureExt.cpp:9-13`): `Virtual DMD`,
  `pygame`, `PUPSCREEN1`, `formDMD`, `PUPSCREEN5`; title, then class, as in §1. (`B2S DMD` stays on the backglass
  list, as VPX has it.)
- **Size and rate:** fit inside 1280x720, aspect kept, never upscaled; 30 fps at most (scores and animations);
  800 kbps at most; VP8 in software, BALANCED, bitrate priority 0.25, like the backglass.

### Helper (I11.5.2.1, castcade-video 0.3.0 still: nothing has been released)

- The initiator adds the DMD transceiver after the backglass one, so the first offer has three m-lines: main
  (H.264), backglass (VP8), DMD (VP8), in that order; the answerer pairs them in order. A 0.2.1 helper rejects
  both extra m-lines and keeps the main one (proved again with `drive-pup.mjs`, both roles).
- `pupsource` and `pupsink` take `track: backglass | dmd` (absent = `backglass`); each track has its own source,
  sink, sender and receiver. The `pupsource` / `pupsink` events carry `track`. Stats: `pup` stays the backglass,
  `dmd` is the same object for the DMD track.
- Ring role **`dmd`**: `Local\castcade-video-dmd-<token>`, the helper the producer, maxima 1280x720.
- A `window` sink's `over` works as for the backglass, against this PC's own DMD window.

### Fork (I11.5.2.2, same branch `castcade/pup-video`)

- Control lines `dmd <token>` / `dmd off` (applied whatever else is in the read, as `pup`), and `dmd showing <w>x<h>`
  / `dmd none`, with the same rules as `pup`.
- While the session watches and the `dmd` ring has a frame newer than the watch's start, the newest frame goes into a
  texture of its own, drawn by the DMD flasher and the DMD textbox **instead of** this PC's captured DMD window
  (`m_texdmd`) and instead of the streamed script DMD (`m_castcadeWatchDmd`), as a captured window is drawn (the
  full-colour picture, the `_ext` technique). No such frame: I11.5.1 as it is (the streamed script DMD if any, else
  the own captured window). Dropped at the end of the watch and at a re-aim, as the backglass texture is.
- Unlike `BackGlass`, the DMD flasher and textbox exist outside VR too, so the path is not VR-only.
- `[Player] CastcadeWatchDMD = 0` keeps the stock rule for both the script DMD and the DMD picture.

### Companion (I11.5.2.3)

- The DMD source beside the backglass one (`pupsource {track: dmd, titles: [the five of this section], width: 1280,
  height: 720, fps: 30}`), the `dmd` ring token per start, `pupsink {track: dmd, …}` with the same role rules as the
  backglass (3D headset watcher: ring and `dmd <token>` to the fork; desktop or cabinet: a window over its own DMD
  window; a headset without the fork: none), log lines `video: dmd source …` and `video: dmd from <name> …`, the
  fork's `dmd showing` / `dmd none`.
- One setting for both: `pupVideo`; the Match tab's switch becomes "Backglass and DMD video" ("Send my backglass,
  PuP and DMD video to the other players, and show theirs").

### Proof

Helper: `drive-pup.mjs` with a test window for each track (distinct colours): each ring gets only its own track's
frames, the main sink only main frames; 0.2.1 in both roles. Fork: `match-test.ps1` with a feed on both rings:
DMD frames drawn in each watch phase through the new texture, none after, I11.5.1's script DMD still drawn in a
watch with no DMD feed. Companion: `npm run check`. Rig: I11.5.2.4 adds "each sees the other's score on the DMD".

## 8. What the match night of 2026-12-06 showed, and the fix (I11.5.2.7, castcade-video 0.3.1)

Owner, three players in the headset (owner on the fork d8b9558, Krobs on 32c0746, Chuck on d8b9558): "When another
player was up, the other two players just got their pup video attract loop playing. However, when that player
triggered a mode, this triggered the pup video that corresponded to it. When that mode ended however, pup video went
to some other screen that wasn't the initial attract. Then when my turn came back up, my pup video reset back."

**What the watchers saw** (the owner's `companion.log` and `vpx-stream-match.log`, Krobs' bundle):

- Not their own PinUP reacting: a watcher's script is held for the whole watch (state-stream-in-match.md §2), so its
  PinUP gets no command; it only plays on what it was playing.
- The **streamed picture of one window**. On Die Hard Trilogy (the night's PuP table) every PC's backglass source said
  `pup source missing` all evening, and the DMD source captured `PUPSCREEN5` (Krobs: 800x450); the owner's fork drew it
  (`dmd: the watched player's DMD is shown, 800x450`, 1,773 to 2,386 frames a watch). Die Hard's pack (option
  "Single Screen - Desktop - VR") puts everything on screen 5: the background loops and the score labels on
  `PUPSCREEN5` itself (32 triggers), and 78 triggers, the mode and event videos, on screen 12 `FullSizeVids`, a
  **separate window** PinUP places over screen 5 (`CustomPos "5,0,0,100,100"`). The player's VPX shows that stack (its
  `CaptureExternalDMD` copies the rectangle out of a desktop duplicate); the helper captured `PUPSCREEN5` alone. So a
  watcher saw the player's background loop and labels, the clips that play on screen 5 itself, and none of the
  screen-12 videos over it: "some other screen", not what the player saw.
- **Nothing** where the named window was hidden: Die Hard's screen 2 (unused in that option), both of Blood Machines'
  screens (its VR option plays on screens 11 to 15 over screen 5; `pup source missing` and `dmd source missing` on the
  owner's PC for every Blood Machines game), and, most likely for the same reason (Chuck's logs were not collected),
  Chuck's Die Hard DMD (no `dmd from ChuckRibbits` on Die Hard; `the watched DMD picture 0, this table's DMD texture
  11781` in the owner's fork while Chuck was up): the watcher then had its own idle PuP, the "attract loop".
- Krobs' fork was **32c0746**, which predates the `pup` and `dmd` rings (`WARNING the player runs build
  10.8.0.9999.castcade-32c0746` in the owner's log): whatever reached his PC, his headset showed his own PuP.

**The fix** (castcade-video 0.3.1, `video-helper/README.md` "What 0.3.1 changes"): a source finds the named window by
VPX's rule (title, then class, hidden or not), takes its rectangle kept inside its monitor, and captures that
**monitor**, cropped to the rectangle on the GPU, so every window PinUP stacks there comes too. A hidden named window
with no shown window of its program over its place sends nothing: its rectangle would be the player's desktop (the
owner's `PUPSCREEN2` is a whole monitor); where shown windows of its program cover only part of the place, the rest is
sent black. The `pupsink` window of a desktop watcher sits over the same place and is
kept out of screen captures. Also fixed on the way: an answering helper whose source went live before the offer was
applied never switched that track's sender on (now applied again after each description). Proved on the desktop with
a stack (`--test-window PUPSCREEN5 --stack PUPSCREEN12`: the hidden window found, the pop-up's colour captured;
with `--stack-half` the corner outside the pop-up came out black) and
`drive-pup.mjs` (default, `--by-class`, `--window` three times, and against the released 0.3.0 in both roles: the
backglass and DMD flow both ways). The fork and the companion do not change. The rig check is I11.5.2.8.
