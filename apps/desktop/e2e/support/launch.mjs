import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pinnedElectron } from '../../scripts/installer.mjs';
import { replayEnvironment } from '../../scripts/replay-environment.mjs';
import { _electron as electron } from 'playwright';

async function options(home, { engine = false, sentry = false, switches = [] } = {}) {
  // Exercise the same temporary profile boundary as consumeTestProfile,
  // also in development where Electron would otherwise accept arbitrary names.
  const [folder, root] = await Promise.all([realpath(home), realpath(tmpdir())]);
  if (folder !== home || dirname(folder) !== root || !/^flow-[a-z0-9]+-[a-zA-Z0-9]{6}$/.test(basename(folder)))
    throw new Error('Expected an isolated Flow test profile');
  const executablePath = process.env.FLOW_E2E_BINARY;
  const token = randomBytes(32).toString('hex');
  if (executablePath) await writeFile(join(home, '.flow-test-run'), token, { mode: 0o600, flag: 'wx' });
  return {
    ...(executablePath ? { executablePath, args: [...switches, ...process.env.FLOW_E2E_ASAR ? [process.env.FLOW_E2E_ASAR] : []] } : { args: [...switches, '.'] }),
    chromiumSandbox: true,
    env: { ...replayEnvironment(process.env, home), FLOW_TEST_ENGINE: engine ? '1' : '0', FLOW_TEST_SENTRY: sentry ? '1' : '0', FLOW_TEST_RUN: token },
  };
}

export async function launch(home, flags) {
  const desktop = await electron.launch(await options(home, flags));
  // Report only lifecycle signals, never renderer or application contents.
  const watch = page => page.once('crash', () => console.error('Electron renderer crashed'));
  desktop.windows().forEach(watch);
  desktop.on('window', watch);
  desktop.process().once('exit', (code, signal) => {
    if (code !== 0 || signal) console.error('Unexpected Electron exit', { code, signal });
  });
  return desktop;
}

/** The company rehearsal build (S6-17.7) in a test profile: live wiring, no recordings. */
export async function launchCompany(home, app) {
  const { env, chromiumSandbox } = await options(home, { engine: true });
  delete env.FLOW_CODEX_MODE;
  await writeFile(join(home, '.flow-test-run'), env.FLOW_TEST_RUN, { mode: 0o600 });
  return electron.launch({ executablePath: pinnedElectron(), args: [app], chromiumSandbox, env });
}

export async function secondInstance(home, desktop) {
  const { args, env } = await options(home);
  const binary = await desktop.evaluate(() => process.execPath);
  await promisify(execFile)(binary, args, { env, timeout: 15_000 });
}
