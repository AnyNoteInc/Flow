import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';

export async function launch(home, { engine = false, sentry = false } = {}) {
  const executablePath = process.env.FLOW_E2E_BINARY;
  const token = randomBytes(32).toString('hex');
  if (executablePath) await writeFile(join(home, '.flow-test-run'), token, { mode: 0o600, flag: 'wx' });
  return electron.launch({
    ...(executablePath ? { executablePath, args: process.env.FLOW_E2E_ASAR ? [process.env.FLOW_E2E_ASAR] : [] } : { args: ['.'] }),
    chromiumSandbox: true,
    env: { ...process.env, FLOW_TEST_ENGINE: engine ? '1' : '0', FLOW_TEST_SENTRY: sentry ? '1' : '0', FLOW_HOME: home, FLOW_TEST_RUN: token, FLOW_CODEX_MODE: 'replay' },
  });
}
