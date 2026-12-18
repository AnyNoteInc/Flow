import { describeTool, type InternalTool } from '@flow/shared';
import type { ToolCatalog, ToolContext } from '@flow/mcp';

type Output = Record<string, unknown>;
type Schema = Parameters<typeof describeTool>[2];
export function toolCatalog<S extends Partial<Record<InternalTool, Schema>>>(schemas: S) {
  const tools: ToolCatalog = {};
  function add<K extends keyof S & InternalTool>(name: K, title: string,
    handler: (args: ReturnType<NonNullable<S[K]>['parse']>, ctx: ToolContext) => Output | Promise<Output>, canAsk = false) {
    const schema = schemas[name]!;
    const run = (args: Output, ctx: ToolContext) => handler(args as ReturnType<NonNullable<S[K]>['parse']>, ctx);
    tools[name] = { description: describeTool(name, title, schema), parse: raw => schema.parse(raw) as Output,
      run, ...(canAsk ? { ask: run } : {}) };
  }
  return { tools, add };
}
