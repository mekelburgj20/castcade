/**
 * Ghost match (ADR 0016, WORK A19.6): the `--smoke` step for the two worker threads of `ghost/` (the replay server
 * and the recorder), as `smokeJournalPipe` is for the journal pipe's. Each is started from this build (inside the
 * asar when packaged: the entries are found with `new URL(..., import.meta.url)` in `ghost/replay.ts` and
 * `ghost/recorder-host.ts`), does one small job and is closed:
 *
 * - the replay indexes a recording of three chunks written here and listens on a loopback port of its own;
 * - the recorder connects to a loopback listener that speaks the player side of the stream for one HELLO and one
 *   KEYFRAME, and writes them to a file.
 *
 * Everything is in a temporary folder and on loopback ports the system picks; no VPX, nothing of the player's. A
 * failure, a throw or no answer within the limit is a failed smoke; it never keeps running.
 */
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CastrecWriter, MemoryCastrecSink } from '../ghost/castrec.js';
import { startGhostRecorder, type GhostRecorderOptions } from '../ghost/recorder-host.js';
import { startGhostReplay, type GhostReplayOptions } from '../ghost/replay.js';
import { buildHello, ByteWriter, frameMessage, HELLO_PHYSICS_STAMPS, MSG_FRAME, MSG_HELLO, MSG_KEYFRAME, ROLE_PLAY } from '../ghost/stream-wire.js';

const TABLE = { partCount: 7, hash: '00000000000000aa', tableFile: 'smoke.vpx', build: 'castcade-smoke' };
const LIMIT_MS = 10_000;

/** A FRAME's or KEYFRAME's payload: the stamp, the frame number, a few bytes of state. */
const statePayload = (stamp: number, seq: number): Buffer => new ByteWriter().u64(stamp).u32(seq).raw(Buffer.alloc(32, seq)).bytes();
const hello = (): Buffer => frameMessage(MSG_HELLO, buildHello({ role: ROLE_PLAY, ...TABLE, features: HELLO_PHYSICS_STAMPS }));

function within<T>(what: string, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error(`${what}: no answer within ${LIMIT_MS / 1000} s`)), LIMIT_MS)));
  return Promise.race([p, late]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function smokeReplay(dir: string, opts: Pick<GhostReplayOptions, 'workerUrl' | 'execArgv'>): Promise<string> {
  const sink = new MemoryCastrecSink();
  const w = new CastrecWriter(sink, { protocol: 1, ...TABLE });
  w.write(0, hello());
  w.write(10, frameMessage(MSG_KEYFRAME, statePayload(1_000, 1)));
  w.write(7_000, frameMessage(MSG_FRAME, statePayload(8_000, 2)));
  w.close();
  const file = join(dir, 'smoke.castrec');
  writeFileSync(file, sink.bytes());
  const replay = startGhostReplay({ ...opts, source: { path: file }, turns: 'keyframes' });
  try {
    const ready = await within('the replay', replay.prepare());
    if (ready.turns.length !== 1 || !(ready.port > 0)) throw new Error(`the replay found ${ready.turns.length} turns and port ${ready.port}`);
    return `replay indexed ${ready.turns.length} turn and listened`;
  } finally {
    await within('the replay closing', replay.closed());
  }
}

async function smokeRecorder(dir: string, opts: Pick<GhostRecorderOptions, 'workerUrl' | 'execArgv'>): Promise<string> {
  // The player side of the stream, as far as one recording's start needs it: its HELLO, then a KEYFRAME for the watcher's.
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.write(hello());
    socket.once('data', () => socket.write(frameMessage(MSG_KEYFRAME, statePayload(1_000, 1))));
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => done());
  });
  const file = join(dir, 'recorded.castrec');
  try {
    const recorder = startGhostRecorder({ ...opts, port: (server.address() as AddressInfo).port, partCount: TABLE.partCount, hash: TABLE.hash, tableFile: TABLE.tableFile, companionBuild: 'castcade smoke', file });
    await within('the recorder', recorder.started);
    const result = await within('the recorder stopping', recorder.stop());
    if (result.how === 'failed' || result.chunks < 2 || !existsSync(file) || statSync(file).size === 0) throw new Error(`the recorder ended ${result.how} with ${result.chunks} chunks${result.reason ? `: ${result.reason}` : ''}`);
    return `recorder wrote ${result.chunks} chunks`;
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

/** `opts`: the two workers' entries, for the test (it runs the TypeScript through tsx); the app uses the built ones. */
export async function smokeGhostWorkers(opts: { replay?: Pick<GhostReplayOptions, 'workerUrl' | 'execArgv'>; recorder?: Pick<GhostRecorderOptions, 'workerUrl' | 'execArgv'> } = {}): Promise<{ ok: boolean; detail: string }> {
  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), 'castcade-ghost-smoke-'));
    const replay = await smokeReplay(dir, opts.replay ?? {});
    const recorder = await smokeRecorder(dir, opts.recorder ?? {});
    return { ok: true, detail: `(${replay}; ${recorder})` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      if (dir) rmSync(dir, { recursive: true, force: true });
    } catch {
      // A temporary folder left behind does not fail the smoke.
    }
  }
}
