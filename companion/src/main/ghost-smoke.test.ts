/**
 * Ghost match (WORK A19.6): the `--smoke` step for the two worker threads of `ghost/`, run here from the TypeScript
 * through tsx (the app runs the built entries): the replay's worker indexes a small recording and listens, the
 * recorder's worker records a HELLO and a KEYFRAME from a loopback listener, and both end.
 */
import { describe, expect, it } from 'vitest';
import { tsWorker } from '../witness/journal-pipe.test-support.js';
import { smokeGhostWorkers } from './ghost-smoke.js';

describe('the smoke of the ghost workers', () => {
  it('both workers start, do their one job and end', async () => {
    const r = await smokeGhostWorkers({ replay: tsWorker('../ghost/replay-worker.ts'), recorder: tsWorker('../ghost/recorder-worker.ts') });
    expect(r).toEqual({ ok: true, detail: '(replay indexed 1 turn and listened; recorder wrote 2 chunks)' });
  }, 30_000);

  it('a worker that cannot be started fails the smoke with words, and nothing keeps running', async () => {
    const r = await smokeGhostWorkers({ replay: { workerUrl: new URL('./no-such-worker.js', import.meta.url) } });
    expect(r.ok).toBe(false);
    expect(r.detail.length).toBeGreaterThan(0);
  }, 30_000);
});
