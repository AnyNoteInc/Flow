import { z } from 'zod';

export const executionMode = z.enum(['live', 'replay']);
export type ExecutionMode = z.infer<typeof executionMode>;
