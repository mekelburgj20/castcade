/**
 * Ghost match (WORK A19.5, A19.6): the panel page's part of a ghost, with the page script on fakes of its own (a
 * `MediaRecorder`, an `Audio` element with a clock, an `AudioContext` whose nodes remember what they are connected
 * to, timers the test runs): the takes of a recording in a lobby of one, a recorded turn's sound played where the
 * turn's clock stands, its stop, and the stage that gives its room to the scores while a recorded player is up.
 */
import { describe, expect, it } from 'vitest';
import { ghostPlayerId } from '../ghost/ghost-player.js';
import { GHOST_SOUND } from './ghost-sound.js';
import type { PanelState } from './match-media-types.js';
import { PANEL_CHANNELS, panelPageHtml, recordedUp, stageText } from './panel-page.js';

const GHOST = ghostPlayerId('6f1c2c1e-8f0a-4a57-9f0e-2a4f6f0f3c11');

const state = (o: Partial<PanelState> = {}): PanelState => ({
  playerUp: GHOST,
  myTurn: false,
  ball: 2,
  ballsPerGame: 3,
  players: [
    { id: 'owner', name: 'Owner', score: 10, ballsDone: 1, isUp: false, flags: [] },
    { id: GHOST, name: 'Krobs (ghost)', score: 20, ballsDone: 1, isUp: true, flags: [] },
  ],
  phase: 'playing',
  result: null,
  message: "Krobs' recorded ball 2",
  mic: 'open',
  ...o,
});

describe('recordedUp: a recorded player is up (the radio view)', () => {
  it('only while a member whose id is a ghost`s is up, in a game', () => {
    expect(GHOST.startsWith('ghost.')).toBe(true);
    expect(recordedUp(state())).toBe(true);
    expect(recordedUp(state({ phase: 'paused' }))).toBe(true);
    expect(recordedUp(state({ playerUp: 'owner', myTurn: true }))).toBe(false);
    expect(recordedUp(state({ playerUp: 'krobs' }))).toBe(false);
    expect(recordedUp(state({ phase: 'over', playerUp: null }))).toBe(false);
    expect(recordedUp(state({ phase: 'idle', playerUp: null }))).toBe(false);
    expect(recordedUp(null)).toBe(false);
    // What the stage said before, over an empty panel: a table that would never come.
    expect(stageText(state(), false, true)).toBe("WAITING FOR KROBS (GHOST)'S TABLE");
  });
});

// ---- the page script on fakes ----

let nextId = 0;
class FakeTrack {
  enabled = true;
  readyState = 'live';
  contentHint = '';
  readonly id = `t${++nextId}`;
  constructor(readonly kind: 'audio' | 'video') {}
  stop(): void {
    this.readyState = 'ended';
  }
  addEventListener(): void {}
}
class FakeStream {
  tracks: FakeTrack[];
  readonly id = `s${++nextId}`;
  constructor(tracks: FakeTrack[] = []) {
    this.tracks = [...tracks];
  }
  getTracks(): FakeTrack[] {
    return [...this.tracks];
  }
  getAudioTracks(): FakeTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks(): FakeTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  addTrack(t: FakeTrack): void {
    this.tracks.push(t);
  }
  removeTrack(t: FakeTrack): void {
    this.tracks = this.tracks.filter((x) => x !== t);
  }
}
class FakeElement {
  textContent = '';
  className = '';
  srcObject: unknown = null;
  children: FakeElement[] = [];
  async play(): Promise<void> {}
  appendChild(c: FakeElement): void {
    this.children.push(c);
  }
  append(...c: FakeElement[]): void {
    this.children.push(...c);
  }
  replaceChildren(): void {
    this.children = [];
  }
  getContext(): unknown {
    return { fillRect() {}, fillText() {}, drawImage() {} };
  }
  captureStream(): FakeStream {
    return new FakeStream([new FakeTrack('video')]);
  }
}

/** A node of the audio graph: what it is connected to. */
class FakeNode {
  to: unknown[] = [];
  disconnected = false;
  connect(to: unknown): void {
    this.to.push(to);
  }
  disconnect(): void {
    this.disconnected = true;
  }
}
class FakeGain extends FakeNode {
  fades: Array<{ to: number; at: number; over: number }> = [];
  gain = { value: 1, setTargetAtTime: (to: number, at: number, over: number) => void this.fades.push({ to, at, over }) };
}
class FakeDest extends FakeNode {
  channelCount = 0;
  stream = new FakeStream([new FakeTrack('audio')]);
}
class FakeSource extends FakeNode {
  constructor(readonly of: unknown) {
    super();
  }
}
class FakeAudioContext {
  static all: FakeAudioContext[] = [];
  state = 'running';
  currentTime = 12.5;
  destination = { kind: 'speakers' };
  dests: FakeDest[] = [];
  streamSources: FakeSource[] = [];
  elementSources: FakeSource[] = [];
  gains: FakeGain[] = [];
  audioWorklet = { addModule: async (): Promise<void> => undefined };
  constructor(readonly opts: unknown) {
    FakeAudioContext.all.push(this);
  }
  createMediaStreamDestination(): FakeDest {
    const d = new FakeDest();
    this.dests.push(d);
    return d;
  }
  createMediaStreamSource(stream: FakeStream): FakeSource {
    if (stream.getAudioTracks().length === 0) throw new Error('InvalidStateError: no audio track');
    const s = new FakeSource(stream);
    this.streamSources.push(s);
    return s;
  }
  createMediaElementSource(el: unknown): FakeSource {
    const s = new FakeSource(el);
    this.elementSources.push(s);
    return s;
  }
  createGain(): FakeGain {
    const g = new FakeGain();
    this.gains.push(g);
    return g;
  }
  async resume(): Promise<void> {
    this.state = 'running';
  }
  sinkId = '';
  async setSinkId(id: string): Promise<void> {
    this.sinkId = id;
  }
  async close(): Promise<void> {
    this.state = 'closed';
  }
}
class FakeWorkletNode extends FakeNode {
  static last: FakeWorkletNode | null = null;
  posted: unknown[] = [];
  port = { postMessage: (m: unknown) => void this.posted.push(m) };
  constructor() {
    super();
    FakeWorkletNode.last = this;
  }
}
class FakeBlob {
  readonly size: number;
  constructor(
    readonly parts: unknown[],
    readonly opts?: { type?: string },
  ) {
    this.size = parts.reduce((n: number, p) => n + (typeof p === 'string' ? p.length : (p as Uint8Array).byteLength), 0);
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const b = Buffer.concat(this.parts.map((p) => (typeof p === 'string' ? Buffer.from(p) : Buffer.from(p as Uint8Array))));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }
}
/** A recorder: `cut` hands over a piece as the timeslice does; `stop` hands over the last piece, then says it stopped. */
class FakeRecorder {
  static all: FakeRecorder[] = [];
  static supported = true;
  static asked: string[] = [];
  static isTypeSupported(mime: string): boolean {
    FakeRecorder.asked.push(mime);
    return FakeRecorder.supported;
  }
  state = 'inactive';
  slice: number | null = null;
  ondataavailable: ((e: { data: FakeBlob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(
    readonly stream: FakeStream,
    readonly opts: { mimeType: string; audioBitsPerSecond: number },
  ) {
    FakeRecorder.all.push(this);
  }
  start(slice: number): void {
    this.state = 'recording';
    this.slice = slice;
  }
  cut(text: string): void {
    this.ondataavailable?.({ data: new FakeBlob([text]) });
  }
  stop(): void {
    this.state = 'inactive';
    this.cut('|end');
    this.onstop?.();
  }
}
/** An element that plays a file: the test moves `currentTime` as the file would. */
class FakeAudio {
  static all: FakeAudio[] = [];
  src = '';
  preload = '';
  volume = 1;
  currentTime = 0;
  playbackRate = 1;
  paused = true;
  ended = false;
  srcObject: unknown = null;
  autoplay = false;
  muted = false;
  plays = 0;
  constructor() {
    FakeAudio.all.push(this);
  }
  async play(): Promise<void> {
    this.plays++;
    this.paused = false;
  }
  pause(): void {
    this.paused = true;
  }
}

function loadPage(o: { recorder?: boolean } = {}) {
  const html = panelPageHtml({ vr: false });
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? '';
  const handlers = new Map<string, (e: unknown, arg: unknown) => void>();
  const sent: { channel: string; arg: unknown }[] = [];
  const els = new Map<string, FakeElement>();
  const document = {
    getElementById: (id: string) => {
      if (!els.has(id)) els.set(id, new FakeElement());
      return els.get(id)!;
    },
    createElement: () => new FakeElement(),
  };
  const mics: FakeTrack[] = [];
  const navigator = {
    mediaDevices: {
      getUserMedia: async (c: { video?: unknown }) => {
        if (c.video) throw new Error('no capture here');
        const t = new FakeTrack('audio');
        mics.push(t);
        return new FakeStream([t]);
      },
      getDisplayMedia: async () => {
        throw new Error('no display media');
      },
      enumerateDevices: async () => [{ kind: 'audiooutput', deviceId: 'headset', label: 'Headset' }],
      addEventListener: () => undefined,
    },
  };
  const electron = {
    ipcRenderer: {
      on: (ch: string, cb: (e: unknown, arg: unknown) => void) => handlers.set(ch, cb),
      send: (channel: string, arg?: unknown) => sent.push({ channel, arg }),
    },
  };
  FakeAudioContext.all = [];
  FakeWorkletNode.last = null;
  FakeAudio.all = [];
  FakeRecorder.all = [];
  FakeRecorder.asked = [];
  const urls: string[] = [];
  const revoked: string[] = [];
  const url = {
    createObjectURL: (b: FakeBlob) => {
      const u = `blob:${urls.length}:${b.opts?.type ?? ''}`;
      urls.push(u);
      return u;
    },
    revokeObjectURL: (u: string) => void revoked.push(u),
  };
  const clock = { t: 1_800_000_000_000 };
  const intervals: Array<{ fn: () => void; ms: number; id: number; off: boolean }> = [];
  const timeouts: Array<{ fn: () => void; ms: number; id: number; off: boolean }> = [];
  let ids = 0;
  const run = new Function('require', 'document', 'navigator', 'MediaStream', 'RTCPeerConnection', 'Audio', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'AudioContext', 'AudioWorkletNode', 'URL', 'Blob', 'MediaRecorder', 'Date', script);
  run(
    () => electron,
    document,
    navigator,
    FakeStream,
    class {},
    FakeAudio,
    (fn: () => void, ms: number) => {
      intervals.push({ fn, ms, id: ++ids, off: false });
      return ids;
    },
    (id: number) => {
      for (const i of intervals) if (i.id === id) i.off = true;
    },
    (fn: () => void, ms: number) => {
      timeouts.push({ fn, ms, id: ++ids, off: false });
      return ids;
    },
    (id: number) => {
      for (const t of timeouts) if (t.id === id) t.off = true;
    },
    FakeAudioContext,
    FakeWorkletNode,
    url,
    FakeBlob,
    o.recorder === false ? undefined : FakeRecorder,
    { now: () => clock.t },
  );
  const emit = (ch: string, arg?: unknown): void => handlers.get(ch)?.({}, arg);
  const of = (channel: string): unknown[] => sent.filter((s) => s.channel === channel).map((s) => s.arg);
  /** The timers that wait, as (ms) they were set with; `fire` runs those of that length once. */
  const waiting = (): number[] => timeouts.filter((t) => !t.off).map((t) => t.ms);
  const fire = (ms: number): void => {
    for (const t of timeouts.filter((x) => !x.off && x.ms === ms)) {
      t.off = true;
      t.fn();
    }
  };
  const tick = (ms: number): void => {
    for (const i of intervals) if (i.ms === ms && !i.off) i.fn();
  };
  return { sent, emit, of, waiting, fire, tick, clock, mics, urls, revoked, el: (id: string) => document.getElementById(id), logs: () => of(PANEL_CHANNELS.log).map(String) };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

/** A lobby of this PC alone: the page is attached with nobody to connect to. */
const ALONE = { localId: 'owner', peers: [], ice: [], capture: null, micDeviceId: null, muted: false, sending: false };
const text = (bytes: unknown): string => Buffer.from(bytes as Uint8Array).toString();

describe('the panel page says whether it can record a ghost`s sound', () => {
  it('at its load: yes with a MediaRecorder that writes Opus in WebM, no without one', () => {
    const p = loadPage();
    expect(p.of(PANEL_CHANNELS.ghostCan)).toEqual([true]);
    expect(FakeRecorder.asked).toEqual(['audio/webm;codecs=opus']);
    // Said before the page is ready: main knows before anything is asked of it.
    expect(p.sent.findIndex((s) => s.channel === PANEL_CHANNELS.ghostCan)).toBeLessThan(p.sent.findIndex((s) => s.channel === PANEL_CHANNELS.ready));

    FakeRecorder.supported = false;
    expect(loadPage().of(PANEL_CHANNELS.ghostCan)).toEqual([false]);
    FakeRecorder.supported = true;
    expect(loadPage({ recorder: false }).of(PANEL_CHANNELS.ghostCan)).toEqual([false]);
  });

  it('a take asked of a page that cannot record answers with no track and the reason', async () => {
    const p = loadPage({ recorder: false });
    p.emit(PANEL_CHANNELS.attach, ALONE);
    await settle();
    p.emit(PANEL_CHANNELS.ghostRec, { op: 'start', take: 0, voice: true });
    expect(p.of(PANEL_CHANNELS.ghostRecStarted)).toEqual([{ take: 0, table: null, voice: null, error: 'unsupported' }]);
  });
});

describe('the panel page records a ghost`s sound (a lobby of one)', () => {
  it('a take: the table ring and the microphone each into a recorder of their own; the next take ends the one before in the same step; the pieces go to main in order', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ALONE);
    await settle();
    // Nobody to send to: no table track exists yet, and frames from the helper are dropped.
    expect(FakeWorkletNode.last).toBeNull();
    p.emit(PANEL_CHANNELS.tablePcm, new Uint8Array(new Float32Array([0.1, -0.1]).buffer));
    expect(FakeWorkletNode.last).toBeNull();

    p.clock.t += 500;
    p.emit(PANEL_CHANNELS.ghostRec, { op: 'start', take: 0, voice: true });
    await settle();
    const ctx = FakeAudioContext.all[0]!;
    // The table ring was started for the recording, and plays into a destination that is the recorder's alone.
    const ring = FakeWorkletNode.last!;
    expect(ring).not.toBeNull();
    const [tableRec, voiceRec] = FakeRecorder.all;
    expect(FakeRecorder.all).toHaveLength(2);
    expect(tableRec!.opts).toEqual({ mimeType: GHOST_SOUND.mime, audioBitsPerSecond: 96_000 });
    expect(voiceRec!.opts).toEqual({ mimeType: GHOST_SOUND.mime, audioBitsPerSecond: 32_000 });
    expect([tableRec!.state, tableRec!.slice, voiceRec!.state, voiceRec!.slice]).toEqual(['recording', 1000, 'recording', 1000]);
    const tableDest = ctx.dests.find((d) => d.stream === tableRec!.stream)!;
    const voiceDest = ctx.dests.find((d) => d.stream === voiceRec!.stream)!;
    expect(tableDest).not.toBe(voiceDest);
    expect(ring.to).toContain(tableDest);
    expect(tableDest.channelCount).toBe(2);
    expect(voiceDest.channelCount).toBe(1);
    // The voice: a source on the microphone's track, into its own destination and nowhere else.
    const mic = ctx.streamSources.at(-1)!;
    expect((mic.of as FakeStream).getAudioTracks()).toEqual([p.mics[0]]);
    expect(mic.to).toEqual([voiceDest]);
    // Main is told when each recorder started, on the wall clock.
    expect(p.of(PANEL_CHANNELS.ghostRecStarted)).toEqual([{ take: 0, table: p.clock.t, voice: p.clock.t, error: null }]);

    // The helper's frames reach the ring though nothing is sent to anybody.
    p.emit(PANEL_CHANNELS.tablePcm, new Uint8Array(new Float32Array([0.1, -0.1]).buffer));
    expect(ring.posted.filter((m) => m instanceof ArrayBuffer)).toHaveLength(1);

    // A second of sound, then the next turn's take: the first take's recorders stop in the same step.
    tableRec!.cut('table-a');
    voiceRec!.cut('voice-a');
    p.clock.t += 60_000;
    p.emit(PANEL_CHANNELS.ghostRec, { op: 'start', take: 1, voice: true });
    await settle();
    expect([tableRec!.state, voiceRec!.state]).toEqual(['inactive', 'inactive']);
    expect(FakeRecorder.all).toHaveLength(4);
    expect(p.of(PANEL_CHANNELS.ghostRecStarted)[1]).toEqual({ take: 1, table: p.clock.t, voice: p.clock.t, error: null });
    // The first take's pieces, each file's in order, then its end.
    const data = p.of(PANEL_CHANNELS.ghostRecData) as Array<{ take: number; kind: string; bytes: Uint8Array }>;
    expect(data.filter((d) => d.take === 0 && d.kind === 'table').map((d) => text(d.bytes))).toEqual(['table-a', '|end']);
    expect(data.filter((d) => d.take === 0 && d.kind === 'voice').map((d) => text(d.bytes))).toEqual(['voice-a', '|end']);
    expect(data.every((d) => d.bytes instanceof Uint8Array)).toBe(true);
    expect(p.of(PANEL_CHANNELS.ghostRecEnd)).toEqual([
      { take: 0, kind: 'table', error: null },
      { take: 0, kind: 'voice', error: null },
    ]);
    const order = p.sent.filter((s) => s.channel === PANEL_CHANNELS.ghostRecData || s.channel === PANEL_CHANNELS.ghostRecEnd).map((s) => `${s.channel === PANEL_CHANNELS.ghostRecEnd ? 'end' : 'data'} ${(s.arg as { kind: string }).kind}`);
    expect(order.indexOf('end table')).toBeGreaterThan(order.lastIndexOf('data table'));

    // The microphone is changed while a take runs: the recording moves to the new track.
    p.emit(PANEL_CHANNELS.microphone, 'another-mic');
    await settle();
    expect(p.mics).toHaveLength(2);
    expect(mic.disconnected).toBe(true);
    const mic2 = ctx.streamSources.at(-1)!;
    expect((mic2.of as FakeStream).getAudioTracks()).toEqual([p.mics[1]]);
    expect(mic2.to).toEqual([voiceDest]);
    // A muted microphone is a disabled track: the voice file holds silence, by the player's own mute.
    p.emit(PANEL_CHANNELS.muted, true);
    expect(p.mics[1]!.enabled).toBe(false);

    // Stop: the take's files end, and the helper's frames are dropped again.
    p.emit(PANEL_CHANNELS.ghostRec, { op: 'stop' });
    await settle();
    expect(FakeRecorder.all.every((r) => r.state === 'inactive')).toBe(true);
    expect((p.of(PANEL_CHANNELS.ghostRecEnd) as Array<{ take: number }>).filter((e) => e.take === 1)).toHaveLength(2);
    expect(mic2.disconnected).toBe(true);
    const posted = ring.posted.length;
    p.emit(PANEL_CHANNELS.tablePcm, new Uint8Array(new Float32Array([0.1, -0.1]).buffer));
    expect(ring.posted.length).toBe(posted);
  });

  it('without the voice no microphone is recorded; a take with no microphone says so and still records the table', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ALONE);
    await settle();
    p.emit(PANEL_CHANNELS.ghostRec, { op: 'start', take: 4, voice: false });
    await settle();
    expect(FakeRecorder.all).toHaveLength(1);
    expect(FakeRecorder.all[0]!.opts.audioBitsPerSecond).toBe(96_000);
    expect(p.of(PANEL_CHANNELS.ghostRecStarted)).toEqual([{ take: 4, table: p.clock.t, voice: null, error: null }]);
    expect(FakeAudioContext.all[0]!.streamSources).toHaveLength(0);

    // The page is detached (the lobby closed): the take ends.
    p.emit(PANEL_CHANNELS.detach);
    await settle();
    expect(FakeRecorder.all[0]!.state).toBe('inactive');
    expect(p.of(PANEL_CHANNELS.ghostRecEnd)).toEqual([{ take: 4, kind: 'table', error: null }]);
    // Asked for the voice with no microphone open: the table alone, and the reason.
    p.emit(PANEL_CHANNELS.ghostRec, { op: 'start', take: 5, voice: true });
    await settle();
    expect(p.of(PANEL_CHANNELS.ghostRecStarted)[1]).toEqual({ take: 5, table: p.clock.t, voice: null, error: 'no microphone' });
  });
});

describe('the panel page plays a recorded turn`s sound', () => {
  const order = (p: ReturnType<typeof loadPage>, over: Record<string, unknown> = {}) => ({
    turn: 0,
    at: p.clock.t,
    positionMs: 0,
    table: { bytes: new Uint8Array([1, 2, 3]), offsetMs: -12 },
    voice: { bytes: new Uint8Array([4, 5]), offsetMs: 35 },
    ...over,
  });

  it('D2.14: the recorded voice plays on the output picked for the voices, the recorded table on the table`s; a pick mid-turn goes on where the clock stands', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, { ...ALONE, outputs: { voice: 'headset', table: null } });
    await settle();
    p.emit(PANEL_CHANNELS.ghostPlay, order(p));
    await settle();
    const sinkOf = (el: FakeAudio) => FakeAudioContext.all.find((c) => c.elementSources.some((s) => s.of === el))?.sinkId;
    expect(FakeAudio.all.map(sinkOf)).toEqual(['', 'headset']);
    p.clock.t += 10_000;
    p.emit(PANEL_CHANNELS.outputs, { voice: null, table: 'headset' });
    await settle();
    // Two new elements, ten seconds in; the two of before are silenced and let go.
    expect(FakeAudio.all).toHaveLength(4);
    const [oldTable, oldVoice, table, voice] = FakeAudio.all;
    expect([table, voice].map((e) => sinkOf(e!))).toEqual(['headset', '']);
    expect(table!.currentTime).toBeCloseTo(9.972, 6);
    p.fire(GHOST_SOUND.fadeMs);
    expect([oldTable!.paused, oldVoice!.paused]).toEqual([true, true]);
  });

  it('each file from an element of its own, through a fade and its own volume, started where the turn`s clock says; kept in step; faded out at the stop', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ALONE);
    await settle();
    p.emit(PANEL_CHANNELS.volume, { voice: 150, table: 80 });
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
    p.emit(PANEL_CHANNELS.ghostPlay, order(p));
    await settle();
    const ctx = FakeAudioContext.all[0]!;
    const [table, voice] = FakeAudio.all;
    expect(FakeAudio.all).toHaveLength(2);
    expect([table!.src, voice!.src]).toEqual(['blob:0:audio/webm', 'blob:1:audio/webm']);
    // element → fade → level → the speakers; the table at the table's volume, the voice at the voice's.
    const graph = (el: FakeAudio) => {
      const src = ctx.elementSources.find((s) => s.of === el)!;
      const fade = src.to[0] as FakeGain;
      const level = fade.to[0] as FakeGain;
      return { src, fade, level };
    };
    expect(graph(table!).level.gain.value).toBe(0.8);
    expect(graph(voice!).level.gain.value).toBe(1.5);
    expect(graph(table!).level.to).toEqual([ctx.destination]);
    // The turn's clock stands at 0. The table's recorder started 12 ms before the turn's KEYFRAME, the picture is
    // shown 100 ms late and the sound was 60 ms old when recorded: f = 0 − 100 + 12 + 60 = −28, so it starts in 28 ms.
    // The voice's started 35 ms after: f = 0 − 100 − 35 + 30 = −105.
    expect([table!.plays, voice!.plays]).toEqual([0, 0]);
    expect(p.waiting().sort((a, b) => a - b)).toEqual([28, 105]);
    p.clock.t += 28;
    p.fire(28);
    expect([table!.plays, table!.currentTime, voice!.plays]).toEqual([1, 0, 0]);
    p.clock.t += 77;
    p.fire(105);
    expect([voice!.plays, voice!.currentTime]).toEqual([1, 0]);

    // Every 250 ms each file is held against the turn's clock. Ten seconds in, the table file should be at 9.972 s.
    p.clock.t += 10_000 - 105;
    table!.currentTime = 9.972;
    voice!.currentTime = 9.895;
    p.tick(GHOST_SOUND.syncMs);
    expect([table!.playbackRate, voice!.playbackRate]).toEqual([1, 1]);
    // 80 ms behind: a little faster until it is back; 80 ms ahead: a little slower.
    table!.currentTime = 9.892;
    voice!.currentTime = 9.975;
    p.tick(GHOST_SOUND.syncMs);
    expect([table!.playbackRate, voice!.playbackRate]).toEqual([1.05, 0.95]);
    table!.currentTime = 9.972;
    p.tick(GHOST_SOUND.syncMs);
    expect(table!.playbackRate).toBe(1);
    // Far off (the page stood still): put in place at once.
    table!.currentTime = 2;
    p.tick(GHOST_SOUND.syncMs);
    expect(table!.currentTime).toBeCloseTo(9.972, 6);

    // "Hear the other table" off: the ghost's table is silent, its voice is not; the volume keys reach both.
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: false });
    expect([graph(table!).level.gain.value, graph(voice!).level.gain.value]).toEqual([0, 1.5]);
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
    p.emit(PANEL_CHANNELS.volume, { voice: 100, table: 250 });
    expect([graph(table!).level.gain.value, graph(voice!).level.gain.value]).toEqual([2.5, 1]);

    // The turn's end (or Skip): a short fade, then the elements stop and their files are let go.
    p.emit(PANEL_CHANNELS.ghostStop);
    expect(graph(table!).fade.fades).toEqual([{ to: 0, at: 12.5, over: GHOST_SOUND.fadeMs / 4000 }]);
    expect(table!.paused).toBe(false);
    p.fire(GHOST_SOUND.fadeMs);
    expect([table!.paused, voice!.paused]).toEqual([true, true]);
    expect(p.revoked).toEqual(['blob:0:audio/webm', 'blob:1:audio/webm']);
    // Nothing is held in step any more.
    table!.currentTime = 0;
    table!.playbackRate = 1;
    p.tick(GHOST_SOUND.syncMs);
    expect(table!.playbackRate).toBe(1);
    expect(p.logs().some((l) => l.includes('ghost sound: recorded turn 1: table sound'))).toBe(true);
  });

  it('a turn that follows on from the one before starts inside its file; an order that comes late is caught up; a stop before the start plays nothing', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ALONE);
    await settle();
    // The turn's clock stood at 800 ms (the gap after the turn before) when main looked, and that was 40 ms ago.
    p.emit(PANEL_CHANNELS.ghostPlay, order(p, { turn: 1, at: p.clock.t - 40, positionMs: 800, voice: null }));
    await settle();
    const table = FakeAudio.all[0]!;
    // f = 840 − 100 + 12 + 60 = 812: past the 250 ms, so the file starts there, at once.
    expect(table.plays).toBe(1);
    expect(table.currentTime).toBeCloseTo(0.812, 6);
    expect(p.waiting()).toEqual([]);

    // A new order while one plays: the one before stops first.
    p.emit(PANEL_CHANNELS.ghostPlay, order(p, { turn: 2, positionMs: 150, voice: null }));
    await settle();
    const next = FakeAudio.all[1]!;
    // f = 150 − 100 + 12 + 60 = 122: a little late, under the 250 ms: from its start, and the sync step catches it up.
    expect([next.plays, next.currentTime]).toEqual([1, 0]);
    p.tick(GHOST_SOUND.syncMs);
    expect(next.playbackRate).toBe(1.05);
    p.fire(GHOST_SOUND.fadeMs);
    expect(table.paused).toBe(true);

    // Skip before a file has begun: its start is taken back.
    p.emit(PANEL_CHANNELS.ghostPlay, order(p, { turn: 3, table: { bytes: new Uint8Array([9]), offsetMs: 400 }, voice: null }));
    await settle();
    const late = FakeAudio.all[2]!;
    expect(p.waiting()).toContain(440);
    p.emit(PANEL_CHANNELS.ghostStop);
    expect(p.waiting()).not.toContain(440);
    p.fire(GHOST_SOUND.fadeMs);
    expect(late.plays).toBe(0);
    // An order with nothing in it, and a stop with nothing playing, do nothing.
    p.emit(PANEL_CHANNELS.ghostPlay, order(p, { table: null, voice: null }));
    p.emit(PANEL_CHANNELS.ghostStop);
    expect(FakeAudio.all).toHaveLength(3);
  });
});

describe('the panel page while a recorded player is up (the radio view)', () => {
  it('the stage gives its room to the scores; with anybody else up it is the stage again', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ALONE);
    await settle();
    p.emit(PANEL_CHANNELS.state, state());
    expect(p.el('stage').className).toBe('radio');
    expect(p.el('strip').className).toBe('radio');
    expect(p.el('strip').children).toHaveLength(2);
    p.emit(PANEL_CHANNELS.state, state({ playerUp: 'owner', myTurn: true }));
    expect(p.el('stage').className).toBe('');
    expect(p.el('strip').className).toBe('');
    p.emit(PANEL_CHANNELS.state, state({ phase: 'over', playerUp: null }));
    expect(p.el('stage').className).toBe('');
    // The page's style has the rule.
    expect(panelPageHtml({ vr: true })).toContain('#stage.radio { display: none; }');
  });
});
