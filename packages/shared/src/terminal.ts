import { z } from 'zod';

// S7-06: the person's terminal in a working folder of the open chat session. The agent neither reads nor types in it.
export const maxTerminals = 4;
export const terminalSize = z.strictObject({ cols: z.int().min(2).max(500), rows: z.int().min(2).max(300) });
export type TerminalSize = z.infer<typeof terminalSize>;
export const terminalInfo = z.strictObject({
  id: z.uuid(),
  /** The working copy it was opened in, as `chat.changes` lists it. */
  copy: z.uuid(),
  title: z.string().min(1).max(200),
  /** Set once the shell has ended: its exit code, or null when it was stopped or could not start. */
  ended: z.strictObject({ code: z.int().nullable() }).optional(),
});
export type TerminalInfo = z.infer<typeof terminalInfo>;
/** What the terminal printed so far, up to its last kilobytes, and how many characters it printed in all. */
export const terminalScreen = z.strictObject({ data: z.string().max(1_048_576), end: z.int().nonnegative() });
export type TerminalScreen = z.infer<typeof terminalScreen>;
export const terminalOutput = z.strictObject({ id: z.uuid(), data: z.string().min(1).max(262_144), end: z.int().nonnegative() });
export type TerminalOutput = z.infer<typeof terminalOutput>;
export const terminalInput = z.strictObject({ id: z.uuid(), data: z.string().min(1).max(65_536) });
