import {
  findFiles, historyState, readActivity, readChange, readCommandHints, readCommitDiff, readCommitFiles, readFile, readFiles, readLog, readRefs, readStats, type OpenRepository,
} from '@flow/engine';
import type { RepositoryActivity, RepositoryStats, RequestChannel } from '@flow/shared';
import type { Handlers } from './gateway';
import type { localFolderHandlers } from './local-folders';

// S8-12: views of a repository of the person's folder: history, branches, code, numbers. Read only, on this computer: no
// name or text of the repository goes to Codex, a log or a database.

/** Numbers of the last few repositories, by what they were counted from; ones git had no time for are tried again later. */
const kept = 8, partial = 300_000;
function remember<T extends object>(whole: (value: T) => boolean) {
  const known = new Map<string, { of: string; until: number; value: T }>();
  return async (repository: OpenRepository, of: string, count: () => Promise<T>) => {
    const found = known.get(repository.path);
    if (found?.of === of && found.until > Date.now()) return found.value;
    const value = await count();
    known.delete(repository.path);
    if (known.size >= kept) known.delete(known.keys().next().value!);
    known.set(repository.path, { of, until: whole(value) ? Infinity : Date.now() + partial, value });
    return value;
  };
}

export function localHistoryHandlers({ look, long }: Pick<ReturnType<typeof localFolderHandlers>, 'look' | 'long'>) {
  const stats = remember<RepositoryStats>(value => !Object.values(value).includes(null)), activity = remember<RepositoryActivity>(() => true);
  return {
    'repos.log': input => look(input, 'log', repository => readLog(repository, input.skip, input.from)),
    // Counting how far the branches went walks the history: the list itself does not wait for it.
    'repos.refs': input => input.counts ? look(input, 'refs.counts', repository => readRefs(repository, input.query, true), long) :
      look(input, 'refs', repository => readRefs(repository, input.query)),
    'repos.commitFiles': input => look(input, 'commitFiles', repository => readCommitFiles(repository, input.commit)),
    'repos.commitDiff': input => look(input, 'commitDiff', repository => readCommitDiff(repository, input.commit, input.path)),
    // Several folders of a tree may open at once: each is its own view.
    'repos.files': input => look(input, 'files ' + input.dir, repository => readFiles(repository, input.commit, input.dir)),
    'repos.file': input => look(input, 'file', repository => readFile(repository, input.commit, input.path)),
    'repos.find': input => look(input, 'find', repository => findFiles(repository, input.commit, input.query)),
    'repos.change': input => look(input, 'change', repository => readChange(repository, input.path)),
    'repos.stats': input => look(input, 'stats', async repository =>
      stats(repository, (await historyState(repository)).head ?? '', () => readStats(repository)), long),
    'repos.activity': input => look(input, 'activity', async repository =>
      activity(repository, (await historyState(repository)).digest + new Date().toDateString(), () => readActivity(repository)), long),
    'repos.commandHints': input => look(input, 'commandHints', readCommandHints),
  } satisfies { [C in RequestChannel]?: Handlers[C] };
}
