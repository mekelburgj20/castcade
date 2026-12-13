/**
 * Ghost match test support (WORK A19.3): the recorder run without a worker thread. The real I/O (`recorder-io.ts`)
 * on one port of a `MessageChannel`, the real proxy (`recorder-host.ts`) on the other, in this thread: the sockets
 * and the file are real, only the thread is not.
 */
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { attachGhostRecorder, type GhostRecorder, type RecorderEndpoint } from './recorder-host.js';
import { runGhostRecorder, type GhostRecorderWorkerData } from './recorder-io.js';

/** A `MessagePort` as the proxy's endpoint. The port closes with the recording. */
export function portEndpoint(port: MessagePort): RecorderEndpoint {
  return {
    post: (command) => port.postMessage(command),
    onMessage: (cb) => void port.on('message', cb),
    onGone: () => undefined,
    dispose: () => port.close(),
  };
}

/** Start a recording in this thread. Stop it (or let it end) before the test is over: an open port keeps the process. */
export function recordInProcess(data: GhostRecorderWorkerData): GhostRecorder {
  const { port1, port2 } = new MessageChannel();
  runGhostRecorder(port2, data);
  return attachGhostRecorder(portEndpoint(port1));
}

/** Resolves when `pred` holds; rejects after `ms`. Polls: the things waited for here are sockets and files. */
export async function until(pred: () => boolean, ms = 5_000, what = 'the condition'): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`${what} did not hold within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
