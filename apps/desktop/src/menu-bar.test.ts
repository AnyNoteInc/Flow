import { describe, expect, it, vi } from 'vitest';
import type { LoginItemState } from '@flow/shared';
import { loginItem, type LoginHost } from './login-item';
import { menuBar, menuBarText, type MenuItem, type MenuBarStatus } from './menu-bar';
import { systemPreferences } from './preferences';

function host(status: MenuBarStatus = { running: 0, pending: 0 }) {
  let open = true;
  const trays: { tooltip: string; title: string; menu: MenuItem[]; destroyed: boolean }[] = [];
  let visible = true;
  const dock = { hide: vi.fn(() => { visible = false; }), show: vi.fn(() => { visible = true; }), isVisible: () => visible };
  const actions = { open: vi.fn(), quit: vi.fn() };
  const bar = menuBar({
    createTray: () => {
      const tray = { tooltip: '', title: '', menu: [] as MenuItem[], destroyed: false };
      trays.push(tray);
      return {
        setToolTip: text => { tray.tooltip = text; },
        setTitle: text => { tray.title = text; },
        setContextMenu: menu => { tray.menu = menu as MenuItem[]; },
        destroy: () => { tray.destroyed = true; },
      };
    },
    buildMenu: items => items,
    dock, windowOpen: () => open, ...actions, status: () => status,
  });
  return { bar, trays, dock, actions, status, close() { open = false; bar.windowChanged(); }, reopen() { open = true; bar.windowChanged(); } };
}
const labels = (menu: MenuItem[]) => menu.map(item => 'label' in item ? item.label : '—');

describe('menu bar (S6-04)', () => {
  it('shows runs and waiting decisions in Russian', () => {
    expect(menuBarText({ running: 0, pending: 0 })).toEqual({ tooltip: 'Поток · Прогонов нет · Решений не ждёт', title: '', lines: ['Прогонов нет', 'Решений не ждёт'] });
    expect(menuBarText({ running: 1, pending: 2 }).tooltip).toBe('Поток · Идёт 1 прогон · Ждут решения: 2');
    expect(menuBarText({ running: 3, pending: 0 }).lines[0]).toBe('Идёт 3 прогона');
    expect(menuBarText({ running: 12, pending: 0 }).lines[0]).toBe('Идёт 12 прогонов');
    expect(menuBarText({ running: 0, pending: 5 }).title).toBe('5');
  });

  it('appears with the setting, opens the window, quits and goes away', () => {
    const h = host({ running: 1, pending: 0 });
    expect(h.trays).toHaveLength(0);
    expect(h.bar.keepsRunning()).toBe(false);
    h.bar.configure(true);
    h.bar.configure(true);
    expect(h.trays).toHaveLength(1);
    expect(h.bar.keepsRunning()).toBe(true);
    const [tray] = h.trays;
    expect(labels(tray!.menu)).toEqual(['Открыть «Поток»', '—', 'Идёт 1 прогон', 'Решений не ждёт', '—', 'Выйти из «Потока»']);
    for (const item of tray!.menu) if ('click' in item) item.click?.();
    expect(h.actions.open).toHaveBeenCalledOnce();
    expect(h.actions.quit).toHaveBeenCalledOnce();
    h.bar.configure(false);
    expect(tray!.destroyed).toBe(true);
    expect(h.bar.keepsRunning()).toBe(false);
  });

  it('follows runs and the inbox, and redraws only on a change', () => {
    const h = host();
    h.bar.configure(true);
    const [tray] = h.trays;
    const menu = tray!.menu;
    h.bar.refresh();
    expect(tray!.menu).toBe(menu);
    h.status.pending = 2;
    h.bar.refresh();
    expect(tray!.title).toBe('2');
    expect(labels(tray!.menu)).toContain('Ждут решения: 2');
  });

  it('names a new version and opens the place where it is installed', () => {
    const h = host();
    h.bar.configure(true);
    h.status.update = '0.1.0 · сборка 7';
    h.bar.refresh();
    const [tray] = h.trays;
    expect(tray!.tooltip).toBe('Поток · Прогонов нет · Решений не ждёт · Есть новая версия 0.1.0 · сборка 7');
    const item = tray!.menu.find(item => 'label' in item && item.label === 'Есть новая версия 0.1.0 · сборка 7');
    if (item && 'click' in item) item.click?.();
    expect(h.actions.open).toHaveBeenCalledExactlyOnceWith('#/settings?group=updates');
    // The number beside the icon still counts decisions only.
    expect(tray!.title).toBe('');
  });

  it('hides the Dock icon only while the window is closed and the icon is on', () => {
    const h = host();
    h.close();
    expect(h.dock.hide).not.toHaveBeenCalled();
    h.bar.configure(true);
    expect(h.dock.hide).toHaveBeenCalledOnce();
    h.reopen();
    expect(h.dock.show).toHaveBeenCalledOnce();
    // A visible Dock is not shown again: that would block the next hide for a second.
    h.bar.configure(true);
    h.reopen();
    expect(h.dock.show).toHaveBeenCalledOnce();
    h.close();
    h.bar.configure(false);
    expect(h.dock.show).toHaveBeenCalledTimes(2);
  });

  it('hides the Dock again when macOS ignored the first hide', () => {
    vi.useFakeTimers();
    try {
      const h = host();
      h.bar.configure(true);
      h.dock.hide.mockImplementationOnce(() => {});
      h.close();
      expect(h.dock.isVisible()).toBe(true);
      vi.advanceTimersByTime(1100);
      expect(h.dock.hide).toHaveBeenCalledTimes(2);
      expect(h.dock.isVisible()).toBe(false);
      // Reopened before the check: nothing is hidden.
      h.reopen();
      h.dock.hide.mockImplementationOnce(() => {});
      h.close();
      h.reopen();
      vi.advanceTimersByTime(1100);
      expect(h.dock.hide).toHaveBeenCalledTimes(3);
      expect(h.dock.isVisible()).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

function system(platform: NodeJS.Platform, real: boolean, status = 'not-registered') {
  const calls: { openAtLogin: boolean; type?: string }[] = [];
  let current = { openAtLogin: false, status };
  const login: LoginHost = {
    platform, real,
    set: settings => {
      calls.push(settings);
      current = { openAtLogin: settings.openAtLogin, status: settings.openAtLogin ? 'enabled' : 'not-registered' };
    },
    get: () => current,
  };
  return { login, calls, approve(next: string) { current = { ...current, status: next }; } };
}

describe('login item (S6-04)', () => {
  it('registers the app itself through SMAppService on macOS and reports approval', () => {
    const s = system('darwin', true);
    const item = loginItem(s.login);
    expect(item.state()).toBe('off');
    expect(item.apply(true)).toBe('enabled');
    expect(s.calls).toEqual([{ openAtLogin: true, type: 'mainAppService' }]);
    s.approve('requires-approval');
    expect(item.state()).toBe('approval');
    expect(item.apply(false)).toBe('off');
  });

  it('never touches the system in a development build or the test profile', () => {
    const s = system('darwin', false);
    const item = loginItem(s.login);
    expect(item.apply(true)).toBe('unavailable');
    expect(item.state()).toBe('unavailable');
    expect(s.calls).toEqual([]);
    expect(loginItem(system('linux', true).login).apply(true)).toBe('unavailable');
  });

  it('says when the system refused', () => {
    const throwing = loginItem({ platform: 'darwin', real: true, set: () => { throw new Error('denied'); }, get: () => ({ openAtLogin: false }) });
    expect(throwing.apply(true)).toBe('failed');
    const silent = loginItem({ platform: 'darwin', real: true, set: () => undefined, get: () => ({ openAtLogin: false, status: 'not-found' }) });
    expect(silent.apply(true)).toBe('failed');
    const windows = system('win32', true);
    expect(loginItem(windows.login).apply(true)).toBe('enabled');
    expect(windows.calls).toEqual([{ openAtLogin: true }]);
  });
});

describe('general switches (S6-04)', () => {
  it('turns the icon and the login item on and off, and leaves a missing item alone at start', () => {
    const tray = vi.fn();
    let state: LoginItemState = 'off';
    const login = { apply: vi.fn((on: boolean) => (state = on ? 'enabled' : 'off')), state: () => state };
    const prefs = systemPreferences(false, vi.fn(), { tray, login });
    prefs.apply({ tray: false, launchAtLogin: false });
    expect(login.apply).not.toHaveBeenCalled();
    prefs.apply({ tray: true, launchAtLogin: true });
    expect(tray).toHaveBeenLastCalledWith(true);
    expect(login.apply).toHaveBeenLastCalledWith(true);
    expect(prefs.status({ codex: '1', n8n: '2', node: '3' })).toMatchObject({ tray: true, launchAtLogin: true, loginItem: 'enabled' });
    prefs.apply({ tray: true, launchAtLogin: true, notifications: false });
    expect(login.apply).toHaveBeenCalledOnce();
    prefs.apply({ tray: false, launchAtLogin: false });
    expect(tray).toHaveBeenLastCalledWith(false);
    expect(prefs.status({ codex: '1', n8n: '2', node: '3' }).loginItem).toBe('off');
  });

  it('removes an item left on by an earlier session when the setting is off', () => {
    let state: LoginItemState = 'enabled';
    const login = { apply: vi.fn((on: boolean) => (state = on ? 'enabled' : 'off')), state: () => state };
    systemPreferences(false, vi.fn(), { tray: vi.fn(), login }).apply({ launchAtLogin: false });
    expect(login.apply).toHaveBeenCalledWith(false);
  });
});
