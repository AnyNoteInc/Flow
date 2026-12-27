import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { replayEnvironment } from './replay-environment.mjs';
import { pinnedElectron } from './installer.mjs';

// Keep rehearsals separate even when the terminal normally runs a live profile.
export function demoOptions(env = process.env) {
  const cwd = resolve(import.meta.dirname, '..');
  const home = resolve(cwd, '../../.flow-dev/home/demo');
  return {
    cwd,
    args: ['.'],
    env: {
      ...replayEnvironment(env, home), FLOW_TEST_ENGINE: '1', FLOW_TEST_SENTRY: '1',
    },
  };
}

if (import.meta.main) {
  const { cwd, args, env } = demoOptions();
  console.log('Тестовый «Поток» · локальный пример PAY-241 · выход через меню приложения');
  const child = spawn(pinnedElectron(), args, { cwd, env, stdio: 'inherit' });
  child.once('error', () => {
    console.error('Не удалось запустить Electron. Проверьте установку зависимостей.');
    process.exitCode = 1;
  });
  child.once('exit', code => { process.exitCode = code ?? 1; });
}
