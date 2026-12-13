/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md §3.2): the recorder's worker thread (`recorder-host.ts` starts
 * one for each recording). It does one thing: read the player's stream and write it to the `.castrec`
 * (`recorder-io.ts`), so a busy or blocked main thread never leaves the fork's socket unread. It ends with its recording.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { runGhostRecorder, type GhostRecorderWorkerData } from './recorder-io.js';

const port = parentPort;
if (port) {
  // The recording over, the port no longer keeps the thread: it exits once the goodbyes to the table are sent.
  void runGhostRecorder(port, workerData as GhostRecorderWorkerData).done.then(() => port.unref());
}
