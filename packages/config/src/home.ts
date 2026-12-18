import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sources = ['agents', 'mcp', 'skills', 'workflows', 'packages'];

const folders = [
  ...sources, 'memory', 'memory/repos', 'memory/agents', 'memory/workflows',
  'logs', 'logs/sessions', 'logs/runs', 'logs/codex', 'logs/processes', 'logs/archive',
  'backups', 'workspace', 'workspace/repos', 'workspace/worktrees',
  'state', 'state/codex', 'state/n8n', 'state/runs', 'state/browser', 'state/telegram', 'state/electron',
];

function seed(file: string, content: string) {
  try {
    writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

// Called before Electron is ready. Never overwrite the user's instructions.
export function prepareHome(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!lstatSync(home).isDirectory()) throw new Error('FLOW_HOME должен указывать на обычную папку.');
  for (const folder of folders) {
    const path = join(home, folder);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw new Error('Небезопасный путь в папке «Потока».');
  }
  seed(join(home, '.gitignore'), 'flow.db*\nbackups/\nlogs/\nstate/\nworkspace/\n');
  seed(join(home, 'AGENTS.md'), '# Инструкции для агентов «Потока»\n\nЗдесь можно описать правила работы команды.\n');
}
