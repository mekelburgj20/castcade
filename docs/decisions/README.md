# Architecture Decision Records

Decisions that shape Castcade and are not derivable from the code. One file per decision, numbered,
never deleted: a superseded ADR gets a `**Superseded by:**` line and stays in the index.

## Index

| # | Title | Status | Date |
|---|---|---|---|
| 0001 | [Script hook, not a plugin, on VPX 10.8.0](0001-script-hook-not-plugin-on-vpx-10-8-0.md) | Accepted | 2026-10-17 |
| 0002 | [A Castcade match is a Throwdown play mode](0002-castcade-match-is-a-throwdown-play-mode.md) | Accepted | 2026-10-17 |
| 0003 | [One desktop app: Castcade uses Arcaid Witness](0003-one-desktop-app-castcade-uses-arcaid-witness.md) | Accepted | 2026-10-17 |
| 0004 | [Per-table import is primary; the shared core.vbs patch is a setup-time opt-in](0004-per-table-import-is-primary-shared-core-patch-is-opt-in.md) | Accepted | 2026-10-17 |
| 0005 | [Two integrity modes on a tournament: Open play and Sanctioned play](0005-open-and-sanctioned-play.md) | Accepted (names provisional) | 2026-10-18 |
| 0006 | [One live work tracker per repo: `WORK.md`, lanes, claims, a board](0006-one-live-work-tracker.md) | Accepted | 2026-10-21 |
| 0007 | [Functionality before ease of setup](0007-functionality-before-ease-of-setup.md) | Accepted | 2026-10-27 |
| 0008 | [A sanctioned VPX build for Sanctioned play; Castcade stays for everything else](0008-sanctioned-vpx-build.md) | Accepted (mechanism open) | 2026-10-30 |
| 0009 | [Spectating is 2D: flat video on a screen, never a stereo or head-tracked view](0009-spectating-is-2d.md) | Accepted (§7 amended by 0011) | 2026-11-04 |
| 0010 | [The stack under `castcade-video.exe`, chosen by the D10.0.1 spike](0010-spectator-video-stack.md) | Accepted | 2026-11-07 |
| 0011 | [A watcher may render the player's table in their own VPX, from their own viewpoint (state streaming, in the fork)](0011-state-streamed-spectating-in-the-fork.md) | Accepted as a direction; design revert-if-wrong | 2026-11-15 |
| 0012 | [Another player's disconnect never disturbs the player who is up](0012-a-disconnect-never-disturbs-the-player-who-is-up.md) | Accepted | 2026-11-24 |
| 0013 | [A lobby that outlives a match](0013-a-lobby-that-outlives-a-match.md) | Accepted (unverified on two PCs) | 2026-11-24 |
| 0014 | [Castcade wears the Arcaid look](0014-castcade-wears-the-arcaid-look.md) | Accepted (unverified in a headset) | 2026-11-25 |
| 0015 | [While Castcade runs it watches: no pause of its own, Quit as on the cabinet](0015-castcade-has-no-pause-of-its-own.md) | Accepted | 2026-12-04 |
| 0016 | [Ghost match: play against a recorded game](0016-ghost-match-play-against-a-recorded-game.md) | Accepted | 2026-12-12 |

**Next free number: 0016.**

## Convention

Castcade follows the style of ArcAid's recent ADRs (0016 onward in `C:\code\repos\ArcAid\docs\decisions\`),
not the older front-matter template:

```markdown
# ADR NNNN — Title

**Status:** Accepted (YYYY-MM-DD)
**Owner rulings:** the dated ruling(s) this records, one line
**Builds on / Amends / Supersedes:** other ADRs, when relevant

## Context
Why a decision was needed. Facts, with file paths and line numbers where they exist.

## Decision
What was decided. Use numbered `###` subsections when the decision has parts.

## Consequences
### Easier
### Harder
### Locked out

## Alternatives rejected
Each alternative and the reason it lost, so it is not re-proposed.
```

Rules:

- Record a decision when it is made, in the same session, while the reasoning is fresh.
- Cite sources. ArcAid paths are written as `ArcAid/...` relative to `C:\code\repos\`. ArcAid's own
  ADRs are cited by number (ArcAid ADR 0018, etc.) so the two series are never confused.
- Mark anything not verified in a running system as "unverified".
- A decision the owner has explicitly made is not reopened without asking; an ADR that records one
  says so in its `**Owner rulings:**` line.
