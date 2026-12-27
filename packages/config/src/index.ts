import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { watch } from 'chokidar';
import { credentialLiteral, type ConfigReport } from '@flow/shared';
import { issueWorkflowPath } from './workflows.js';
import { prepareHome, sources } from './home.js';
import { readMaterial, scriptedSkill } from './layers.js';
import { pinnedDirectory } from './server-sources.js';
import { errorLine, parseFile } from './parser.js';

type Loaded = ReturnType<typeof parseFile>;
type Issue = ConfigReport['errors'][number];

function scan(home: string, previous: ReadonlyMap<string, Loaded>) {
  const pendingChanges = new Map<string, string>();
  const active = new Map<string, Loaded>();
  const pending: string[] = [];
  const errors: Issue[] = [];

  function read(path: string, requiresTrust = false) {
    try {
      const absolute = join(home, path);
      const stats = lstatSync(absolute);
      const limit = path === issueWorkflowPath ? 65536 : 4 * 1024 * 1024;
      if (!stats.isFile() || stats.nlink !== 1 || stats.size > limit) throw new Error('Invalid file');
      const content = readFileSync(absolute, 'utf8');
      const value = parseFile(path, content);
      if (requiresTrust) {
        pendingChanges.set(path, createHash('sha256').update([stats.dev, stats.ino, stats.birthtimeMs, content].join('/')).digest('hex'));
        pending.push(path);
      }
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
    return { active, pendingChanges, report: { loaded: [], pending, errors } as ConfigReport };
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
            try {
              const scripts = scriptedSkill(readMaterial(pinnedDirectory(home)(), path));
              read(path + '/SKILL.md', scripts);
            } catch { errors.push({ path, message: 'Проверьте состав скилла и права на его файлы.' }); }
          }
        } else if (dir === 'agents' && path.endsWith('.md')) read(path);
        else if (dir === 'mcp' && path.toLowerCase().endsWith('.toml')) read(path, true);
        else if (dir === 'workflows' && path.endsWith('.json')) read(path);
      }
    } catch {
      errors.push({ path: dir, message: 'Не удалось прочитать папку.' });
    }
  }
  const report: ConfigReport = { loaded: [...active.keys()].sort(), pending: pending.sort(), errors };
  return { active, pendingChanges, report };
}

/** `onlyProcesses`: nothing but the files of processes changed, which the editor saves every few seconds (S8-11). */
export function createConfigService(home: string, onChange: (onlyProcesses: boolean) => void, sensitive: (path: string) => boolean = credentialLiteral) {
  prepareHome(home);
  let current = scan(home, new Map());
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const watcher = watch(home, {
    depth: 8,
    followSymlinks: false,
    ignoreInitial: true,
    ignored: path => {
      const [root, name, file] = relative(home, path).split(sep);
      if (!root || root === 'AGENTS.md') return false;
      if (!sources.includes(root) || name?.startsWith('.')) return true;
      if (root === 'packages') return !!file && !['agents', 'mcp', 'workflows', 'skills'].includes(file);
      return !!file && (root !== 'skills' || !['skill.md', 'scripts', 'assets', 'references'].includes(file.toLowerCase()));
    },
  });

  let inspectLayers = false;
  let elsewhere = false;
  function scheduleScan(_event?: string, path?: string) {
    const root = path && relative(home, path).split(sep)[0]!;
    if (root && ['packages', 'skills', 'agents'].includes(root)) inspectLayers = true;
    if (root !== 'workflows') elsewhere = true;
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const next = scan(home, current.active);
      const onlyProcesses = !elsewhere;
      elsewhere = false;
      if (!inspectLayers && isDeepStrictEqual(current, next)) return;
      inspectLayers = false;
      current = next;
      onChange(onlyProcesses);
    }, 100);
  }

  // Reconcile edits made between the initial scan and watcher startup.
  watcher.on('ready', scheduleScan).on('all', scheduleScan).on('error', () => {
    current.report.errors.push({ path: '.', message: 'Не удалось отследить изменения файлов.' });
    onChange(false);
  });

  return {
    report(): ConfigReport {
      const value = structuredClone(current.report);
      const visible = (path: string) => !sensitive(path) && !path.split('/').some(part => sensitive(part));
      value.loaded = value.loaded.filter(visible);
      value.pending = value.pending.filter(visible);
      for (const issue of value.errors) if (!visible(issue.path)) issue.path = '.';
      return value;
    },
    get: (path: string) => structuredClone(current.active.get(path)),
    async close() {
      closed = true;
      clearTimeout(timer);
      await watcher.close();
    },
  };
}
/** The notes of the person: a file they change by hand shows up at once (S8-09). */
export function watchMemory(home: string, onChange: () => void) {
  let timer: NodeJS.Timeout | undefined;
  const root = join(home, 'memory');
  const watcher = watch(root, { depth: 1, followSymlinks: false, ignoreInitial: true,
    ignored: (path, stats) => path !== root && (basename(path).startsWith('.') || (!!stats?.isFile() && !/\.md$/i.test(path))) });
  // Without the watcher the page still reads the files when it is opened.
  watcher.on('all', () => { clearTimeout(timer); timer = setTimeout(onChange, 200); }).on('error', () => {});
  return { async close() { clearTimeout(timer); await watcher.close(); clearTimeout(timer); } };
}
export { prepareCodex, prepareCodexRuns, processMemoryFolder, chatMemory, memoryFolder, memoryOwnership, smokeHome } from './codex.js';
export * from './computer-runtime.js';

export { issueWorkflowPath, readIssueWorkflow, issueTopology } from './workflows.js';

export { graphFiles, graphDigest } from './graphs.js';

export * from './code-access.js';
export * from './sample-project.js';

export { settingsDirectory, writeGroupExport } from './group-export.js';

export * from './training-project.js';

export * from './server-sources.js';
export * from './server-files.js';
export * from './server-target.js';
export * from './server-draft.js';

export * from './layers.js';

export * from './profile-files.js';

export * from './thread-skills.js';

export { serializeSettings, transferFile } from './transfer.js';
export { fileSecrets, type SecretProvider } from './server-secrets.js';
