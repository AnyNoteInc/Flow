// A small real stdio server. Its behaviour is chosen by the first argument.
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const [mode, file] = process.argv.slice(2);
if (mode === 'crash') {
  console.error('starting');
  console.error('Error: DOCS_URL is not set');
  process.exit(3);
}
if (mode === 'silent') setInterval(() => {}, 1000);
else {
  if (mode === 'child') {
    // As npx does: the real work is in a child that outlives a careless parent.
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    appendFileSync(file, String(child.pid));
    process.on('SIGTERM', () => {});
  }
  if (mode === 'noisy') console.log('Welcome to the server');
  const server = new Server({ name: 'test', version: '1' }, { capabilities: { tools: { listChanged: true } } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: 'getIssue', inputSchema: { type: 'object' } }] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (params.name === 'env') return { content: [{ type: 'text', text: JSON.stringify({ env: process.env, cwd: process.cwd() }) }] };
    if (params.name === 'exit') process.exit(1);
    if (params.name === 'hang') await new Promise(() => {});
    if (params.name === 'large') return { content: [{ type: 'text', text: 'x'.repeat(17 * 1024 * 1024) }] };
    if (params.name === 'changed') await server.sendToolListChanged();
    return { content: [{ type: 'text', text: JSON.stringify(params.arguments) }] };
  });
  await server.connect(new StdioServerTransport());
}
