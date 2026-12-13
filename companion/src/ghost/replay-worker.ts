/**
 * Ghost match (docs/design/ghost-match.md §5.4): the replay's worker thread (`replay.ts` starts it). It does one thing:
 * send a recorded turn to the watching VPX at its pace (`replay-server.ts`), so a busy or blocked main thread never
 * holds a frame back.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { serveReplay, type ReplayWorkerData } from './replay-server.js';

if (parentPort) serveReplay(parentPort, workerData as ReplayWorkerData);
