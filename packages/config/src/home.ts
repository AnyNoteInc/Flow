import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sources = ['agents', 'mcp', 'skills', 'workflows', 'packages'];

const folders = [
  ...sources, 'memory', 'memory/repos', 'memory/agents', 'memory/workflows', 'memory/topics',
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

// Upgrade only the exact former template. A custom file belongs to the user.
function ignoreGeneratedFiles(path: string) {
  const previous = 'flow.db*\nbackups/\nlogs/\nstate/\nworkspace/\n';
  const extra = 'workspace-alt/\nexports/\n';
  seed(path, previous + extra);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== previous.length || !(stat.mode & 0o200)) return;
  const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
  try {
    const check = fstatSync(fd);
    if (check.dev === stat.dev && check.ino === stat.ino && check.nlink === 1 && check.size === stat.size &&
        readFileSync(fd, 'utf8') === previous) writeFileSync(fd, extra);
  } finally { closeSync(fd); }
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
  ignoreGeneratedFiles(join(home, '.gitignore'));
  seed(join(home, 'AGENTS.md'), '# Инструкции для агентов «Потока»\n\nЗдесь можно описать правила работы команды.\n');
}
