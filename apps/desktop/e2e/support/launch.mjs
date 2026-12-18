import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';

async function options(home, { engine = false, sentry = false } = {}) {
  const executablePath = process.env.FLOW_E2E_BINARY;
  const token = randomBytes(32).toString('hex');
  if (executablePath) await writeFile(join(home, '.flow-test-run'), token, { mode: 0o600, flag: 'wx' });
  return {
    ...(executablePath ? { executablePath, args: process.env.FLOW_E2E_ASAR ? [process.env.FLOW_E2E_ASAR] : [] } : { args: ['.'] }),
    chromiumSandbox: true,
    env: { ...process.env, FLOW_TEST_ENGINE: engine ? '1' : '0', FLOW_TEST_SENTRY: sentry ? '1' : '0', FLOW_HOME: home, FLOW_TEST_RUN: token, FLOW_CODEX_MODE: 'replay' },
  };
}

export async function launch(home, flags) {
  return electron.launch(await options(home, flags));
}

export async function secondInstance(home, desktop) {
  const { args, env } = await options(home);
  const binary = await desktop.evaluate(() => process.execPath);
  await promisify(execFile)(binary, args, { env, timeout: 15_000 });
}
