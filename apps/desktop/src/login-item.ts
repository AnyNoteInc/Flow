import type { LoginItemState } from '@flow/shared';

// S6-04: «Запуск при входе» registers the app itself in the login items: on macOS 13+ through
// SMAppService.mainApp, which Electron calls with type 'mainAppService'. No service or plist of
// our own. A development build or a test profile never touches the system: an unpackaged Electron
// would register Electron.app, not «Поток».

interface LoginSettings { openAtLogin: boolean; status?: string }
export interface LoginHost {
  platform: NodeJS.Platform;
  /** A packaged build outside the test profile. */
  real: boolean;
  set(settings: { openAtLogin: boolean; type?: 'mainAppService' }): void;
  get(options?: { type?: 'mainAppService' }): LoginSettings;
}

export function loginItem(host: LoginHost) {
  const supported = host.real && (host.platform === 'darwin' || host.platform === 'win32');
  const options = host.platform === 'darwin' ? { type: 'mainAppService' as const } : {};
  function state(): LoginItemState {
    if (!supported) return 'unavailable';
    let current: LoginSettings;
    try { current = host.get(options); } catch { return 'failed'; }
    if (host.platform !== 'darwin') return current.openAtLogin ? 'enabled' : 'off';
    // macOS may ask the user to allow the item in System Settings → General → Login Items.
    if (current.status === 'enabled') return 'enabled';
    if (current.status === 'requires-approval') return 'approval';
    return 'off';
  }
  return {
    state,
    /** Applies the setting and reports what the system did with it. */
    apply(on: boolean): LoginItemState {
      if (!supported) return 'unavailable';
      try { host.set({ openAtLogin: on, ...options }); } catch { return 'failed'; }
      const result = state();
      // Asked for on, got nothing: the system refused without saying why.
      return on && result === 'off' ? 'failed' : result;
    },
  };
}
