import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createMediaSettingsStore,
  DEFAULT_MEDIA_SETTINGS,
  DEFAULT_STUN,
  describeIce,
  iceServers,
  patchMediaSettings,
  readMediaSettings,
  writeMediaSettings,
} from './media-settings.js';

const turn = { url: 'turn:turn.example.com:3478', username: 'u', credential: 's3cret' };

describe('media settings (D2)', () => {
  it('defaults: Windows default mic, open, Google STUN, no TURN; unreadable or other-version files read as the default', () => {
    expect(readMediaSettings(null)).toEqual(DEFAULT_MEDIA_SETTINGS);
    expect(readMediaSettings('nope')).toEqual(DEFAULT_MEDIA_SETTINGS);
    expect(readMediaSettings('{"version":2,"muted":true}').muted).toBe(false);
    expect(DEFAULT_MEDIA_SETTINGS.stun).toEqual(['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302']);
  });

  it('round-trips and drops invalid fields to the default', () => {
    const s = { micDeviceId: 'abc123', voiceOutputId: 'headset', tableOutputId: 'speakers', muted: true, turn, stun: ['stun:stun.example.org:3478'], mainBounds: { x: 10, y: 20, width: 420, height: 640 }, videoPath: 'electron' as const, videoMaxKbps: 12_000, pupVideo: 'off' as const, ghostRecordVoice: true };
    expect(readMediaSettings(writeMediaSettings(s))).toEqual(s);
    const bad = readMediaSettings(JSON.stringify({ version: 1, micDeviceId: 7, voiceOutputId: ' ', tableOutputId: 3, muted: 'yes', turn: { url: 'http://x', username: 'u', credential: 'c' }, stun: 'stun:x' }));
    expect(bad).toEqual(DEFAULT_MEDIA_SETTINGS);
  });

  it('STUN: keeps valid stun:/stuns: URLs, trimmed, deduplicated, at most 8; an empty list stays empty', () => {
    const s = readMediaSettings(JSON.stringify({ version: 1, stun: [' stun:a.example:1 ', 'stun:a.example:1', 'turn:b', 42, 'stuns:c.example'] }));
    expect(s.stun).toEqual(['stun:a.example:1', 'stuns:c.example']);
    expect(readMediaSettings(JSON.stringify({ version: 1, stun: [] })).stun).toEqual([]);
    expect(readMediaSettings(JSON.stringify({ version: 1, stun: Array.from({ length: 12 }, (_, i) => `stun:s${i}`) })).stun).toHaveLength(8);
  });

  it('a patch keeps the current value for a bad field; null clears the mic and the TURN server', () => {
    const cur = { ...DEFAULT_MEDIA_SETTINGS, micDeviceId: 'mic-1', turn };
    expect(patchMediaSettings(cur, { muted: true, micDeviceId: 5 as never })).toMatchObject({ muted: true, micDeviceId: 'mic-1' });
    expect(patchMediaSettings(cur, { micDeviceId: null, turn: null })).toMatchObject({ micDeviceId: null, turn: null });
    expect(patchMediaSettings(cur, { turn: { url: 'turn:x', username: 'a' } as never }).turn).toEqual(turn);
  });

  it('ICE servers for RTCPeerConnection: the STUN list as one entry, then TURN; the log line never has the credential', () => {
    expect(iceServers(DEFAULT_MEDIA_SETTINGS)).toEqual([{ urls: DEFAULT_STUN }]);
    expect(iceServers({ ...DEFAULT_MEDIA_SETTINGS, stun: [], turn })).toEqual([{ urls: turn.url, username: 'u', credential: 's3cret' }]);
    expect(describeIce({ ...DEFAULT_MEDIA_SETTINGS, turn })).toBe('2 STUN, TURN turn:turn.example.com:3478');
    expect(describeIce({ ...DEFAULT_MEDIA_SETTINGS, turn })).not.toContain('s3cret');
  });

  describe('file store', () => {
    let dir: string | null = null;
    afterEach(() => {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = null;
    });

    it('reads <userData>/media.json once, writes every patch through', () => {
      dir = mkdtempSync(join(tmpdir(), 'castcade-media-'));
      const file = join(dir, 'media.json');
      const a = createMediaSettingsStore(file);
      expect(a.get()).toEqual(DEFAULT_MEDIA_SETTINGS);
      a.patch({ micDeviceId: 'headset', muted: true });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: 1, micDeviceId: 'headset', muted: true });
      expect(createMediaSettingsStore(file).get()).toMatchObject({ micDeviceId: 'headset', muted: true });
    });

    it('a failed write keeps the value in memory and reports the error', () => {
      dir = mkdtempSync(join(tmpdir(), 'castcade-media-'));
      const errors: unknown[] = [];
      // A path under a file cannot be created.
      const store = createMediaSettingsStore(join(dir, 'media.json'));
      store.patch({ muted: true });
      const broken = createMediaSettingsStore(join(dir, 'media.json', 'nested.json'), (e) => errors.push(e));
      expect(broken.patch({ muted: true }).muted).toBe(true);
      expect(broken.get().muted).toBe(true);
      expect(errors).toHaveLength(1);
    });
  });
});

describe('spectator video path (D10.3, 2026-11-07)', () => {
  it('native by default (a 0.2.36 media.json has no field); electron kept; junk falls back to what was there', () => {
    expect(DEFAULT_MEDIA_SETTINGS.videoPath).toBe('native');
    expect(readMediaSettings(JSON.stringify({ version: 1, muted: true })).videoPath).toBe('native');
    expect(readMediaSettings(JSON.stringify({ version: 1, videoPath: 'electron' })).videoPath).toBe('electron');
    expect(readMediaSettings(JSON.stringify({ version: 1, videoPath: 'jpeg' })).videoPath).toBe('native');
    const cur = { ...DEFAULT_MEDIA_SETTINGS, videoPath: 'electron' as const };
    expect(patchMediaSettings(cur, { videoPath: 'native' }).videoPath).toBe('native');
    expect(patchMediaSettings(cur, { videoPath: 7 as never }).videoPath).toBe('electron');
    expect(JSON.parse(writeMediaSettings(cur))).toMatchObject({ videoPath: 'electron' });
  });
});

describe('native video ceiling (D10.5, 2026-11-07)', () => {
  it('20000 kbps by default; an integer 500..50000 is kept (rounded); junk and out-of-range fall back to what was there', () => {
    expect(DEFAULT_MEDIA_SETTINGS.videoMaxKbps).toBe(20_000);
    expect(readMediaSettings(JSON.stringify({ version: 1 })).videoMaxKbps).toBe(20_000);
    expect(readMediaSettings(JSON.stringify({ version: 1, videoMaxKbps: 8000.4 })).videoMaxKbps).toBe(8000);
    expect(readMediaSettings(JSON.stringify({ version: 1, videoMaxKbps: 100 })).videoMaxKbps).toBe(20_000);
    expect(readMediaSettings(JSON.stringify({ version: 1, videoMaxKbps: '8000' })).videoMaxKbps).toBe(20_000);
    const cur = { ...DEFAULT_MEDIA_SETTINGS, videoMaxKbps: 5000 };
    expect(patchMediaSettings(cur, { videoMaxKbps: 10_000 }).videoMaxKbps).toBe(10_000);
    expect(patchMediaSettings(cur, { videoMaxKbps: 90_000 }).videoMaxKbps).toBe(5000);
    expect(patchMediaSettings(cur, { videoMaxKbps: NaN }).videoMaxKbps).toBe(5000);
    expect(JSON.parse(writeMediaSettings(cur))).toMatchObject({ videoMaxKbps: 5000 });
  });
});

describe('the backglass picture (I11.5.2, 2026-12-06)', () => {
  it('auto by default; auto and off are kept; anything else falls back to what was there', () => {
    expect(DEFAULT_MEDIA_SETTINGS.pupVideo).toBe('auto');
    expect(readMediaSettings(JSON.stringify({ version: 1 })).pupVideo).toBe('auto');
    expect(readMediaSettings(JSON.stringify({ version: 1, pupVideo: 'off' })).pupVideo).toBe('off');
    expect(readMediaSettings(JSON.stringify({ version: 1, pupVideo: 'on' })).pupVideo).toBe('auto');
    const cur = { ...DEFAULT_MEDIA_SETTINGS, pupVideo: 'off' as const };
    expect(patchMediaSettings(cur, { pupVideo: 'auto' }).pupVideo).toBe('auto');
    expect(patchMediaSettings(cur, { pupVideo: 'yes' as never }).pupVideo).toBe('off');
    expect(JSON.parse(writeMediaSettings(cur))).toMatchObject({ pupVideo: 'off' });
  });
});

describe('a ghost recorded with the voice (WORK A19.5)', () => {
  it('off by default; kept once turned on; anything but a yes or no falls back to what was there', () => {
    expect(DEFAULT_MEDIA_SETTINGS.ghostRecordVoice).toBe(false);
    expect(readMediaSettings(JSON.stringify({ version: 1 })).ghostRecordVoice).toBe(false);
    expect(readMediaSettings(JSON.stringify({ version: 1, ghostRecordVoice: true })).ghostRecordVoice).toBe(true);
    expect(readMediaSettings(JSON.stringify({ version: 1, ghostRecordVoice: 'yes' })).ghostRecordVoice).toBe(false);
    const cur = { ...DEFAULT_MEDIA_SETTINGS, ghostRecordVoice: true };
    expect(patchMediaSettings(cur, { ghostRecordVoice: false }).ghostRecordVoice).toBe(false);
    expect(patchMediaSettings(cur, { ghostRecordVoice: 1 as never }).ghostRecordVoice).toBe(true);
    expect(patchMediaSettings(cur, { muted: true }).ghostRecordVoice).toBe(true);
    expect(JSON.parse(writeMediaSettings(cur))).toMatchObject({ ghostRecordVoice: true });
  });
});

describe('main window bounds (D2.6, 2026-11-01)', () => {
  it('remembered with the media settings: rounded, patched without touching the rest, junk falls back to what was there', () => {
    expect(DEFAULT_MEDIA_SETTINGS.mainBounds).toBeNull();
    const b = readMediaSettings(JSON.stringify({ version: 1, mainBounds: { x: 10.4, y: -20, width: 420, height: 640 } }));
    expect(b.mainBounds).toEqual({ x: 10, y: -20, width: 420, height: 640 });
    const patched = patchMediaSettings(b, { mainBounds: { x: 5, y: 6, width: 500, height: 700 } });
    expect(patched).toMatchObject({ mainBounds: { x: 5, y: 6, width: 500, height: 700 }, micDeviceId: null, muted: false });
    expect(patchMediaSettings(patched, { mainBounds: null }).mainBounds).toBeNull();
    expect(readMediaSettings(JSON.stringify({ version: 1, mainBounds: { x: 'a', y: 0, width: 4, height: 4 } })).mainBounds).toBeNull();
    expect(patchMediaSettings(patched, { mainBounds: 'x' as never }).mainBounds).toEqual({ x: 5, y: 6, width: 500, height: 700 });
  });
});
