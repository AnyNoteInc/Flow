import { main } from './index.js';

// Report only the failure: messages can name local paths, never secret values.
main().catch((error: unknown) => {
  console.error('Turbo cache failed to start:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});
