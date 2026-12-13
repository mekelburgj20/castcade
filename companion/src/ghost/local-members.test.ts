/**
 * Ghost match (docs/design/ghost-match.md §5.3): the filter `main/match-host.ts` `mediaPeersOf` reads: a member inside
 * this process is no peer.
 */
import { describe, expect, it } from 'vitest';
import { LocalMembers, remoteMembers } from './local-members.js';

describe('remoteMembers', () => {
  it('everyone but this PC, in the order given, while nobody is inside this process', () => {
    expect(remoteMembers(['me', 'a', 'b'], 'me', new Set())).toEqual(['a', 'b']);
    expect(remoteMembers(['a', 'me', 'b'], 'me', new Set())).toEqual(['a', 'b']);
    expect(remoteMembers([], 'me', new Set())).toEqual([]);
  });

  it('a member inside this process is left out; the others stay', () => {
    expect(remoteMembers(['me', 'ghost.1', 'a'], 'me', new Set(['ghost.1']))).toEqual(['a']);
    expect(remoteMembers(['me', 'ghost.1'], 'me', new Set(['ghost.1']))).toEqual([]);
  });
});

describe('LocalMembers', () => {
  it('is empty until a ghost is seated: what it gives is what the code before it gave', () => {
    const m = new LocalMembers();
    const ids = ['me', 'a', 'b', 'c'];
    expect(m.remote(ids, 'me')).toEqual(ids.filter((id) => id !== 'me'));
    expect(m.has('a')).toBe(false);
  });

  it('set replaces the whole list', () => {
    const m = new LocalMembers();
    m.set(['ghost.1']);
    expect(m.has('ghost.1')).toBe(true);
    expect(m.remote(['me', 'ghost.1', 'a'], 'me')).toEqual(['a']);
    m.set(['ghost.2']);
    expect(m.has('ghost.1')).toBe(false);
    expect(m.remote(['me', 'ghost.1', 'ghost.2', 'a'], 'me')).toEqual(['ghost.1', 'a']);
    m.set([]);
    expect(m.remote(['me', 'ghost.2'], 'me')).toEqual(['ghost.2']);
  });
});
