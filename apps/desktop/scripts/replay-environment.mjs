// Only the local platform, language and display settings are needed to
// launch the offline app. Inject the training profile and flags explicitly.
const platform = /^(?:PATH|LANG|LANGUAGE|LC_[A-Z]+|TZ|TMPDIR|TMP|TEMP|SystemRoot|WINDIR|PATHEXT|ComSpec|ProgramFiles(?:\(x86\))?|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i;

export function replayEnvironment(env, home) {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => platform.test(name))),
    HOME: home, USERPROFILE: home, FLOW_HOME: home, FLOW_CODEX_MODE: 'replay',
  };
}
