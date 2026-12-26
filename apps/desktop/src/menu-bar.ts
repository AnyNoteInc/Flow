// S6-04: the app in the menu bar. With «Работать из трея» on, a closed window leaves the processes
// running and the icon shows whether runs are going and decisions wait. On macOS the Dock icon
// hides while the window is closed. Quitting from the menu stops n8n, Codex and the watches
// through the usual shutdown.

/** `update`: the name of a version that waits to be installed. */
export interface MenuBarStatus { running: number; pending: number; update?: string }
export type MenuItem = { label: string; enabled?: boolean; click?: () => void } | { type: 'separator' };

export interface TrayIcon {
  setToolTip(text: string): void;
  setTitle(text: string): void;
  setContextMenu(menu: unknown): void;
  destroy(): void;
}
export interface MenuBarHost {
  createTray(): TrayIcon;
  buildMenu(items: MenuItem[]): unknown;
  /** macOS only: the Dock icon. */
  dock?: { hide(): void; show(): unknown; isVisible(): boolean };
  windowOpen(): boolean;
  /** `address`: a place in the window, such as `#/inbox`. */
  open(address?: string): void;
  quit(): void;
  status(): MenuBarStatus;
}

const plural = (count: number, one: string, few: string, many: string) => {
  const tens = count % 100;
  const units = count % 10;
  return tens >= 11 && tens <= 14 ? many : units === 1 ? one : units >= 2 && units <= 4 ? few : many;
};

export function menuBarText({ running, pending, update }: MenuBarStatus) {
  const runs = running ? `Идёт ${running} ${plural(running, 'прогон', 'прогона', 'прогонов')}` : 'Прогонов нет';
  const decisions = pending ? `Ждут решения: ${pending}` : 'Решений не ждёт';
  const version = update && 'Есть новая версия ' + update;
  return { tooltip: ['Поток', runs, decisions, version].filter(Boolean).join(' · '), title: pending ? String(pending) : '', lines: [runs, decisions], version };
}

export function menuBar(host: MenuBarHost) {
  let tray: TrayIcon | undefined;
  let enabled = false;
  let shown = '';
  let retry: ReturnType<typeof setTimeout> | undefined;

  function render(force = false) {
    if (!tray) return;
    const text = menuBarText(host.status());
    if (!force && text.tooltip === shown) return;
    shown = text.tooltip;
    tray.setToolTip(text.tooltip);
    tray.setTitle(text.title);
    tray.setContextMenu(host.buildMenu([
      { label: 'Открыть «Поток»', click: () => host.open() },
      ...(text.version ? [{ label: text.version, click: () => host.open('#/settings?group=updates') }] : []),
      { type: 'separator' },
      ...text.lines.map(label => ({ label, enabled: false })),
      { type: 'separator' },
      { label: 'Выйти из «Потока»', click: host.quit },
    ]));
  }
  // Electron ignores dock.hide() for a second after dock.show(), against a macOS bug with two
  // Dock icons. So the Dock is shown only when it is hidden, and a hide is checked once more.
  function windowChanged() {
    const { dock } = host;
    if (!dock) return;
    clearTimeout(retry);
    retry = undefined;
    const hidden = () => enabled && !host.windowOpen();
    if (!hidden()) {
      if (!dock.isVisible()) void dock.show();
      return;
    }
    dock.hide();
    retry = setTimeout(() => {
      retry = undefined;
      if (hidden() && dock.isVisible()) dock.hide();
    }, 1100);
    retry.unref?.();
  }

  return {
    /** Turns the icon on or off from the general settings. */
    configure(on: boolean) {
      enabled = on;
      if (on && !tray) {
        tray = host.createTray();
        render(true);
      } else if (!on && tray) {
        tray.destroy();
        tray = undefined;
        shown = '';
      }
      windowChanged();
    },
    /** Runs or the inbox changed: the tooltip and the menu follow. */
    refresh() { render(); },
    windowChanged,
    /** Whether a closed window should leave the app running. */
    keepsRunning() { return enabled; },
    close() {
      clearTimeout(retry);
      tray?.destroy();
      tray = undefined;
    },
  };
}
