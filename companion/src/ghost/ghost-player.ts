/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §5.2): the recorded player as a member of the challenger's lobby.
 *
 * A `GhostPlayer` is a real `ClientMatch` on a link it is given (in the app an in-memory one, inside the challenger's
 * own process), driven by a recording instead of a table: it joins the lobby with HELLO like anyone (stance Play, its
 * own key pair, a table that reports ball ends), and on each grant addressed to it asks the replay for its next
 * recorded turn, says the recorded score while that turn plays, and ends the ball with the recorded final score.
 * The engine does the rest by itself, as for every client: the copy of the log, LOG_SIGN, the check of the RESULT.
 * Nothing here is known to the lobby's PC: protocol 7 is unchanged, and `HostMatch` treats it as any member.
 *
 * Pure: no Electron, no sockets, no timers but the `Clock` it is given.
 *
 * The turn. A turn is one grant. The ghost counts its turns itself and never goes by the ball number: a recorded
 * ball that ended with shoot-again is followed by a turn with the same ball number.
 *   - TURN_GRANT to the ghost → `replay.startTurn(i)`. While it plays, STATE carries the score of the turn's timeline
 *     at `replay.positionMs()`: only when it changed, `stateIntervalMs` apart at least, and before the first entry of
 *     the timeline the score the turn began with (the turn before's final score), which says nothing new. So no
 *     message of the ghost carries a score before the replay has reached it (ADR 0016 decision 2).
 *   - `replay.onTurnEnded(i)` (the recorded end, or a skip) → BALL_END with the recorded `finalScore` and `shootAgain`.
 *   - The echo of that BALL_END in the log is what uses the turn up. A grant that comes before it is the same turn's,
 *     issued again (a pause and a RESUME while the turn played, or as it ended): the turn in flight answers whichever
 *     grant is held when it ends, and an end that went into a grant that was taken back is said again for the new one.
 *   - After the last recorded turn the recorded game is over. When the engine's own fold does not say so already (the
 *     lobby plays more balls than the recording holds, or the last recorded ball says shoot-again), the ghost sends
 *     GAME_OVER, as a companion does when the game on its table ends (`match/controller.ts` `reportGameOver`).
 *   - A grant beyond the recording (it should not come) is ended at once at the last final score and reported.
 *   - The lobby's PC passed the ghost's turn (TURN_PASS, "End their ball"): the replay is stopped, and the ghost goes
 *     on with its first recorded turn of a later ball (a recorded extra ball of the passed ball is not played: the
 *     engine counts that ball as played). Scores are cumulative, so the next ball end says the recorded score again.
 *   - A new game (`MATCH_READY`, `NEXT_GAME`) starts the recording over: a rematch replays the same game.
 *
 * `detectorReason` is `nvram`: what the companion of the recorded player said for each of these ball ends when they
 * happened (`match/controller.ts` sends it for every ball end its detector reads), and the closest the protocol's
 * enum has to "this ball end was read from the game, by nobody's hand, at the time it was recorded".
 *
 * What the caller (the shell) owes a ghost, none of which the engine is loosened for:
 *   - **The table.** `game` is what the ghost says its table is: give it the lobby's table (`HostMatch.table().game`)
 *     once `checkGhost` (`preflight.ts`) has passed. The ghost never follows a later pick: a lobby whose table is
 *     changed waits for the ghost as for any member with another table, which is right, since a recording is of one
 *     table.
 *   - **The challenger goes first** (ADR 0016 decision 2). The lobby's order of play is every member once, a newcomer
 *     last (`HostMatch.order()`), so a ghost that joined the challenger's lobby is after them; until somebody sets the
 *     order, whoever asks for a start goes first (`startPlayers`), and a ghost never asks. Once the order is set every
 *     start follows it, so the ghost keeps itself last: whenever a HELLO_ACK shows a member after it in the order (and
 *     no start is announced, when the order cannot be changed), it asks for that member to be put before it
 *     (`ClientMatch.moveInOrder`, the PARTICIPANT_UPDATE `orderMove` anyone may send for anyone). A shell that wants
 *     no window at all starts the match itself with the order spelled out (`HostMatch.startMatch([challenger, ghost])`)
 *     and offers no control that moves the ghost up.
 *   - **A long ball is not a silent player**: `ghostLobbyOptions(turns)` for `HostOptions.ballEndTimeoutMs`.
 *   - **No media**: `main/match-host.ts` `localMembers` (`local-members.ts`), and for 3D `setLocalPeer` of
 *     `main/stream3d-host.ts`.
 */
import type { GameFingerprint, GrantBody, Message, ParticipantInfo, PayloadOf, PlayerId } from '@castcade/protocol';
import { ClientMatch } from '../match/client.js';
import type { Clock, TimerHandle } from '../match/clock.js';
import { generateKeys, type KeyPair } from '../match/keys.js';
import type { Transport } from '../match/transport.js';
import type { GhostReplay, GhostTurn } from './types.js';

/** A ghost's player id begins with this: no live player's does (theirs is a device id or a random UUID). */
export const GHOST_ID_PREFIX = 'ghost.';
/** A ghost's display name ends with this, so every surface that shows a name says what it is. */
export const GHOST_NAME_SUFFIX = ' (ghost)';
/** The fewest milliseconds between two STATEs of a ghost: four a second at most. */
export const GHOST_STATE_INTERVAL_MS = 250;
/** The host's own ball-end timeout (`match/host.ts`: 20 minutes), below which a ghost's lobby never goes. */
export const HOST_BALL_END_TIMEOUT_MS = 20 * 60 * 1000;
/**
 * What a recorded turn may take longer on the challenger's PC than it did when it was recorded, before the lobby
 * takes the ghost for a player who went silent: the turn's bytes are read before its clock starts, the fork has four
 * seconds to connect, the ball end waits for the watch delay.
 */
export const GHOST_TURN_MARGIN_MS = 5 * 60 * 1000;

const NAME_MAX = 64;
const ID_MAX = 64;

/** The player id of the ghost made from a package (`manifest.ghostId`): marked, and in the protocol's alphabet. */
export function ghostPlayerId(ghostId: string): PlayerId {
  const clean = ghostId.replace(/[^A-Za-z0-9_.:-]/g, '');
  return `${GHOST_ID_PREFIX}${clean || 'unnamed'}`.slice(0, ID_MAX);
}

/** Whether a member of a lobby is a ghost (by its id: the protocol has no word for it, and needs none while no other PC is in the lobby). */
export function isGhostPlayerId(id: string): boolean {
  return id.startsWith(GHOST_ID_PREFIX);
}

/** The recorded player's name as the lobby shows it: marked as a ghost, within the protocol's 64 characters. */
export function ghostDisplayName(name: string): string {
  const base = name.trim() || 'A recorded player';
  return `${base.slice(0, NAME_MAX - GHOST_NAME_SUFFIX.length).trimEnd()}${GHOST_NAME_SUFFIX}`;
}

/**
 * What the lobby of a ghost is opened with (`HostOptions`): a ball-end timeout safely above the longest recorded
 * turn. The host pauses the match when a grant is not answered within it (20 minutes by default), and a recorded ball
 * of half an hour is no silent player. Never below the host's own default: the challenger's own balls keep theirs.
 */
export function ghostLobbyOptions(turns: readonly GhostTurn[]): { ballEndTimeoutMs: number } {
  const longest = turns.reduce((ms, t) => Math.max(ms, Math.ceil((t.endUs - t.startUs) / 1000)), 0);
  return { ballEndTimeoutMs: Math.max(HOST_BALL_END_TIMEOUT_MS, longest + GHOST_TURN_MARGIN_MS) };
}

export type GhostProblemKind =
  /** The lobby did not take the ghost's HELLO (REFUSE). */
  | 'refused'
  /** The lobby's PC answered something the ghost sent with REJECT. */
  | 'rejected'
  /** A grant beyond the recording: ended at once at the last final score. */
  | 'extra_turn'
  /** The recording and the match do not agree (balls per game, a turn's ball number), or a recorded value the protocol does not take. */
  | 'recording'
  /** The replay did not start a turn: the turn was ended at once with its recorded score. */
  | 'replay'
  /** The ghost's own engine reported an error or a log that does not match the host's. */
  | 'engine';

export interface GhostProblem {
  kind: GhostProblemKind;
  /** For the log; not a sentence for the player. */
  message: string;
}

export interface GhostPlayerOptions {
  /** The ghost's end of its link to the lobby's PC. `transport.localId` is the ghost's player id. */
  transport: Transport;
  /** The lobby's code (`HostMatch.lobbyCode`): what the HELLO names. */
  lobbyCode: string;
  /** Where the HELLO goes on a full-mesh link (`MemoryBus`): the lobby PC's id. Omit on a point-to-point link. */
  hostId?: PlayerId;
  /** The recorded player's name as the lobby shows it (`ghostDisplayName`). */
  displayName: string;
  /** The ghost's own keys for this lobby; default: a fresh pair. Never the recorded player's. */
  keys?: KeyPair;
  /** The table the ghost says it has: the lobby's table (the file header). */
  game: GameFingerprint;
  /** The recorded game, turn by turn (`manifest.turns`). */
  turns: readonly GhostTurn[];
  /** The balls per game of the recording (`manifest.ballsPerGame`): a match of another number is reported. */
  ballsPerGame: number;
  replay: GhostReplay;
  clock: Clock;
  companionVersion?: string;
  /** Default `GHOST_STATE_INTERVAL_MS`. */
  stateIntervalMs?: number;
  /** Something that should not happen did; the ghost goes on as well as it can. Never thrown. */
  onProblem?(problem: GhostProblem): void;
}

const textOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class GhostPlayer {
  readonly playerId: PlayerId;
  readonly keys: KeyPair;
  /** The ghost's engine: its state, its log and its events are there to be read; only the ghost reports through it. */
  readonly client: ClientMatch;
  private readonly turns: readonly GhostTurn[];
  private readonly ballsPerGame: number;
  private readonly replay: GhostReplay;
  private readonly clock: Clock;
  private readonly stateIntervalMs: number;
  private readonly onProblem: ((problem: GhostProblem) => void) | undefined;
  private readonly offs: (() => void)[] = [];
  /** The ghost's own count of turns: the next recorded turn to play. */
  private turnIndex = 0;
  /** The turn the replay plays now. */
  private running: { index: number } | null = null;
  /** The turn that ended and whose BALL_END the log has not echoed yet. */
  private ended: { index: number; finalScore: number; shootAgain: boolean } | null = null;
  /** Nothing more is played in this game: the recording is used up, or the engine says the ghost's game ended. */
  private over = false;
  private stateTimer: TimerHandle | null = null;
  /** The score the lobby last heard from the ghost in this turn (it began with the turn before's final score). */
  private saidScore = 0;
  private closed = false;

  constructor(opts: GhostPlayerOptions) {
    this.playerId = opts.transport.localId;
    this.keys = opts.keys ?? generateKeys();
    this.turns = opts.turns;
    this.ballsPerGame = opts.ballsPerGame;
    this.replay = opts.replay;
    this.clock = opts.clock;
    this.stateIntervalMs = Math.max(1, opts.stateIntervalMs ?? GHOST_STATE_INTERVAL_MS);
    this.onProblem = opts.onProblem;
    const participant: ParticipantInfo = { playerId: this.playerId, displayName: opts.displayName, publicKey: this.keys.publicKeyB64, rig: 'pc' };
    this.client = new ClientMatch({
      transport: opts.transport,
      keys: this.keys,
      participant,
      game: opts.game,
      throwdownCode: opts.lobbyCode,
      ...(opts.hostId !== undefined ? { hostId: opts.hostId } : {}),
      clock: opts.clock,
      ...(opts.companionVersion !== undefined ? { companionVersion: opts.companionVersion } : {}),
      // A recorded ball always ends: a start never asks the challenger to end the ghost's balls by hand.
      ballEndReady: true,
      lobby: { stance: 'play' },
    });
    this.attach();
  }

  /** Say HELLO to the lobby. Its answer is the engine's `joined` (or a `refused` problem). */
  join(): void {
    this.client.join();
  }

  get isJoined(): boolean {
    return this.client.isJoined;
  }

  /** How many of the recorded turns the match has used up in the game being played. */
  get turnsPlayed(): number {
    return this.turnIndex;
  }

  /**
   * Leave the lobby and stop. A turn that is being replayed is ended in the replay (nothing is reported for it); the
   * lobby is told LEAVE_LOBBY, so the ghost's row goes at once (a game it is in the middle of it gives up, as any
   * member who leaves). The replay and the link stay the caller's to close.
   */
  close(): void {
    if (this.closed) return;
    this.cancelTurn();
    this.ended = null;
    this.closed = true;
    for (const off of this.offs.splice(0)) off();
    try {
      this.client.leave();
    } catch (e) {
      this.problem('engine', `leaving the lobby: ${textOf(e)}`);
    }
    this.client.close();
  }

  // ---- inside ----

  private attach(): void {
    const c = this.client;
    this.offs.push(
      c.on('refused', (r) => this.problem('refused', `${r.code}: ${r.message}`)),
      c.on('reject', (r) => this.problem('rejected', `${r.refType} ${r.code}: ${r.message}`)),
      c.on('engineError', (x) => this.problem('engine', `${x.where}: ${x.error.message}`)),
      c.on('desync', (d) => this.problem('engine', `the ghost's log does not match the lobby's (${d.context})`)),
      c.on('joined', (ack) => this.keepLast(ack)),
      c.on('roster', (ack) => this.keepLast(ack)),
      c.on('ready', (ready) => this.onNewGame(ready.ballsPerGame)),
      c.on('nextGame', () => this.onNewGame(null)),
      c.on('myTurn', (grant) => this.onMyTurn(grant)),
      c.on('ballEnd', (msg) => this.onBallEnd(msg)),
      c.on('turnPassed', (msg) => this.onTurnPassed(msg)),
      c.on('forfeit', (msg) => {
        if (msg.payload.player !== this.playerId) return;
        this.stopGame();
        this.over = true;
      }),
      c.on('matchEnded', () => this.stopGame()),
      c.on('lobbyClosed', () => this.stopGame()),
      this.replay.onTurnEnded((index) => this.onTurnEnded(index)),
    );
  }

  private problem(kind: GhostProblemKind, message: string): void {
    try {
      this.onProblem?.({ kind, message });
    } catch {
      // What the caller does with a problem is not the ghost's to fail on.
    }
  }

  /** One thing said to the lobby. A value the protocol does not take (a recorded score that is no score) is a problem, not a throw. */
  private say(what: string, fn: () => void): void {
    if (this.closed) return;
    try {
      fn();
    } catch (e) {
      this.problem('recording', `${what} could not be sent: ${textOf(e)}`);
    }
  }

  /** The score the ghost has when turn `index` begins: the final score of the turn before (0 before the first). */
  private scoreBefore(index: number): number {
    const before = this.turns[Math.min(index, this.turns.length) - 1];
    return before ? before.finalScore : 0;
  }

  /**
   * The challenger goes first: the ghost stays last in the lobby's order of play. One member is moved before it per
   * HELLO_ACK; the HELLO_ACK that answers the move shows the next, if there is one. Not while a start is announced:
   * the order cannot be changed then, and the start's players are said already.
   */
  private keepLast(ack: PayloadOf<'HELLO_ACK'>): void {
    const ids = ack.order?.ids;
    if (this.closed || !ids || ack.start) return;
    const at = ids.indexOf(this.playerId);
    const after = at < 0 ? undefined : ids[at + 1];
    if (after === undefined) return;
    this.say('the order of play', () => void this.client.moveInOrder(after, this.playerId));
  }

  /** A game begins (a match's first, or the next of a series): the recording starts over. */
  private onNewGame(ballsPerGame: number | null): void {
    this.stopGame();
    this.turnIndex = 0;
    this.over = false;
    if (ballsPerGame !== null && ballsPerGame !== this.ballsPerGame) {
      this.problem('recording', `the match plays ${ballsPerGame} balls a game and the recording ${this.ballsPerGame}`);
    }
  }

  /** Whatever turn is in flight is over without a word (the match ended, the ghost was counted out): the replay is stopped. */
  private stopGame(): void {
    this.cancelTurn();
    this.ended = null;
  }

  private cancelTurn(): void {
    const run = this.running;
    this.running = null;
    this.stopStates();
    if (!run) return;
    try {
      // Its `onTurnEnded` finds no turn running here, and says nothing.
      this.replay.skip();
    } catch (e) {
      this.problem('replay', `stopping turn ${run.index + 1}: ${textOf(e)}`);
    }
  }

  private stopStates(): void {
    if (this.stateTimer !== null) this.clock.clearTimeout(this.stateTimer);
    this.stateTimer = null;
  }

  private onMyTurn(grant: GrantBody): void {
    if (this.closed || this.over) return;
    // The same turn's grant, issued again while the turn replays: its end answers whichever grant is held then.
    if (this.running) return;
    // The turn ended into a grant that was taken back before the lobby's PC read the end: said again for this one.
    if (this.ended) return this.sendEnd();
    const index = this.turnIndex;
    const turn = this.turns[index];
    if (!turn) {
      const score = this.scoreBefore(index);
      this.problem('extra_turn', `the lobby gave the ghost turn ${index + 1} (ball ${grant.ballNumber}) and the recording holds ${this.turns.length}: ended at once at ${score}`);
      this.ended = { index, finalScore: score, shootAgain: false };
      this.sendEnd();
      return;
    }
    if (turn.ballNumber !== grant.ballNumber) {
      this.problem('recording', `turn ${index + 1} of the recording is ball ${turn.ballNumber} and the lobby granted ball ${grant.ballNumber}`);
    }
    const run = { index };
    this.running = run;
    this.saidScore = this.scoreBefore(index);
    let started: Promise<void>;
    try {
      started = this.replay.startTurn(index);
    } catch (e) {
      started = Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    started.then(
      () => {
        if (this.running === run) this.sayScore(run, turn);
      },
      (e: unknown) => {
        if (this.running !== run) return;
        // A turn never sticks: one the replay cannot play ends now, with what the recording says it ended at.
        this.problem('replay', `turn ${index + 1} did not start (${textOf(e)}): ended at once at its recorded score`);
        this.onTurnEnded(index);
      },
    );
  }

  /** STATE along the turn's timeline, on the replay's clock: the score the replay has reached, when it is news. */
  private sayScore(run: { index: number }, turn: GhostTurn): void {
    this.stateTimer = null;
    if (this.running !== run || this.closed) return;
    const pos = this.replay.positionMs();
    let score = this.scoreBefore(run.index);
    let nextAt: number | null = null;
    for (const [at, s] of turn.scores) {
      if (at > pos) {
        nextAt = at;
        break;
      }
      score = s;
    }
    if (score !== this.saidScore) {
      this.saidScore = score;
      const ballNumber = this.client.myGrant?.ballNumber ?? turn.ballNumber;
      this.say('STATE', () => this.client.reportState({ ballNumber, score, ballInPlay: true, tilt: false }));
    }
    // Nothing more to say in this turn once the timeline is behind the replay: its end says the final score.
    if (nextAt === null) return;
    this.stateTimer = this.clock.setTimeout(() => this.sayScore(run, turn), Math.max(this.stateIntervalMs, nextAt - pos));
  }

  /** The replay says turn `index` is over: at its recorded end, or at a skip. */
  private onTurnEnded(index: number): void {
    const run = this.running;
    if (this.closed || !run || run.index !== index) return;
    this.running = null;
    this.stopStates();
    const turn = this.turns[index];
    if (!turn) return;
    this.ended = { index, finalScore: turn.finalScore, shootAgain: turn.shootAgain };
    this.sendEnd();
  }

  /** BALL_END for the turn that ended, into the grant the ghost holds. Without one it waits for the grant to be issued again. */
  private sendEnd(): void {
    const e = this.ended;
    const grant = this.client.myGrant;
    if (!e || !grant) return;
    // A RESUME took the grant back and the new one is on its way: an end for the old number would be refused.
    if (this.client.state.currentGrant?.grant.grantSeq !== grant.grantSeq) return;
    this.say('BALL_END', () => void this.client.reportBallEnd(e.finalScore, 'nvram', e.shootAgain));
  }

  /** The ghost's BALL_END is in the log: that turn is used up. */
  private onBallEnd(msg: Message<'BALL_END'>): void {
    const e = this.ended;
    if (msg.from !== this.playerId || !e) return;
    this.ended = null;
    this.turnIndex = e.index + 1;
    this.afterTurn();
  }

  /** The lobby's PC ended the ghost's ball by hand: the replay stops, and the recording goes on at a later ball. */
  private onTurnPassed(msg: Message<'TURN_PASS'>): void {
    if (msg.payload.player !== this.playerId) return;
    const index = this.running?.index ?? this.ended?.index;
    this.stopGame();
    if (index === undefined) return;
    let next = index + 1;
    while (next < this.turns.length && (this.turns[next] as GhostTurn).ballNumber <= msg.payload.ballNumber) next += 1;
    this.turnIndex = next;
    this.afterTurn();
  }

  /** A turn was used up: is the ghost's game over, and does the lobby know? */
  private afterTurn(): void {
    const mine = this.client.state.players[this.playerId];
    if (!mine || mine.status !== 'playing') {
      this.over = true;
      return;
    }
    if (this.turnIndex < this.turns.length) return;
    // The recorded game ended here and the lobby would grant on: said as a companion says its table's game over. A
    // grant that crossed it on the way (the last recorded ball said shoot-again) is taken back by the GAME_OVER.
    this.over = true;
    const last = this.turns[this.turns.length - 1];
    const finalScore = last ? last.finalScore : 0;
    const ballsPlayed = Math.max(mine.ballsPlayed, last ? last.ballNumber : 0);
    this.problem('recording', `the recording ends after ${this.turns.length} turns (ball ${ballsPlayed}) and the match plays ${this.client.state.ballsPerGame} balls: the ghost's game is over at ${finalScore}`);
    this.say('GAME_OVER', () => this.client.reportGameOver(finalScore, ballsPlayed));
  }
}
