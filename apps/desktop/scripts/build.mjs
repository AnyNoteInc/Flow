import { bundle } from './bundle.mjs';
import { installKeyring } from './keyring.mjs';
import { installSqlite } from './sqlite.mjs';
import { installTdlib } from './tdlib.mjs';

const release = process.argv.includes('--rebuild-sqlite');
await bundle('dist', { includeReplay: !release });
await Promise.all([installSqlite(release), installKeyring(), installTdlib()]);
