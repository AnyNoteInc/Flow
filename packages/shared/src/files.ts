import { z } from 'zod';

const name = z.string().trim().min(1).max(128);
const text = z.string().trim().min(1);
const noRef = (value: string) => !value.includes('${secret:');
const names = z.array(name.refine(noRef));
export const secretName = z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,127}$/u);
export const secretRef = z.string().refine(value =>
  value.startsWith('${secret:') && value.endsWith('}') && secretName.safeParse(value.slice(9, -1)).success,
);
const sensitiveKey = /(?:^|_)(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTHORIZATION|CREDENTIALS?|DSN|DATABASE_URL|PG_URL)$/i;
const environment = z.record(name.refine(noRef), z.string()).refine(values =>
  Object.entries(values).every(([key, value]) =>
    (!sensitiveKey.test(key) && noRef(value)) || secretRef.safeParse(value).success,
  ),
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

const serverOptions = {
  enabled_tools: names.optional(),
  disabled_tools: names.optional(),
  flow: z.strictObject({
    token: secretRef.optional(),
    ask: names.optional(),
    agents: names.optional(),
  }).optional(),
};

const localServer = z.strictObject({
  ...serverOptions,
  command: text.refine(noRef),
  args: z.array(z.string().refine(noRef)).optional(),
  env: environment.optional(),
});
const remoteServer = z.strictObject({
  ...serverOptions,
  url: z.httpUrl().refine(value => {
    const url = new URL(value);
    return noRef(value) && !url.username && !url.password &&
      ![...url.searchParams.keys()].some(key => sensitiveKey.test(key) || /^(key|auth|signature|access_token)$/i.test(key));
  }),
});

// One server per file. Actual startup is gated by trust in the main process.
export const serverFile = z.strictObject({
  mcp_servers: z.record(name.refine(noRef), z.union([localServer, remoteServer]))
    .refine(servers => Object.keys(servers).length === 1),
});

// n8n checks the graph itself before publication.
export const workflowFile = z.looseObject({
  name: text,
  nodes: z.array(z.looseObject({ name: text, type: text })),
  connections: z.record(z.string(), z.json()),
});
