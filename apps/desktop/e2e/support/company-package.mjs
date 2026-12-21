import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bundle } from '../../scripts/bundle.mjs';
import { installKeyring } from '../../scripts/keyring.mjs';
import { installSqlite } from '../../scripts/sqlite.mjs';
import { installTdlib } from '../../scripts/tdlib.mjs';

/**
 * S6-17.7: the application as a company runs it, with recordings left out: company systems, git over
 * HTTPS, delivery to GitLab. company-codex.mjs answers for Codex, secrets stay in memory, the network
 * is loopback only, and it starts in a prepared test profile alone. Never packaged, never published.
 */
export async function companyPackage() {
  const stage = resolve('.turbo/company-package');
  const app = join(stage, 'app'), native = join(stage, 'native');
  await rm(stage, { recursive: true, force: true });
  await Promise.all([app, native].map(folder => mkdir(folder, { recursive: true })));
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'flow-rehearsal', version: '0.0.0', main: 'dist/index.cjs', private: true }));
  await bundle(join(app, 'dist'), { rehearsalCodex: resolve('e2e/support/company-codex.mjs') });
  await Promise.all([installKeyring(join(native, 'keyring.node')), installSqlite(false, join(native, 'better_sqlite3.node')), installTdlib(native)]);
  return app;
}
