/**
 * D2.8 (2026-11-01): table sound on the panel page: the pure helpers (track routing, the SDP rename, the jitter ring)
 * and the page script on fakes (the table track on every connection from the start, sending and hearing, the receiver
 * playing only the up player's table). Its own fakes, apart from panel-page.test.ts's, with event listeners on the
 * connection and a fake AudioContext.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PanelState } from './match-media-types.js';
import { createTableRing, levelWords, outgoingSdp, PANEL_CHANNELS, panelPageHtml, STATS_MS, TABLE_AUDIO_STREAM_ID, TABLE_RING, tableHeardText, tableInLine, tableOutLine, tablePlays, tableRtpDelta, tableRtpOf, tableWorkletSource, trackRole, VOLUME_NOTE_MS } from './panel-page.js';
import { TABLE_LOG_MS } from './table-sound-stats.js';

const state = (o: Partial<PanelState> = {}): PanelState => ({
  playerUp: 'krobs',
  myTurn: false,
  ball: 2,
  ballsPerGame: 3,
  players: [
    { id: 'owner', name: 'Owner', score: 10, ballsDone: 1, isUp: false, flags: [] },
    { id: 'krobs', name: 'Krobs', score: 20, ballsDone: 1, isUp: true, flags: [] },
  ],
  phase: 'playing',
  result: null,
  message: null,
  mic: 'open',
  ...o,
});

describe('table sound helpers (D2.8)', () => {
  it('trackRole: an audio track in the castcade-table-audio stream is the table; anything else by kind', () => {
    expect(TABLE_AUDIO_STREAM_ID).toBe('castcade-table-audio');
    expect(trackRole('audio', ['castcade-table-audio'])).toBe('table');
    expect(trackRole('audio', ['{a1b2}'])).toBe('audio');
    expect(trackRole('audio', [])).toBe('audio');
    expect(trackRole('video', ['castcade-table-audio'])).toBe('video');
  });

  it('tablePlays: only the player up, only while hearing, never in the lobby or after the result', () => {
    expect(tablePlays(state(), 'krobs', true)).toBe(true);
    expect(tablePlays(state(), 'krobs', false)).toBe(false);
    expect(tablePlays(state(), 'third', true)).toBe(false);
    expect(tablePlays(state({ phase: 'paused' }), 'krobs', true)).toBe(true);
    expect(tablePlays(state({ myTurn: true, playerUp: 'owner' }), 'krobs', true)).toBe(false);
    expect(tablePlays(state({ phase: 'over', playerUp: null }), 'krobs', true)).toBe(false);
    expect(tablePlays(state({ phase: 'idle', playerUp: null }), 'krobs', true)).toBe(false);
    expect(tablePlays(null, 'krobs', true)).toBe(false);
  });

  const SDP = [
    'v=0',
    'o=- 1 2 IN IP4 127.0.0.1',
    's=-',
    'a=msid-semantic: WMS {voice-stream} {tbl-stream}',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111 63',
    'a=mid:0',
    'a=msid:{voice-stream} {mic-track}',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=mid:1',
    'a=msid:{voice-stream} {video-track}',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111 63',
    'a=mid:2',
    'a=msid:{tbl-stream} {tbl-track}',
    'a=rtpmap:111 opus/48000/2',
    'a=fmtp:111 minptime=10;useinbandfec=1',
    'a=ssrc:1234 msid:{tbl-stream} {tbl-track}',
    '',
  ].join('\r\n');

  it('outgoingSdp: renames the table stream everywhere and asks for stereo on its m-section only', () => {
    const out = outgoingSdp(SDP, '{tbl-stream}');
    expect(out).not.toContain('{tbl-stream}');
    expect(out).toContain('a=msid:castcade-table-audio {tbl-track}');
    expect(out).toContain('a=ssrc:1234 msid:castcade-table-audio {tbl-track}');
    expect(out).toContain('WMS {voice-stream} castcade-table-audio');
    const sections = out.split(/\r\nm=/);
    expect(sections[1]).toContain('a=fmtp:111 minptime=10;useinbandfec=1'); // the voice: as it was
    expect(sections[1]).not.toContain('stereo');
    expect(sections[3]).toContain('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1\r\n');
    // Idempotent on the stereo flags; untouched without a table stream.
    expect(outgoingSdp(out.split('castcade-table-audio').join('{tbl-stream}'), '{tbl-stream}')).toBe(out);
    expect(outgoingSdp(SDP, null)).toBe(SDP);
    expect(outgoingSdp(SDP, '{other}')).toBe(SDP);
  });

  it('createTableRing: primes, plays in order, underruns to silence, keeps the delay bounded, flushes', () => {
    const ring = createTableRing(64, 24, 8, 8);
    const L = new Float32Array(2);
    const R = new Float32Array(2);
    ring.write([1, -1, 2, -2]);
    ring.read(L, R);
    expect([...L, ...R]).toEqual([0, 0, 0, 0]); // 4 < prime 8: silence, nothing taken
    expect(ring.buffered()).toBe(4);
    ring.write([3, -3, 4, -4]);
    ring.read(L, R);
    expect([...L]).toEqual([1, 2]);
    expect([...R]).toEqual([-1, -2]);
    ring.read(L, R);
    expect([...L]).toEqual([3, 4]);
    ring.read(L, R); // underrun
    expect([...L]).toEqual([0, 0]);
    // Too much buffered: the oldest go, down to the target, still in L/R pairs.
    const many: number[] = [];
    for (let i = 0; i < 30; i++) many.push(i);
    ring.write(many);
    expect(ring.buffered()).toBe(8);
    ring.read(L, R);
    expect([...L, ...R]).toEqual([22, 24, 23, 25]);
    ring.flush();
    expect(ring.buffered()).toBe(0);
    // A ragged write keeps the pairs (the odd sample is dropped).
    ring.write([9, 8, 7]);
    expect(ring.buffered()).toBe(2);
  });

  it('the worklet source embeds the ring with its sizes and registers the processor', () => {
    const src = tableWorkletSource();
    expect(src).toContain('function createTableRing');
    expect(src).toContain(`createTableRing(${TABLE_RING.capacity}, ${TABLE_RING.high}, ${TABLE_RING.target}, ${TABLE_RING.prime})`);
    expect(src).toContain("registerProcessor('castcade-table-ring'");
    // It parses as a script (the worklet globals are only referenced at run time).
    expect(() => new Function('AudioWorkletProcessor', 'registerProcessor', src)).not.toThrow();
  });
});

describe('table sound lines (D2.8.5)', () => {
  const inbound = (trackIdentifier: string, packetsReceived: number, totalAudioEnergy: number, totalSamplesDuration: number) => ({ type: 'inbound-rtp', kind: 'audio', trackIdentifier, packetsReceived, totalAudioEnergy, totalSamplesDuration });

  it("tableRtpOf: the table track's inbound-rtp by track id, else the only one; out: the media source and its outbound-rtp", () => {
    const voice = inbound('voice', 10, 1, 1);
    const table = inbound('tbl', 500, 0.05, 10);
    expect(tableRtpOf([voice, table, { type: 'inbound-rtp', kind: 'video', trackIdentifier: 'tbl' }], 'tbl', 'in')).toEqual({ packets: 500, energy: 0.05, duration: 10 });
    expect(tableRtpOf([table], 'other-id', 'in')).toEqual({ packets: 500, energy: 0.05, duration: 10 }); // a receiver's own report
    expect(tableRtpOf([voice, table], 'other-id', 'in')).toBeNull(); // two and neither matches: not guessed
    expect(tableRtpOf([], 'tbl', 'in')).toBeNull();
    const ms = { type: 'media-source', kind: 'audio', id: 'ms1', trackIdentifier: 'tbl', totalAudioEnergy: 0.1, totalSamplesDuration: 10 };
    const out = { type: 'outbound-rtp', kind: 'audio', mediaSourceId: 'ms1', packetsSent: 499 };
    const voiceOut = { type: 'outbound-rtp', kind: 'audio', mediaSourceId: 'ms0', packetsSent: 7 };
    expect(tableRtpOf([voiceOut, ms, out, { type: 'media-source', kind: 'audio', id: 'ms0', trackIdentifier: 'mic' }], 'tbl', 'out')).toEqual({ packets: 499, energy: 0.1, duration: 10 });
    expect(tableRtpOf([ms], 'tbl', 'out')).toEqual({ packets: 0, energy: 0.1, duration: 10 });
    expect(tableRtpOf([{ type: 'codec' }], 'tbl', 'out')).toBeNull();
  });

  it('tableRtpDelta: packets and the mean level of the window; a counter that went back is a new connection', () => {
    const d = tableRtpDelta({ packets: 600, energy: 10 * 10 ** -2.3 + 1, duration: 11 }, { packets: 100, energy: 1, duration: 1 })!;
    expect(d.packets).toBe(500);
    expect(d.dbfs).toBeCloseTo(-23, 6);
    expect(tableRtpDelta({ packets: 600, energy: 1, duration: 11 }, { packets: 600, energy: 1, duration: 11 })).toEqual({ packets: 0, energy: 0, duration: 0, dbfs: null });
    expect(tableRtpDelta({ packets: 50, energy: 0, duration: 1 }, { packets: 900, energy: 3, duration: 30 })).toEqual({ packets: 50, energy: 0, duration: 1, dbfs: -Infinity });
    expect(tableRtpDelta(null, { packets: 1, energy: 0, duration: 0 })).toBeNull();
  });

  it('levelWords, tableHeardText: the level and whether it plays, in words', () => {
    expect(levelWords(-23.4)).toBe('level -23 dBFS');
    expect(levelWords(-Infinity)).toBe('silent (below -90 dBFS)');
    expect(levelWords(-95)).toBe('silent (below -90 dBFS)');
    expect(levelWords(null)).toBe('level not measured');
    const p = { hear: true, via: 'gain' as const, gain: 0.5, ctxState: 'running', paused: false, muted: true };
    expect(tableHeardText(p)).toBe('playing at 50 %');
    expect(tableHeardText({ ...p, gain: 2.5 })).toBe('playing at 250 %');
    expect(tableHeardText({ ...p, hear: false })).toBe('not played: their table sound is switched off on this PC');
    expect(tableHeardText({ ...p, ctxState: 'suspended' })).toBe('not played: the audio engine is suspended');
    expect(tableHeardText({ ...p, paused: true })).toBe('not played: its element is paused');
    expect(tableHeardText({ ...p, gain: 0 })).toBe('not played: their table sound is at 0 %');
    expect(tableHeardText({ ...p, via: 'none' })).toBe('not played: no player for it yet');
    expect(tableHeardText({ ...p, via: 'element', muted: false, gain: 2 })).toBe('playing at 100 % (element)');
    expect(tableHeardText({ ...p, via: 'element', muted: true })).toBe('not played: its element is muted');
  });

  it("tableInLine, tableOutLine: the receiver's and the sender's lines", () => {
    const play = 'playing at 50 %';
    expect(tableInLine('Krobs', { track: true, packets: 1234, dbfs: -23.2, seconds: 10 }, play, false)).toBe('table sound from Krobs: level -23 dBFS, 1234 packets in 10 s, playing at 50 %');
    expect(tableInLine('Krobs', { track: true, packets: 0, dbfs: null, seconds: 10 }, play, false)).toBe('table sound from Krobs: no packets in 10 s; playing at 50 %');
    expect(tableInLine('Krobs', { track: false, packets: null, dbfs: null, seconds: 10 }, play, false)).toBe('table sound from Krobs: no table track on the connection; playing at 50 %');
    expect(tableInLine('Krobs', { track: true, packets: null, dbfs: null, seconds: 10 }, play, true)).toBe('table sound from Krobs, turn over: no stats from the connection; playing at 50 %');
    expect(tableOutLine({ frames: 3000, dropped: 0, why: null, seconds: 30, dbfs: -21.4, peers: [{ name: 'Krobs', packets: 1500 }, { name: 'Chuck', packets: null }] }, false)).toBe(
      'table sound sent: 3000 frames from the companion in 30 s, level -21 dBFS into the encoder, packets Krobs 1500, Chuck not measured',
    );
    expect(tableOutLine({ frames: 10, dropped: 2, why: 'not sending', seconds: 1, dbfs: null, peers: [] }, true)).toBe(
      'table sound sent this turn: 10 frames from the companion in 1 s, 2 dropped (not sending), level not measured into the encoder, no connection to send on',
    );
  });
});

// ---- the page script on fakes ----

let nextId = 0;
class FakeTrack {
  enabled = true;
  muted = false;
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
  readonly id: string;
  constructor(tracks: FakeTrack[] = [], id?: string) {
    this.tracks = [...tracks];
    this.id = id ?? `s${++nextId}`;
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
  videoWidth = 1280;
  videoHeight = 720;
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

interface Sender {
  track: FakeTrack | null;
  streams: FakeStream[];
  replaceTrack(t: FakeTrack | null): Promise<void>;
  getParameters(): { encodings: unknown[] };
  setParameters(): Promise<void>;
  /** D2.8.5: this sender's own report (`stats`, set by a test). */
  stats: unknown[];
  getStats(): Promise<Map<string, unknown>>;
}

const report = (entries: unknown[]): Map<string, unknown> => new Map(entries.map((e, i) => [String(i), e]));

class FakePeerConnection {
  static all: FakePeerConnection[] = [];
  signalingState = 'stable';
  iceConnectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  onnegotiationneeded: (() => void) | null = null;
  onicecandidate: unknown = null;
  senders: Sender[] = [];
  listeners = new Map<string, Array<(e: unknown) => void>>();
  closed = false;
  /** What the next local offer's SDP says (the test writes the table stream's id into it). */
  offerSdp = 'offer-sdp';
  /** D2.8.5: a receiver's own report per received track (set by a test). */
  receiverStats = new Map<FakeTrack, unknown[]>();
  getReceivers(): Array<{ track: FakeTrack; getStats(): Promise<Map<string, unknown>> }> {
    return [...this.receiverStats.keys()].map((track) => ({ track, getStats: async () => report(this.receiverStats.get(track) ?? []) }));
  }
  constructor(readonly config: unknown) {
    FakePeerConnection.all.push(this);
  }
  addEventListener(type: string, cb: (e: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  fire(type: string, e: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) cb(e);
  }
  addTrack(track: FakeTrack, ...streams: FakeStream[]): Sender {
    const s: Sender = {
      track,
      streams,
      replaceTrack: async (t) => {
        s.track = t;
      },
      getParameters: () => ({ encodings: [{}] }),
      setParameters: async () => undefined,
      stats: [],
      getStats: async () => report(s.stats),
    };
    this.senders.push(s);
    return s;
  }
  async setLocalDescription(): Promise<void> {
    if (this.signalingState === 'have-remote-offer') {
      this.localDescription = { type: 'answer', sdp: 'answer-sdp' };
      this.signalingState = 'stable';
      return;
    }
    this.localDescription = { type: 'offer', sdp: this.offerSdp };
    this.signalingState = 'have-local-offer';
  }
  async setRemoteDescription(d: { type: string; sdp: string }): Promise<void> {
    this.remoteDescription = d;
    this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async addIceCandidate(): Promise<void> {}
  restartIce(): void {}
  close(): void {
    this.closed = true;
  }
}

class FakeAudio {
  static all: FakeAudio[] = [];
  autoplay = false;
  muted = false;
  volume = 1;
  srcObject: unknown = null;
  plays = 0;
  play = async (): Promise<void> => {
    this.plays++;
  };
  constructor() {
    FakeAudio.all.push(this);
  }
}

/** D2.10: a source or gain node of the voice graph: what it is connected to, and whether it was disconnected. */
interface FakeNode {
  to: unknown;
  disconnected: boolean;
  connect(to: unknown): void;
  disconnect(): void;
}

class FakeAudioContext {
  static all: FakeAudioContext[] = [];
  /** D2.8.5: whether this engine has AnalyserNodes (a test turns them on), and the level each one reads. */
  static analysers = false;
  static analyserLevel = 0;
  state = 'running';
  dest = { channelCount: 1, stream: new FakeStream([new FakeTrack('audio')], '{tbl-stream}') };
  destination = { kind: 'destination' };
  sources: Array<FakeNode & { stream: FakeStream }> = [];
  gainNodes: Array<FakeNode & { gain: { value: number } }> = [];
  modules: string[] = [];
  createMediaStreamSource(stream: FakeStream): FakeNode {
    if (stream.getAudioTracks().length === 0) throw new Error('InvalidStateError: no audio track');
    const s = {
      stream,
      to: null as unknown,
      disconnected: false,
      connect(to: unknown) {
        s.to = to;
      },
      disconnect() {
        s.disconnected = true;
      },
    };
    this.sources.push(s);
    return s;
  }
  createGain(): FakeNode & { gain: { value: number } } {
    const g = {
      gain: { value: 1 },
      to: null as unknown,
      disconnected: false,
      connect(to: unknown) {
        g.to = to;
      },
      disconnect() {
        g.disconnected = true;
      },
    };
    this.gainNodes.push(g);
    return g;
  }
  audioWorklet = {
    addModule: async (url: string) => {
      this.modules.push(url);
    },
  };
  analyserNodes: Array<FakeNode & { fftSize: number }> = [];
  /** D2.14: the output this context plays on ('' = the Windows default), and the ones Windows refuses. */
  static refused = new Set<string>();
  sinkId = '';
  closed = false;
  onerror: (() => void) | null = null;
  async setSinkId(id: string): Promise<void> {
    if (FakeAudioContext.refused.has(id)) throw new Error('InvalidStateError: the device could not be opened');
    this.sinkId = id;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  constructor(readonly opts: unknown) {
    FakeAudioContext.all.push(this);
    if (FakeAudioContext.analysers) {
      (this as unknown as { createAnalyser: () => unknown }).createAnalyser = () => {
        const a = {
          fftSize: 32,
          to: null as unknown,
          disconnected: false,
          connect(to: unknown) {
            a.to = to;
          },
          disconnect() {
            a.disconnected = true;
          },
          getFloatTimeDomainData(buf: Float32Array) {
            for (let i = 0; i < buf.length; i++) buf[i] = i % 2 ? -FakeAudioContext.analyserLevel : FakeAudioContext.analyserLevel / 2;
          },
        };
        this.analyserNodes.push(a);
        return a;
      };
    }
  }
  createMediaStreamDestination() {
    return this.dest;
  }
  async resume(): Promise<void> {
    this.state = 'running';
  }
}

class FakeWorkletNode {
  static last: FakeWorkletNode | null = null;
  posted: unknown[] = [];
  connectedTo: unknown = null;
  port = { postMessage: (m: unknown) => this.posted.push(m) };
  constructor(
    readonly ctx: unknown,
    readonly name: string,
    readonly opts: unknown,
  ) {
    FakeWorkletNode.last = this;
  }
  connect(to: unknown): void {
    this.connectedTo = to;
  }
}

function loadPage(audio = true, outputs: string[] = []) {
  const pc = { outputs, change: () => undefined as void };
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
  const navigator = {
    mediaDevices: {
      getUserMedia: async (c: { video?: unknown }) => {
        if (c.video) throw new Error('no capture here');
        return new FakeStream([new FakeTrack('audio')]);
      },
      getDisplayMedia: async () => {
        throw new Error('no display media');
      },
      enumerateDevices: async () => ['default', ...pc.outputs].map((deviceId) => ({ kind: 'audiooutput', deviceId, label: `Output ${deviceId}` })),
      addEventListener: (_ev: string, cb: () => void) => {
        pc.change = cb;
      },
    },
  };
  const electron = {
    ipcRenderer: {
      on: (ch: string, cb: (e: unknown, arg: unknown) => void) => handlers.set(ch, cb),
      send: (channel: string, arg?: unknown) => sent.push({ channel, arg }),
    },
  };
  FakePeerConnection.all = [];
  FakeAudioContext.all = [];
  FakeAudioContext.refused.clear();
  FakeWorkletNode.last = null;
  FakeAudio.all = [];
  const url = { createObjectURL: () => 'blob:castcade-table' };
  // D2.8.5: the page's intervals, run by the test (`tick`).
  const intervals: Array<{ fn: () => void; ms: number }> = [];
  const run = new Function(
    'require',
    'document',
    'navigator',
    'MediaStream',
    'RTCPeerConnection',
    'Audio',
    'setInterval',
    'clearInterval',
    'AudioContext',
    'AudioWorkletNode',
    'URL',
    'Blob',
    script,
  );
  run(
    () => electron,
    document,
    navigator,
    FakeStream,
    FakePeerConnection,
    FakeAudio,
    (fn: () => void, ms: number) => {
      intervals.push({ fn, ms });
      return 0;
    },
    () => undefined,
    audio ? FakeAudioContext : undefined,
    audio ? FakeWorkletNode : undefined,
    url,
    class {
      constructor(readonly parts: unknown[]) {}
    },
  );
  const emit = (ch: string, arg?: unknown): void => handlers.get(ch)?.({}, arg);
  const tick = (ms: number): void => {
    for (const i of intervals) if (i.ms === ms) i.fn();
  };
  const logs = (): string[] => sent.filter((s) => s.channel === PANEL_CHANNELS.log).map((s) => String(s.arg));
  /** D2.14: the outputs Windows has from now on (an unplugged headset, one that is back). */
  const plug = (ids: string[]): void => {
    pc.outputs = ids;
    pc.change();
  };
  return { sent, emit, tick, logs, plug, el: (id: string) => document.getElementById(id) };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const ATTACH = { localId: 'owner', peers: ['krobs', 'third'], ice: [], capture: null, micDeviceId: null, muted: false, sending: false };

describe('panel page table sound (D2.8)', () => {
  it('the table track is on every connection from its creation, disabled until sending, its stream renamed in the SDP sent', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ATTACH);
    await settle();
    expect(FakeAudioContext.all).toHaveLength(1); // one AudioContext for every connection
    const ctx = FakeAudioContext.all[0]!;
    expect(ctx.opts).toMatchObject({ sampleRate: 48000 });
    expect(ctx.dest.channelCount).toBe(2);
    expect(ctx.modules).toEqual(['blob:castcade-table']);
    expect(FakeWorkletNode.last?.connectedTo).toBe(ctx.dest);
    const table = ctx.dest.stream.getAudioTracks()[0]!;
    expect(table.contentHint).toBe('music');
    expect(table.enabled).toBe(false);
    for (const pc of FakePeerConnection.all) {
      expect(pc.senders.map((s) => s.track?.kind)).toEqual(['audio', 'audio']);
      expect(pc.senders[1]?.track).toBe(table);
      expect(pc.senders[1]?.streams[0]).toBe(ctx.dest.stream);
    }
    // The offer that goes out names the table stream castcade-table-audio.
    const pc = FakePeerConnection.all[0]!;
    pc.offerSdp = 'v=0\r\nm=audio 9 RTP 111\r\na=msid:{tbl-stream} t\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10\r\n';
    pc.onnegotiationneeded?.();
    await settle();
    const offer = p.sent.filter((s) => s.channel === PANEL_CHANNELS.send).map((s) => s.arg as { signal: { kind: string; sdp?: string } }).find((s) => s.signal.kind === 'offer');
    expect(offer?.signal.sdp).toContain('a=msid:castcade-table-audio t');
    expect(offer?.signal.sdp).toContain('stereo=1');
    expect(offer?.signal.sdp).not.toContain('{tbl-stream}');
  });

  it('sending: the track goes live and the PCM frames reach the worklet (copied, transferred); off again flushes it', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ATTACH);
    await settle();
    const node = FakeWorkletNode.last!;
    const table = FakeAudioContext.all[0]!.dest.stream.getAudioTracks()[0]!;
    const pcm = new Uint8Array(new Float32Array([0.5, -0.5]).buffer);
    p.emit(PANEL_CHANNELS.tablePcm, pcm);
    expect(node.posted).toEqual([]); // not sending: dropped
    p.emit(PANEL_CHANNELS.tableAudio, { send: true, hear: true });
    expect(table.enabled).toBe(true);
    const at = node.posted.length;
    // A view at an odd offset of a larger buffer, as IPC may hand it over.
    const big = new Uint8Array(12);
    big.set(pcm, 3);
    p.emit(PANEL_CHANNELS.tablePcm, big.subarray(3, 11));
    const got = node.posted[at] as ArrayBuffer;
    expect([...new Float32Array(got)]).toEqual([0.5, -0.5]);
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
    expect(table.enabled).toBe(false);
    expect(node.posted.at(-1)).toBe('flush');
  });

  it('receiving: the table track goes to its own element (not the voice stream), heard only while that peer is up', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ATTACH);
    await settle();
    const [krobs, third] = FakePeerConnection.all as [FakePeerConnection, FakePeerConnection];
    const voice = new FakeTrack('audio');
    const kTable = new FakeTrack('audio');
    const tTable = new FakeTrack('audio');
    krobs.fire('track', { track: voice, streams: [new FakeStream([], '{their-voice}')] });
    krobs.fire('track', { track: kTable, streams: [new FakeStream([], 'castcade-table-audio')] });
    third.fire('track', { track: tTable, streams: [new FakeStream([], 'castcade-table-audio')] });
    // The voice element keeps the voice track; the table track went to the table element only.
    const holding = (t: FakeTrack) => FakeAudio.all.filter((a) => (a.srcObject as FakeStream | null)?.tracks.includes(t));
    expect(holding(voice)).toHaveLength(1);
    expect(holding(kTable)).toHaveLength(1);
    expect(holding(voice)[0]).not.toBe(holding(kTable)[0]);
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
    p.emit(PANEL_CHANNELS.state, state()); // Krobs is up
    const report = () => {
      p.emit(PANEL_CHANNELS.muted, false); // any handler that reports
      return p.sent.filter((s) => s.channel === PANEL_CHANNELS.status).pop()?.arg as { peers: Record<string, { receivingAudio: boolean; receivingTable: boolean }> };
    };
    const st = report();
    expect(st.peers['krobs']).toMatchObject({ receivingAudio: true, receivingTable: true });
    expect(st.peers['third']).toMatchObject({ receivingAudio: false, receivingTable: true });
  });

  it('D2.8.5 routing: each table plays through its own GainNode, at the table volume for the player up and 0 for every other; my own ball and hear-off silence them all', async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ATTACH);
    await settle();
    const ctx = FakeAudioContext.all[0]!;
    const [krobs, third] = FakePeerConnection.all as [FakePeerConnection, FakePeerConnection];
    const kTable = new FakeTrack('audio');
    const tTable = new FakeTrack('audio');
    krobs.fire('track', { track: kTable, streams: [new FakeStream([], 'castcade-table-audio')] });
    third.fire('track', { track: tTable, streams: [new FakeStream([], 'castcade-table-audio')] });
    // The element for each peer is the one whose srcObject holds that peer's table track; its source node reads that
    // stream and feeds the peer's table gain, which goes to the speakers.
    const elementOf = (t: FakeTrack): FakeAudio | null => FakeAudio.all.find((a) => (a.srcObject as FakeStream | null)?.tracks.includes(t)) ?? null;
    const gainOf = (t: FakeTrack) => {
      const src = ctx.sources.find((x) => x.stream.tracks.includes(t));
      return src?.to as (FakeNode & { gain: { value: number } }) | undefined;
    };
    expect(gainOf(kTable)?.to).toBe(ctx.destination);
    expect(gainOf(tTable)?.to).toBe(ctx.destination);
    expect(gainOf(kTable)).not.toBe(gainOf(tTable));
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
    p.emit(PANEL_CHANNELS.state, state());
    expect(gainOf(kTable)!.gain.value).toBe(1);
    expect(gainOf(tTable)!.gain.value).toBe(0);
    // The elements stay muted (Web Audio plays the sound) but playing (Chromium feeds Web Audio only then).
    expect(elementOf(kTable)?.muted).toBe(true);
    expect(elementOf(tTable)?.muted).toBe(true);
    expect(elementOf(kTable)!.plays).toBeGreaterThan(0);
    p.emit(PANEL_CHANNELS.state, state({ playerUp: 'third', players: state().players }));
    expect(gainOf(kTable)!.gain.value).toBe(0);
    expect(gainOf(tTable)!.gain.value).toBe(1);
    p.emit(PANEL_CHANNELS.state, state({ myTurn: true, playerUp: 'owner' }));
    expect(gainOf(kTable)!.gain.value).toBe(0);
    expect(gainOf(tTable)!.gain.value).toBe(0);
    p.emit(PANEL_CHANNELS.state, state());
    expect(gainOf(kTable)!.gain.value).toBe(1);
    // Past 100 %: "Their table" at 250 % is a gain of 2.5 on the player up's table only.
    p.emit(PANEL_CHANNELS.volume, { voice: 150, table: 250 });
    expect(gainOf(kTable)!.gain.value).toBe(2.5);
    expect(gainOf(tTable)!.gain.value).toBe(0);
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: false });
    expect(gainOf(kTable)!.gain.value).toBe(0);
    // A replaced table track (a reopened connection) gets a new source on the same gain; the old one is disconnected.
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
    const old = ctx.sources.find((x) => x.stream.tracks.includes(kTable))!;
    const kGain = gainOf(kTable)!;
    const again = new FakeTrack('audio');
    krobs.fire('track', { track: again, streams: [new FakeStream([], 'castcade-table-audio')] });
    expect(old.disconnected).toBe(true);
    expect(ctx.sources.at(-1)!.to).toBe(kGain);
    // The peer leaving takes its table's graph with it.
    p.emit(PANEL_CHANNELS.removePeer, 'krobs');
    expect(kGain.disconnected).toBe(true);
  });

  it('D2.8.5: no AudioContext: the table element plays for the player up only, at the table volume capped at 100 %', async () => {
    const p = loadPage(false);
    p.emit(PANEL_CHANNELS.attach, ATTACH);
    await settle();
    const [krobs, third] = FakePeerConnection.all as [FakePeerConnection, FakePeerConnection];
    const kTable = new FakeTrack('audio');
    const tTable = new FakeTrack('audio');
    krobs.fire('track', { track: kTable, streams: [new FakeStream([], 'castcade-table-audio')] });
    third.fire('track', { track: tTable, streams: [new FakeStream([], 'castcade-table-audio')] });
    const elementOf = (t: FakeTrack): FakeAudio => FakeAudio.all.find((a) => (a.srcObject as FakeStream | null)?.tracks.includes(t))!;
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
    p.emit(PANEL_CHANNELS.state, state());
    expect(elementOf(kTable).muted).toBe(false);
    expect(elementOf(tTable).muted).toBe(true);
    p.emit(PANEL_CHANNELS.volume, { voice: 150, table: 250 });
    expect(elementOf(kTable).volume).toBe(1);
    p.emit(PANEL_CHANNELS.volume, { voice: 150, table: 60 });
    expect(elementOf(kTable).volume).toBe(0.6);
  });

  it("D2.10: a peer's voice plays through a GainNode at the voice volume, its element muted; C.volume moves it live and shows a note", async () => {
    const p = loadPage();
    p.emit(PANEL_CHANNELS.attach, ATTACH);
    await settle();
    const [krobs] = FakePeerConnection.all as [FakePeerConnection];
    const voice = new FakeTrack('audio');
    krobs.fire('track', { track: voice, streams: [new FakeStream([], '{their-voice}')] });
    expect(FakeAudioContext.all).toHaveLength(1); // the page's one context, shared with the table track
    const ctx = FakeAudioContext.all[0]!;
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0]!.stream.tracks).toContain(voice);
    // The voice's gain (each peer's table has one of its own too, D2.8.5).
    const voiceGain = ctx.sources[0]!.to as FakeNode & { gain: { value: number } };
    expect(ctx.gainNodes).toContain(voiceGain);
    expect(voiceGain.gain.value).toBe(1.5); // the default voice volume, 150 %
    expect(voiceGain.to).toBe(ctx.destination);
    const holding = FakeAudio.all.find((a) => (a.srcObject as FakeStream | null)?.tracks.includes(voice))!;
    expect(holding.muted).toBe(true); // attached (Chromium feeds Web Audio only then) but silent
    expect(holding.plays).toBeGreaterThan(0);
    // Live: the gain and every table element follow; the note shows in the footer, then goes.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      p.emit(PANEL_CHANNELS.volume, { voice: 200, table: 40, note: 'Voice 200 %' });
      expect(voiceGain.gain.value).toBe(2);
      expect(holding.volume).toBe(1); // the muted voice element is not what plays
      expect(p.el('msg').textContent).toBe('Voice 200 %');
      vi.advanceTimersByTime(VOLUME_NOTE_MS);
      expect(p.el('msg').textContent).toBe('');
      // Without a note nothing shows; the gains still apply.
      p.emit(PANEL_CHANNELS.volume, { voice: 50, table: 100 });
      expect(voiceGain.gain.value).toBe(0.5);
      expect(p.el('msg').textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
    // A replaced voice track (a reopened connection) gets a new source on the same gain; the old one is disconnected.
    const again = new FakeTrack('audio');
    krobs.fire('track', { track: again, streams: [new FakeStream([], '{their-voice}')] });
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[0]!.disconnected).toBe(true);
    expect(ctx.sources[1]!.to).toBe(voiceGain);
    // The peer leaving takes its graph with it.
    p.emit(PANEL_CHANNELS.removePeer, 'krobs');
    expect(ctx.sources[1]!.disconnected).toBe(true);
    expect(voiceGain.disconnected).toBe(true);
  });

  it('D2.10: no AudioContext: the element plays the voice itself, at the voice volume capped at 100 %', async () => {
    const p = loadPage(false);
    p.emit(PANEL_CHANNELS.attach, ATTACH);
    await settle();
    const [krobs] = FakePeerConnection.all as [FakePeerConnection];
    const voice = new FakeTrack('audio');
    krobs.fire('track', { track: voice, streams: [new FakeStream([], '{their-voice}')] });
    const holding = FakeAudio.all.find((a) => (a.srcObject as FakeStream | null)?.tracks.includes(voice))!;
    expect(holding.muted).toBe(false);
    expect(holding.volume).toBe(1); // 150 % capped
    p.emit(PANEL_CHANNELS.volume, { voice: 50, table: 70 });
    expect(holding.volume).toBe(0.5);
    expect(FakeAudio.all.filter((a) => a.volume === 0.7)).toHaveLength(2);
  });

  it("D2.8.5: the hearing side logs the player up's table on a change and once when their turn ends", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000_000);
      const p = loadPage();
      p.emit(PANEL_CHANNELS.attach, ATTACH);
      await settle();
      const [krobs] = FakePeerConnection.all as [FakePeerConnection];
      const kTable = new FakeTrack('audio');
      krobs.fire('track', { track: kTable, streams: [new FakeStream([], 'castcade-table-audio')] });
      const at = (packets: number, energy: number, duration: number) =>
        krobs.receiverStats.set(kTable, [{ type: 'inbound-rtp', kind: 'audio', trackIdentifier: kTable.id, packetsReceived: packets, totalAudioEnergy: energy, totalSamplesDuration: duration }]);
      const lines = () => p.logs().filter((l) => l.startsWith('table sound'));
      at(100, 1, 1);
      p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
      p.emit(PANEL_CHANNELS.volume, { voice: 150, table: 50 });
      p.emit(PANEL_CHANNELS.state, state()); // Krobs is up: the baseline
      await settle();
      expect(lines()).toEqual([]);
      // 10 s of his table at -23 dBFS.
      vi.setSystemTime(1_010_000);
      at(600, 1 + 10 * 10 ** -2.3, 11);
      p.tick(STATS_MS);
      await settle();
      expect(lines()).toEqual(['table sound from Krobs: level -23 dBFS, 500 packets in 10 s, playing at 50 %']);
      // Unchanged state: nothing new. Then the packets stop: a line.
      vi.setSystemTime(1_020_000);
      at(1100, 1 + 20 * 10 ** -2.3, 21);
      p.tick(STATS_MS);
      await settle();
      expect(lines()).toHaveLength(1);
      vi.setSystemTime(1_030_000);
      p.tick(STATS_MS);
      await settle();
      expect(lines().at(-1)).toBe('table sound from Krobs: no packets in 10 s; playing at 50 %');
      // My ball: his turn is summed up.
      vi.setSystemTime(1_031_000);
      p.emit(PANEL_CHANNELS.state, state({ myTurn: true, playerUp: 'owner' }));
      await settle();
      expect(lines().at(-1)).toBe('table sound from Krobs, turn over: level -23 dBFS, 1000 packets in 31 s, playing at 50 %');
      const n = lines().length;
      p.tick(STATS_MS);
      await settle();
      expect(lines()).toHaveLength(n); // nobody else's table to report on my ball
    } finally {
      vi.useRealTimers();
    }
  });

  it('D2.8.5: where Web Audio plays the table, its level is read from an AnalyserNode before the gain (the inbound energy stays 0 then)', async () => {
    FakeAudioContext.analysers = true;
    FakeAudioContext.analyserLevel = 0.01;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(3_000_000);
      const p = loadPage();
      p.emit(PANEL_CHANNELS.attach, ATTACH);
      await settle();
      const ctx = FakeAudioContext.all[0]!;
      const [krobs] = FakePeerConnection.all as [FakePeerConnection];
      const kTable = new FakeTrack('audio');
      krobs.fire('track', { track: kTable, streams: [new FakeStream([], 'castcade-table-audio')] });
      const src = ctx.sources.find((x) => x.stream.tracks.includes(kTable))!;
      const meter = src.to as FakeNode & { fftSize: number };
      expect(ctx.analyserNodes).toContain(meter);
      expect(meter.fftSize).toBe(2048);
      expect((meter.to as FakeNode & { gain: { value: number } }).to).toBe(ctx.destination); // source -> meter -> gain -> speakers
      const at = (packets: number) =>
        krobs.receiverStats.set(kTable, [{ type: 'inbound-rtp', kind: 'audio', trackIdentifier: kTable.id, packetsReceived: packets, totalAudioEnergy: 0, totalSamplesDuration: packets / 50 }]);
      at(100);
      p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
      p.emit(PANEL_CHANNELS.state, state());
      await settle();
      for (let i = 0; i < 10; i++) p.tick(1000);
      vi.setSystemTime(3_010_000);
      at(600);
      p.tick(STATS_MS);
      await settle();
      expect(p.logs().filter((l) => l.startsWith('table sound'))).toEqual(['table sound from Krobs: level -40 dBFS, 500 packets in 10 s, playing at 100 %']);
      vi.setSystemTime(3_012_000);
      p.emit(PANEL_CHANNELS.state, state({ myTurn: true, playerUp: 'owner' }));
      await settle();
      expect(p.logs().filter((l) => l.startsWith('table sound')).at(-1)).toBe('table sound from Krobs, turn over: level -40 dBFS, 500 packets in 12 s, playing at 100 %');
      p.emit(PANEL_CHANNELS.removePeer, 'krobs');
      expect(meter.disconnected).toBe(true);
    } finally {
      FakeAudioContext.analysers = false;
      vi.useRealTimers();
    }
  });

  it('D2.8.5: the sending side logs the frames, the level into the encoder and the packets per player, every 30 s and at the end of the turn', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(2_000_000);
      const p = loadPage();
      p.emit(PANEL_CHANNELS.attach, ATTACH);
      await settle();
      const table = FakeAudioContext.all[0]!.dest.stream.getAudioTracks()[0]!;
      const senders = FakePeerConnection.all.map((pc) => pc.senders[1]!);
      const at = (packets: number, energy: number, duration: number) => {
        for (const s of senders)
          s.stats = [
            { type: 'media-source', kind: 'audio', id: 'ms1', trackIdentifier: table.id, totalAudioEnergy: energy, totalSamplesDuration: duration },
            { type: 'outbound-rtp', kind: 'audio', mediaSourceId: 'ms1', packetsSent: packets },
          ];
      };
      const lines = () => p.logs().filter((l) => l.startsWith('table sound sent'));
      at(10, 0, 5);
      p.emit(PANEL_CHANNELS.state, state({ myTurn: true, playerUp: 'owner' }));
      p.emit(PANEL_CHANNELS.tableAudio, { send: true, hear: true });
      await settle(); // the baseline
      const pcm = new Uint8Array(new Float32Array([0.1, -0.1]).buffer);
      for (let i = 0; i < 3; i++) p.emit(PANEL_CHANNELS.tablePcm, pcm);
      vi.setSystemTime(2_000_000 + TABLE_LOG_MS);
      at(1510, 30 * 10 ** -2.0, 35);
      p.tick(STATS_MS);
      await settle();
      expect(lines()).toEqual(['table sound sent: 3 frames from the companion in 30 s, level -20 dBFS into the encoder, packets Krobs 1500, third 1500']);
      p.emit(PANEL_CHANNELS.tablePcm, pcm);
      vi.setSystemTime(2_005_000 + TABLE_LOG_MS);
      at(1760, 35 * 10 ** -2.0, 40);
      p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
      await settle();
      expect(lines().at(-1)).toBe('table sound sent this turn: 1 frame from the companion in 5 s, level -20 dBFS into the encoder, packets Krobs 250, third 250');
    } finally {
      vi.useRealTimers();
    }
  });

  it('no AudioContext (an older engine): the match runs as before, without a table track', async () => {
    const p = loadPage(false);
    p.emit(PANEL_CHANNELS.attach, ATTACH);
    await settle();
    for (const pc of FakePeerConnection.all) expect(pc.senders.map((s) => s.track?.kind)).toEqual(['audio']);
    expect(() => p.emit(PANEL_CHANNELS.tableAudio, { send: true, hear: true })).not.toThrow();
    expect(() => p.emit(PANEL_CHANNELS.tablePcm, new Uint8Array(8))).not.toThrow();
  });
});

describe('the voices and their table sound on outputs of their own (D2.14, 2026-12-13)', () => {
  type Gain = FakeNode & { gain: { value: number } };
  /** A page with krobs up, his voice and his table here; `graph` says which context each plays on now, and through which gain. */
  const match = async (outputs: { voice: string | null; table: string | null }, plugged: string[]) => {
    const p = loadPage(true, plugged);
    p.emit(PANEL_CHANNELS.attach, { ...ATTACH, peers: ['krobs'], outputs });
    await settle();
    const [krobs] = FakePeerConnection.all as [FakePeerConnection];
    const voice = new FakeTrack('audio');
    const table = new FakeTrack('audio');
    krobs.fire('track', { track: voice, streams: [new FakeStream([], '{their-voice}')] });
    krobs.fire('track', { track: table, streams: [new FakeStream([], 'castcade-table-audio')] });
    p.emit(PANEL_CHANNELS.tableAudio, { send: false, hear: true });
    p.emit(PANEL_CHANNELS.state, state());
    const graph = (t: FakeTrack) => {
      const live = FakeAudioContext.all.flatMap((ctx) => ctx.sources.filter((s) => s.stream.tracks.includes(t) && !s.disconnected).map((s) => ({ ctx, gain: s.to as Gain })));
      expect(live).toHaveLength(1); // never heard twice, never lost
      expect(live[0]!.gain.to).toBe(live[0]!.ctx.destination);
      expect(live[0]!.ctx.closed).toBe(false);
      return { ctx: live[0]!.ctx, sink: live[0]!.ctx.sinkId, level: live[0]!.gain.gain.value };
    };
    /** The page's own context: the one the table sound this PC sends runs on. */
    const own = () => FakeWorkletNode.last!.ctx as FakeAudioContext;
    return { p, own, voice: () => graph(voice), table: () => graph(table) };
  };
  const pick = (voice: string | null, table: string | null) => ({ voice, table });

  it('nothing picked: one context, as before', async () => {
    const m = await match(pick(null, null), ['headset', 'speakers']);
    expect(FakeAudioContext.all).toHaveLength(1);
    expect([m.voice().ctx, m.table().ctx]).toEqual([FakeAudioContext.all[0], FakeAudioContext.all[0]]);
    expect(m.p.logs().filter((l) => l.startsWith('sound outputs'))).toEqual([]);
  });

  it('the voices on the headset and their table on the speakers; what this PC sends stays on the context of its own', async () => {
    const m = await match(pick('headset', 'speakers'), ['headset', 'speakers']);
    expect([m.voice().sink, m.voice().level]).toEqual(['headset', 1.5]);
    expect([m.table().sink, m.table().level]).toEqual(['speakers', 1]);
    const own = m.own();
    expect(own.sinkId).toBe('');
    expect(FakeWorkletNode.last?.connectedTo).toBe(own.dest);
    m.p.emit(PANEL_CHANNELS.volume, { voice: 200, table: 40 });
    expect([m.voice().level, m.table().level]).toEqual([2, 0.4]);
    expect(m.p.logs()).toContain('sound outputs: voices on the picked output, their table on the picked output');
  });

  it('only the voices picked: their table keeps the Windows default, on a context opened after the voices`, so the echo canceller hears the room', async () => {
    const m = await match(pick('headset', null), ['headset']);
    expect([m.voice().sink, m.table().sink]).toEqual(['headset', '']);
    expect(m.table().ctx.opts).toMatchObject({ sinkId: '' });
    expect(FakeAudioContext.all.indexOf(m.table().ctx)).toBeGreaterThan(FakeAudioContext.all.indexOf(m.voice().ctx));
  });

  it('a pick during a match moves the sound at once, and back to the one context with the default; the old contexts are closed', async () => {
    const m = await match(pick(null, null), ['headset']);
    m.p.emit(PANEL_CHANNELS.outputs, pick('headset', null));
    await settle();
    const first = m.voice();
    expect([first.sink, first.level]).toEqual(['headset', 1.5]);
    m.p.emit(PANEL_CHANNELS.outputs, pick(null, null));
    await settle();
    expect(m.voice().ctx).toBe(m.own());
    expect(m.table().ctx).toBe(m.own());
    expect(FakeAudioContext.all.filter((c) => !c.closed)).toHaveLength(1);
  });

  it('a headset that is unplugged: the voices go to the Windows default, and back to it when it is plugged in again', async () => {
    const m = await match(pick('headset', null), ['headset']);
    m.p.plug([]);
    await settle();
    expect(m.voice().ctx).toBe(m.own());
    expect(m.p.logs().at(-1)).toBe('sound outputs: voices on the Windows default (the picked output is not available), their table on the Windows default');
    m.p.plug(['headset']);
    await settle();
    expect(m.voice().sink).toBe('headset');
  });

  it('an output that fails while it is still listed, or that Windows refuses: the default plays, and it is tried again three times, no more', async () => {
    const m = await match(pick('headset', null), ['headset']);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      FakeAudioContext.refused.add('headset');
      m.voice().ctx.onerror?.();
      await settle();
      expect(m.voice().sink).toBe('');
      for (let i = 0; i < 6; i++) {
        vi.advanceTimersByTime(3000);
        await settle();
        expect(m.voice().sink).toBe('');
      }
      expect(m.p.logs().filter((l) => l.includes('could not be opened'))).toHaveLength(3);
      // A device change tries it afresh.
      FakeAudioContext.refused.clear();
      m.p.plug(['headset']);
      await settle();
      expect(m.voice().sink).toBe('headset');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the page lists the outputs for the pickers, without Chromium`s own default entry', async () => {
    const m = await match(pick(null, null), ['headset']);
    expect(m.p.sent.filter((s) => s.channel === PANEL_CHANNELS.outputDevices).at(-1)?.arg).toEqual([{ deviceId: 'headset', label: 'Output headset' }]);
  });
});
