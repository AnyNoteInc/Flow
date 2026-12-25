import { rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

// n8n discovers CommonJS files by name. The runtime only needs its own public execution context.
await rm('dist/package.json', { force: true });
await rm('dist/extensions', { recursive: true, force: true });
const options = { bundle: true, target: 'es2023', platform: 'node', minifySyntax: true, legalComments: 'inline' };
await build({ ...options, entryPoints: ['src/index.ts'], format: 'esm', outdir: 'dist' });
await build({
  ...options, format: 'cjs', outdir: 'dist/extensions',
  entryPoints: ['FlowAgent', 'FlowApproval', 'FlowWorktree', 'FlowWait', 'FlowMessage', 'FlowStep', 'FlowBrowser'].map(name => 'src/' + name + '.node.ts'),
});
await writeFile('dist/extensions/package.json', JSON.stringify({ type: 'commonjs' }));
