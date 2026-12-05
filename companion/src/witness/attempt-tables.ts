/**
 * B37 and B31: the words of the attempt controls on Status (ArcAid W126.3, ADR 0043 Practice mode). The tables come
 * from ArcAid's tile read (`parseTile`); the presses are Start attempts, Pause to practice and Resume attempts, the
 * names of ArcAid's own buttons on the web card and the cabinet's ATTEMPTS AND PRACTICE. Pure: the witness keeps the
 * state (the practice games left from this PC's pause, the last press per table) and calls these.
 */
import type { AttemptAction, PracticeCount, PracticePressAnswer, TileAnswer, TileTable } from './arcaid-client.js';
import type { AttemptTableStatus } from './types.js';

/** ArcAid's button words. */
export const ATTEMPT_ACTION_LABEL: Record<AttemptAction, string> = {
  start: 'Start attempts',
  pause: 'Pause to practice',
  resume: 'Resume attempts',
};

/** B31: what Status says for the whole of a practice game ("Practice game 2 of 3: not counting"; no count when unlimited). */
export function practiceGameText(p: PracticeCount): string {
  return p.of > 0 ? `Practice game ${p.n} of ${p.of}: not counting` : 'Practice game: not counting';
}

const games = (n: number): string => `${n} practice game${n === 1 ? '' : 's'}`;

/** B37: one table's state as one line. `practiceLeft` is what this PC's own pause was told (the tile does not say). */
export function attemptTableText(t: Pick<TileTable, 'state' | 'left' | 'of' | 'attempts'>, practiceLeft: number | null): string {
  switch (t.state) {
    case 'not_started':
      return 'Not started: press Start attempts, then play';
    case 'counting':
      return t.left === 0 ? `No attempts left (of ${t.of ?? '?'})` : `${t.left ?? '?'} of ${t.of ?? '?'} attempts left`;
    case 'practice':
      return `Paused for practice${practiceLeft !== null ? ` (${games(practiceLeft)} left)` : ''}: games you start now use no attempt and do not count`;
    default:
      return t.attempts;
  }
}

/** B37: ArcAid's answer to Pause to practice / Resume attempts as one line, and whether it did what was pressed. */
export function practicePressText(action: 'pause' | 'resume', a: PracticePressAnswer): { ok: boolean; text: string } {
  if (action === 'pause' && a.status === 'paused') {
    return { ok: true, text: `Paused for practice${a.practiceLeft !== null ? `: ${games(a.practiceLeft)} left` : ''}. Games you start now use no attempt and go to the Global Scoreboard` };
  }
  if (action === 'resume' && a.status === 'resumed') return { ok: true, text: 'Attempts resumed: the next game you start counts' };
  if (a.status === 'refused') return { ok: false, text: a.reason ?? `ArcAid refused ${ATTEMPT_ACTION_LABEL[action]}${a.code ? ` (${a.code})` : ''}` };
  return { ok: false, text: `ArcAid answered "${a.status ?? 'nothing'}" to ${ATTEMPT_ACTION_LABEL[action]}` };
}

/**
 * B37: the tile's limited-attempts tables as Status shows them; null when ArcAid cannot name them one by one (the
 * one Start attempts of B21 stays). `practiceLeft` and `presses` are by game id.
 */
export function attemptTablesFrom(
  tile: TileAnswer,
  practiceLeft: ReadonlyMap<string, number | null>,
  presses: ReadonlyMap<string, NonNullable<AttemptTableStatus['press']>>,
): AttemptTableStatus[] | null {
  if (!tile.perTable) return null;
  return tile.tables.map((t) => {
    const left = t.state === 'practice' ? (practiceLeft.get(t.gameId) ?? null) : null;
    return {
      gameId: t.gameId,
      board: t.board,
      table: t.table,
      closes: t.closes,
      state: t.state,
      left: t.left,
      of: t.of,
      practiceLeft: left,
      text: attemptTableText(t, left),
      actions: t.can,
      press: presses.get(t.gameId) ?? null,
    };
  });
}
