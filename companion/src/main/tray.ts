/**
 * Tray icon + menu. The menu is rebuilt whenever status or an update changes, so the Stop/Start watching
 * and Start-with-Windows items always reflect reality. The tooltip is the "proof of life" line.
 */
import { Menu, Tray, nativeImage } from 'electron';
import type { WitnessStatus } from '../witness/types.js';

export interface TrayActions {
  open(): void;
  setPaused(paused: boolean): void;
  isPaused(): boolean;
  loginItemSupported(): boolean;
  getOpenAtLogin(): boolean;
  setOpenAtLogin(on: boolean): void;
  pendingUpdate(): string | null;
  /** E9: why Restart and update waits ("until you leave the match"); null when it can go now. */
  updateWaiting?(): string | null;
  /** D1.2 / D1.3: what the stream engine is doing; null hides the items (no stream host). */
  streamState?(): { running: boolean; live: boolean; recording: boolean; hasKey: boolean } | null;
  streamStart?(want: { record: boolean; live: boolean }): void;
  streamStop?(): void;
  restartToUpdate(): void;
  quit(): void;
}

export interface TrayHandle {
  refresh(status: WitnessStatus): void;
  /** A balloon; `onClick` (C11: Patch now) runs when the player clicks this balloon, never a later one's click. */
  notify(title: string, content: string, onClick?: () => void): void;
  destroy(): void;
}

export function proofOfLife(status: WitnessStatus, paused: boolean): string {
  const parts = ['Castcade'];
  parts.push(status.paired ? 'paired' : 'not paired');
  // C21 / B37: "not watching", the words of Status and of this menu; never "paused" (ArcAid's Pause to practice is another thing).
  parts.push(paused || !status.running ? 'not watching' : 'watching');
  if (status.currentTable) parts.push(`playing ${status.currentTable}`);
  else if (status.lastCapture) {
    const c = status.lastCapture;
    parts.push(`last: ${c.table}${c.score !== null ? ` ${c.score.toLocaleString()}` : ''} (${c.outcome})`);
  }
  if (status.queued > 0) parts.push(`${status.queued} queued`);
  if (status.sendingTo && !status.currentTable) parts.push(`→ ${status.sendingTo}`);
  return parts.join(' · ');
}

export function createTray(iconPath: string, actions: TrayActions, initial: WitnessStatus): TrayHandle {
  const icon = nativeImage.createFromPath(iconPath);
  const tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.on('click', () => actions.open());
  tray.on('double-click', () => actions.open());
  // One balloon shows at a time; a new one replaces the click action of the last.
  let balloonClick: (() => void) | null = null;
  tray.on('balloon-click', () => {
    const fn = balloonClick;
    balloonClick = null;
    fn?.();
  });
  tray.on('balloon-closed', () => {
    balloonClick = null;
  });

  const build = (status: WitnessStatus): void => {
    const paused = actions.isPaused();
    const pending = actions.pendingUpdate();
    const template: Electron.MenuItemConstructorOptions[] = [
      { label: 'Open Castcade', click: () => actions.open() },
      { type: 'separator' },
      { label: paused ? 'Start watching' : 'Stop watching', click: () => actions.setPaused(!paused) },
      {
        label: 'Start with Windows',
        type: 'checkbox',
        checked: actions.getOpenAtLogin(),
        enabled: actions.loginItemSupported(),
        click: (item) => actions.setOpenAtLogin(item.checked),
      },
    ];
    const st = actions.streamState?.() ?? null;
    if (st) {
      template.push({ type: 'separator' });
      if (st.running) template.push({ label: st.live ? 'Stop streaming' : 'Stop recording', click: () => actions.streamStop?.() });
      else {
        template.push(
          { label: 'Go live and record', enabled: st.hasKey, click: () => actions.streamStart?.({ record: true, live: true }) },
          { label: 'Record only', click: () => actions.streamStart?.({ record: true, live: false }) },
        );
      }
    }
    if (pending) {
      // E9: greyed out with the reason while a table, a match, 3D watch or a recording is on.
      const waiting = actions.updateWaiting?.() ?? null;
      template.push(
        { type: 'separator' },
        waiting
          ? { label: `Update to v${pending} waits ${waiting}`, enabled: false }
          : { label: `Restart and update to v${pending}`, click: () => actions.restartToUpdate() },
      );
    }
    template.push({ type: 'separator' }, { label: 'Quit Castcade', click: () => actions.quit() });
    tray.setContextMenu(Menu.buildFromTemplate(template));
    tray.setToolTip(proofOfLife(status, paused));
  };
  build(initial);

  return {
    refresh: build,
    notify(title, content, onClick) {
      if (process.platform !== 'win32') return;
      balloonClick = onClick ?? null;
      tray.displayBalloon({ title, content, iconType: 'info' });
    },
    destroy: () => tray.destroy(),
  };
}
