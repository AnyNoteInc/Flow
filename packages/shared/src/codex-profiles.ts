import { z } from 'zod';

// Sign-in of the process CODEX_HOME (S6-14) as codex-host sees it. `ready` only
// when it is the same ChatGPT user and workspace as the chat; another account is never used.
export const processMemoryAccount = z.enum(['signedOut', 'pending', 'ready', 'otherAccount', 'otherMemory', 'unavailable']);
export type ProcessMemoryAccount = z.infer<typeof processMemoryAccount>;
