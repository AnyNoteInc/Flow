import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';

// --bundled=<folder> checks the n8n of a built app: Contents/Resources/n8n.
const bundled = process.argv.find(arg => arg.startsWith('--bundled='))?.slice('--bundled='.length);
const local = !!bundled || process.argv.includes('--local');
const folder = resolve(bundled ?? '.turbo/runtime');
const { n8n, node } = JSON.parse(await readFile('../../versions.json', 'utf8'));
const launcher = await readFile('runtime/launcher.cjs', 'utf8');
const program = await build({
  entryPoints: ['scripts/probe.mjs'], target: 'node24', platform: 'node', bundle: true, format: 'esm', write: false,
  define: {
    N8N_VERSION: JSON.stringify(n8n), LAUNCHER: JSON.stringify(launcher),
    NODE_MAJOR: local ? JSON.stringify(node) : 'process.versions.node',
    EXTENSION_PATH: bundled ? JSON.stringify(resolve(folder, 'extensions')) : 'undefined',
    NODE_PATH: bundled ? JSON.stringify(resolve(folder, 'node')) : 'process.execPath',
    CLI_PATH: JSON.stringify(local ? resolve(folder, 'node_modules/n8n/bin/n8n') :
      '/usr/local/lib/node_modules/n8n/bin/n8n'),
  },
});
const args = ['--input-type=module', '-'];
const proc = local ? spawn(process.execPath, args, { stdio: ['pipe', 'inherit', 'inherit'] }) :
  spawn('docker', ['run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777',
    '--entrypoint', 'node', '-i', 'docker.n8n.io/n8nio/n8n:' + n8n, ...args], { stdio: ['pipe', 'inherit', 'inherit'] });
proc.stdin.on('error', () => {});
proc.stdin.end(program.outputFiles[0].contents);
proc.once('exit', code => { process.exitCode = code ?? 1; });
