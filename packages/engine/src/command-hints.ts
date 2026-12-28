import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { savedCommand, type CommandHints } from '@flow/shared';
import { readBranchFile } from './local-branches.js';
import type { OpenRepository } from './local-repos.js';

// S8-12: commands to offer for a repository, by the files at its root. Files are read, nothing runs; what they say is a
// stranger's text, so only a script or target with a plain name gets into a command, and the person saves it or not.

type Hints = Record<keyof CommandHints, string[]>;
const managers = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm']] as const;
const known = ['pnpm', 'yarn', 'npm', 'bun'];
const plain = (name: string) => /^[A-Za-z0-9][A-Za-z0-9:._-]{0,60}$/.test(name);

function nodeHints(text: string, lock: string | undefined, hints: Hints) {
  let file: { packageManager?: unknown; scripts?: unknown };
  try { file = JSON.parse(text) as typeof file; } catch { return; }
  if (!file || typeof file !== 'object') return;
  const named = typeof file.packageManager === 'string' ? file.packageManager.split('@')[0]! : '';
  const manager = known.includes(named) ? named : lock ?? 'npm';
  // `npm ci` needs a lock file; the others install by theirs when there is one.
  hints.setup.push(manager === 'npm' ? lock === 'npm' ? 'npm ci' : 'npm install' : lock === manager && manager !== 'yarn' ? manager + ' install --frozen-lockfile' : manager + ' install');
  const scripts = file.scripts && typeof file.scripts === 'object' ? Object.keys(file.scripts).filter(plain) : [];
  const pick = (names: string[]) => names.filter(name => scripts.includes(name)).slice(0, 2).map(name => `${manager} run ${name}`);
  hints.build.push(...pick(['build', 'compile', 'dist']));
  hints.test.push(...pick(['test', 'check', 'test:unit', 'verify']));
}
function makeHints(text: string, hints: Hints) {
  const targets = new Set([...text.matchAll(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?: +[A-Za-z0-9._-]+)*[ \t]*::?(?![=:])/gm)].flatMap(([row]) => row.replace(/:+$/, '').trim().split(/\s+/)));
  for (const [kind, names] of [['setup', ['setup', 'install-deps', 'deps', 'bootstrap']], ['build', ['build', 'all']], ['test', ['test', 'tests', 'check']]] as const)
    hints[kind].push(...names.filter(name => targets.has(name)).slice(0, 1).map(name => 'make ' + name));
}

/** What the files of the folder speak for; the repository's own Makefile comes after the usual tools of its language. */
export async function readCommandHints(repository: Pick<OpenRepository, 'path'>): Promise<CommandHints> {
  const hints: Hints = { setup: [], build: [], test: [] };
  const has = async (name: string) => (await lstat(join(repository.path, name)).catch(() => undefined))?.isFile() ?? false;
  const text = async (name: string) => { const file = await readBranchFile(repository, name); return file.kind === 'text' ? file.text : undefined; };
  const add = (setup: string | undefined, build: string | undefined, test: string | undefined) => {
    for (const [kind, command] of [['setup', setup], ['build', build], ['test', test]] as const) if (command) hints[kind].push(command);
  };
  const node = await text('package.json');
  if (node !== undefined) {
    let lock: string | undefined;
    for (const [name, manager] of managers) if (!lock && await has(name)) lock = manager;
    nodeHints(node, lock, hints);
  }
  if (await has('Cargo.toml')) add('cargo fetch', 'cargo build', 'cargo test');
  if (await has('go.mod')) add('go mod download', 'go build ./...', 'go test ./...');
  const python = await text('pyproject.toml');
  if (await has('uv.lock') || /^\[tool\.uv\b/m.test(python ?? '')) add('uv sync', undefined, 'uv run pytest');
  else if (await has('poetry.lock') || /^\[tool\.poetry\]/m.test(python ?? '')) add('poetry install', undefined, 'poetry run pytest');
  else if (python !== undefined) add('python3 -m venv .venv && .venv/bin/pip install -e .', undefined, '.venv/bin/python -m pytest');
  else if (await has('requirements.txt')) add('python3 -m venv .venv && .venv/bin/pip install -r requirements.txt', undefined, '.venv/bin/python -m pytest');
  const gradle = await has('build.gradle') || await has('build.gradle.kts') || await has('settings.gradle') || await has('settings.gradle.kts');
  if (gradle) { const run = await has('gradlew') ? './gradlew' : 'gradle'; add(undefined, run + ' assemble', run + ' test'); }
  if (await has('pom.xml')) { const run = await has('mvnw') ? './mvnw' : 'mvn'; add(undefined, run + ' package -DskipTests', run + ' test'); }
  const make = await text('Makefile') ?? await text('makefile') ?? await text('GNUmakefile');
  if (make !== undefined) makeHints(make, hints);
  const few = (items: string[]) => [...new Set(items)].filter(item => item.length <= 200 && savedCommand.safeParse(item).success).slice(0, 5);
  return { setup: few(hints.setup), build: few(hints.build), test: few(hints.test) };
}
