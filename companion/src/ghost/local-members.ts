/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §5.3): a member of the lobby that is not a peer. A ghost lives
 * inside this PC's own process: there is no other PC to hold a video or a state-stream connection with, and nothing
 * may be opened towards it. `main/match-host.ts` owns one `LocalMembers` and reads it where it decides who this PC
 * holds such connections with (`mediaPeersOf`). Pure.
 */

/** The members of a lobby another PC stands behind: everyone but this PC itself and the members inside this process. */
export function remoteMembers(ids: readonly string[], me: string, local: ReadonlySet<string>): string[] {
  return ids.filter((id) => id !== me && !local.has(id));
}

/** The ids of the lobby's members that live inside this process (ghosts). Empty until a ghost is seated. */
export class LocalMembers {
  private readonly ids = new Set<string>();

  /** Who is inside this process now: the whole list, replacing the one before. */
  set(ids: Iterable<string>): void {
    this.ids.clear();
    for (const id of ids) this.ids.add(id);
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** `ids` without this PC and without the members inside this process. */
  remote(ids: readonly string[], me: string): string[] {
    return remoteMembers(ids, me, this.ids);
  }
}
