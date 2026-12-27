# Nudge probe

Measures the difference between a real nudge and a controller held tilted to steer the ball (WORK B7). For a PC
with a pinball controller that VPX reads through XInput (`InputApi = 1`), and with the Castcade VPX build, whose
recorder keeps the ball's position beside the accelerometer.

## Run it

1. Quit Castcade from its tray icon, and close Visual Pinball. The probe refuses to start otherwise: a running
   Castcade would treat the cheating ball as a real game and could post its score.
2. Double-click `Nudge Probe.cmd`. It speaks and shows eight short moves (about two minutes, no table).
3. It then opens Congo. Start a one-player game. **Ball 1:** play normally, nudging left, right and up; keep the hard
   shove for the end. **Ball 2:** cheat as much as you can. Close the table when ball 2 has drained.
4. The report prints by itself.

`nudge-probe.ps1 -Table "<file in tables, or a full path>"` picks another table; one patched by Castcade gives the
report its ball boundaries. `-NoGuided` skips the moves, `-NoGame` the table, `-Quiet` the voice.

## What it writes

A folder `tmp\nudge-probe\<date-time>\` (never tracked): `report.txt`, `report.json`, `trace.csv` (the stick, about 500
readings a second), `stages.json`, `settings.ini` (VPX's `[Player]` section), `journal.jsonl` and the game's `.castrec`.
It changes no VPX setting and no table, and sends nothing.

A recording made earlier can be read on its own:

    npx tsx companion/scripts/nudge-probe.ts --castrec "<file.castrec>" --ini "<VPinballX.ini>"

The arithmetic is VPX's own (`companion/scripts/nudge-model.ts`, tested).
