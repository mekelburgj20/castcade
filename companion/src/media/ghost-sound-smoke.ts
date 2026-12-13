/**
 * Ghost match (WORK A19.5): the `--smoke` step for a ghost's sound. The panel page records with `MediaRecorder` as
 * Opus in WebM (`ghost-sound.ts`); whether the Chromium of this build can is asked of a page: one hidden window on
 * `about:blank`, one question, no microphone, no audio device, nothing loaded from anywhere.
 *
 * Three answers. `ok` true: it can. `ok` false: a page answered that it cannot (the smoke fails: every ghost recorded
 * with this build would be silent). `ok` null: no page could be asked (the window did not load, or did not answer in
 * time): said, and not a failure of the build, since the app asks again at its first panel page and records without
 * sound where the answer is no (`rtc-host.ts`, `main/ghost-host.ts` `NO_SOUND_HERE`).
 *
 * The window is left for the caller's `app.exit`: closing the last window would quit the app by itself, before the
 * smoke's exit code is set.
 */
import { app, BrowserWindow } from 'electron';
import { GHOST_SOUND } from './ghost-sound.js';

export interface GhostSoundSmoke {
  ok: boolean | null;
  detail: string;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function smokeGhostSound(waitMs = 15_000): Promise<GhostSoundSmoke> {
  const question = `typeof MediaRecorder === 'function' && MediaRecorder.isTypeSupported(${JSON.stringify(GHOST_SOUND.mime)}) === true`;
  const asked = (async (): Promise<GhostSoundSmoke> => {
    await app.whenReady();
    // A session of its own, in memory: nothing of the player's profile is opened or written.
    const w = new BrowserWindow({ show: false, width: 320, height: 200, webPreferences: { partition: 'castcade-smoke', sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await w.loadURL('about:blank');
    const can: unknown = await w.webContents.executeJavaScript(question);
    return can === true ? { ok: true, detail: `(a page of this build records ${GHOST_SOUND.mime})` } : { ok: false, detail: `(a page of this build cannot record ${GHOST_SOUND.mime}: a ghost would have no sound)` };
  })().catch((e: unknown): GhostSoundSmoke => ({ ok: null, detail: `(no page could be asked: ${errText(e)})` }));
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<GhostSoundSmoke>((resolve) => (timer = setTimeout(() => resolve({ ok: null, detail: `(no page answered within ${Math.round(waitMs / 1000)} s)` }), waitMs)));
  const answer = await Promise.race([asked, late]);
  if (timer !== null) clearTimeout(timer);
  return answer;
}
