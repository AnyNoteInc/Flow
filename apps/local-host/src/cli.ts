import { main } from './index.js';

// `flow-local` is the launchd agent of the local server. Messages name only the failure.
main().catch((error: unknown) => {
  console.error('flow-local failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});
