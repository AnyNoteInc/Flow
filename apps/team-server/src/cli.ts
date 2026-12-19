import { randomUUID } from 'node:crypto';
import { issueCode, main } from './index.js';

// `flow-team` starts the server; `flow-team enroll-code <name>` prints a one-time code for a new user.
// Messages name only the failure, never a secret value.
const [command, ...rest] = process.argv.slice(2);
const run = command === 'enroll-code'
  ? (async () => {
    const name = rest.join(' ').trim();
    if (!name || name.length > 128) throw new Error('Usage: flow-team enroll-code <user name>');
    console.log(await issueCode(process.env, { id: randomUUID(), name }));
  })()
  : main().then(() => undefined);
run.catch((error: unknown) => {
  console.error('Team server failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});
