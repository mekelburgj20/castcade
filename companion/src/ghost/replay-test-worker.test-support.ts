/**
 * Ghost match test entry: the replay's worker (`serveReplay`, as `replay-worker.ts` runs it) that dies `exitAfterMs`
 * after it started, for the test of what the main thread's side does then.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { serveReplay, type ReplayWorkerData } from './replay-server.js';

const data = workerData as ReplayWorkerData & { exitAfterMs?: number };

if (parentPort) {
  serveReplay(parentPort, data);
  if (data.exitAfterMs !== undefined) setTimeout(() => process.exit(3), data.exitAfterMs);
}
