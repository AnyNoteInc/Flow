import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { watch } from 'chokidar';
import type { ConfigReport } from '@flow/shared';
import { issueWorkflowPath } from './workflows.js';
import { prepareHome, sources } from './home.js';
import { errorLine, parseFile } from './parser.js';

type Loaded = ReturnType<typeof parseFile>;
type Issue = ConfigReport['errors'][number];

function scan(home: string, previous: ReadonlyMap<string, Loaded>) {
  const active = new Map<string, Loaded>();
  const pending: string[] = [];
  const errors: Issue[] = [];

  function read(path: string, requiresTrust = false) {
    try {
      const absolute = join(home, path);
      const stats = lstatSync(absolute);
      const limit = path === issueWorkflowPath ? 65536 : 4 * 1024 * 1024;
      if (!stats.isFile() || stats.nlink !== 1 || stats.size > limit) throw new Error('Invalid file');
      const value = parseFile(path, readFileSync(absolute, 'utf8'));
      if (requiresTrust) pending.push(path);
      else active.set(path, value);
    } catch (error) {
      const fallback = previous.get(path);
      if (fallback && !requiresTrust) active.set(path, fallback);
      errors.push({
        path,
        line: errorLine(error),
        message: active.has(path)
          ? 'Ошибка чтения или формата. Используется последняя рабочая версия.'
          : 'Не удалось загрузить файл. Проверьте формат и доступ к файлу.',
      });
    }
  }

  try {
    if (!lstatSync(home).isDirectory()) throw new Error('Invalid home');
  } catch {
    errors.push({ path: '.', message: 'Папка «Потока» недоступна.' });
    return { active, report: { loaded: [], pending, errors } as ConfigReport };
  }

  read('AGENTS.md');
  for (const dir of sources) {
    try {
      const root = join(home, dir);
      if (!lstatSync(root).isDirectory()) throw new Error('Invalid directory');
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const path = dir + '/' + entry.name;
        if (entry.isSymbolicLink()) {
          errors.push({ path, message: 'Символьные ссылки не поддерживаются.' });
        } else if (entry.isDirectory()) {
          if (dir === 'packages') pending.push(path);
          if (dir === 'skills') {
            // Even an empty scripts directory requires explicit review.
            const scripts = readdirSync(join(home, path)).some(name => name.toLowerCase() === 'scripts');
            read(path + '/SKILL.md', scripts);
          }
        } else if (dir === 'agents' && path.endsWith('.md')) read(path);
        else if (dir === 'mcp' && path.endsWith('.toml')) read(path, true);
        else if (dir === 'workflows' && path.endsWith('.json')) read(path);
      }
    } catch {
      errors.push({ path: dir, message: 'Не удалось прочитать папку.' });
    }
  }
  const report: ConfigReport = { loaded: [...active.keys()].sort(), pending: pending.sort(), errors };
  return { active, report };
}

export function createConfigService(home: string, onChange: () => void) {
  prepareHome(home);
  let current = scan(home, new Map());
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const watcher = watch(home, {
    depth: 2,
    followSymlinks: false,
    ignoreInitial: true,
    ignored: path => {
      const [root, name, file] = relative(home, path).split(sep);
      if (!root || root === 'AGENTS.md') return false;
      if (!sources.includes(root) || name?.startsWith('.')) return true;
      return !!file && (root !== 'skills' || (!['skill.md', 'scripts'].includes(file.toLowerCase())));
    },
  });

  function scheduleScan() {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const next = scan(home, current.active);
      if (isDeepStrictEqual(current, next)) return;
      current = next;
      onChange();
    }, 100);
  }

  // Reconcile edits made between the initial scan and watcher startup.
  watcher.on('ready', scheduleScan).on('all', scheduleScan).on('error', () => {
    current.report.errors.push({ path: '.', message: 'Не удалось отследить изменения файлов.' });
    onChange();
  });

  return {
    report: () => structuredClone(current.report),
    get: (path: string) => structuredClone(current.active.get(path)),
    async close() {
      closed = true;
      clearTimeout(timer);
      await watcher.close();
    },
  };
}
export { prepareCodex, chatMemory, memoryFolder, memoryOwnership, smokeHome } from './codex.js';
export { catalogEntry, desktopSignatureArgs, installedCache, verifiedComputerPlugin, verifiedComputerCatalog } from './installed-plugin.js';

export { issueWorkflowPath, readIssueWorkflow, issueTopology } from './workflows.js';

export { graphFiles, graphDigest } from './graphs.js';

export * from './sample-project.js';

export { settingsDirectory, writeGroupExport } from './group-export.js';

export * from './training-project.js';
