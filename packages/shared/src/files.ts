import { z } from 'zod';

const name = z.string().trim().min(1).max(128);
const text = z.string().trim().min(1);
const noRef = (value: string) => !value.includes('${secret:');
const names = z.array(name.refine(noRef));
export const secretName = z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,127}$/u);
export const secretRef = z.string().refine(value =>
  value.startsWith('${secret:') && value.endsWith('}') && secretName.safeParse(value.slice(9, -1)).success,
);

export const instructions = text;
export const skillHeader = z.looseObject({ name, description: text });
export const agentHeader = z.strictObject({
  name,
  title: text.optional(),
  model: text.optional(),
  skills: names.optional(),
  mcp: names.optional(),
  sandbox: z.enum(['read-only', 'workspace-write']).optional(),
  computer_use: z.boolean().optional(),
});

// n8n checks the graph itself before publication.
export const workflowFile = z.looseObject({
  name: text,
  nodes: z.array(z.looseObject({ name: text, type: text })),
  connections: z.record(z.string(), z.json()),
});
