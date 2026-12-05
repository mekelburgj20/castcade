/**
 * B37: the attempt controls on Status: one row per table that limits attempts, its state, ArcAid's own button words
 * for what may be pressed there (Start attempts, Pause to practice, Resume attempts), and the answer to this PC's last
 * press under it. Drawn with React's server renderer: no window needed.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AttemptTables } from './Status.js';

const row = (o: Partial<AttemptTableStatus>): AttemptTableStatus => ({
  gameId: 'g',
  board: 'Fear Fest / Limited',
  table: 'Monster Bash',
  closes: null,
  state: 'counting',
  left: 3,
  of: 5,
  practiceLeft: null,
  text: '3 of 5 attempts left',
  actions: [],
  press: null,
  ...o,
});

const draw = (tables: AttemptTableStatus[], o: { disabled?: boolean; pressing?: string | null } = {}) =>
  renderToStaticMarkup(createElement(AttemptTables, { tables, disabled: o.disabled ?? false, pressing: o.pressing ?? null, onPress: () => undefined }));

/** The words of the enabled and disabled buttons, in order. */
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!);

describe('Status: the attempt controls per table (B37)', () => {
  it('a row per table with its state and the presses ArcAid allows there, in its own words', () => {
    const html = draw([
      row({ gameId: 'g-1', table: 'Tales from the Crypt', state: 'not_started', text: 'Not started: press Start attempts, then play', actions: ['start'] }),
      row({ gameId: 'g-2', actions: ['pause'] }),
      row({ gameId: 'g-3', table: 'Congo', state: 'practice', practiceLeft: 1, text: 'Paused for practice (1 practice game left): games you start now use no attempt and do not count', actions: ['resume'] }),
      row({ gameId: 'g-4', table: 'Attack from Mars', left: 0, text: 'No attempts left (of 5)' }),
    ]);
    expect(buttons(html)).toEqual(['Start attempts', 'Pause to practice', 'Resume attempts']);
    expect(html).toContain('Tales from the Crypt');
    expect(html).toContain('Fear Fest / Limited');
    expect(html).toContain('3 of 5 attempts left');
    expect(html).toContain('Paused for practice (1 practice game left)');
    expect(html).toContain('<span class="cc-problem">No attempts left (of 5)</span>');
    expect(html).toContain('<span class="cc-attention">Not started: press Start attempts, then play</span>');
  });

  it('the answer to the last press sits under its table, a refusal as a problem', () => {
    const html = draw([row({ actions: ['pause'], press: { at: '2026-12-04T10:00:00Z', action: 'pause', ok: false, text: 'You have used all your practice games on this table' } })]);
    expect(html).toMatch(/<p class="cc-note cc-note--problem">You have used all your practice games on this table · /);
  });

  it('every button waits while a press is in flight', () => {
    const html = draw([row({ gameId: 'g-1', actions: ['start'] }), row({ gameId: 'g-2', actions: ['pause'] })], { pressing: 'g-1' });
    expect(html.match(/<button[^>]*disabled=""/g)).toHaveLength(2);
  });

  it('no table that limits attempts: one quiet line, no button', () => {
    const html = draw([]);
    expect(buttons(html)).toEqual([]);
    expect(html).toContain('No open table of yours limits attempts right now.');
  });
});
