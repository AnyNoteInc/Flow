import { main } from './index.js';

// `flow-agent-host` starts the agent machine's service. Messages name only the failure.
main().catch((error: unknown) => {
  console.error('Agent host failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});
