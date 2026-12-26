import { useState } from 'react'
import { Button, Dialog, Field, Notice, SearchSelect, type SearchOption } from '@flow/design-system'
import { branchPath, type KnownBranch } from '@flow/shared'
import { CodeEditor } from './code-editor'
import { FileEditor } from './file-editor'
import { FileTree } from './file-tree'
import { NewFile, Pencil } from './icons'
import { api, copiesOf, files, size, useView, ViewProblem, When, type Repo, type Source } from './repo-data'
import './code-editor.css'

// S8-12: the code of the repository: the folder as it is on disk, any branch or commit, and Flow's copy of a branch, the only one that is edited.

const valueOf = (source: Source) => source.kind === 'disk' ? 'disk' : source.kind + ':' + (source.kind === 'branch' ? source.name : source.id)
function sourceOf(value: string): Source {
  const at = value.indexOf(':'), rest = value.slice(at + 1)
  return value === 'disk' ? { kind: 'disk' } : value.startsWith('branch:') ? { kind: 'branch', name: rest } : { kind: value.startsWith('copy:') ? 'copy' : 'commit', id: rest }
}
export const branchOption = ({ name, kind }: KnownBranch): SearchOption => ({ value: 'branch:' + name, label: name, ...kind === 'remote' && { description: 'только на сервере' } })

export function CodeTab({ repo }: { repo: Repo }) {
  const { at: { code }, info } = repo
  const copies = repo.branches.data?.branches ?? [], known = repo.refs.value?.branches ?? []
  const [notice, say] = useState<string>()
  const wanted = code.source
  const copy = wanted.kind === 'copy' ? copies.find(item => item.id === wanted.id) : undefined
  const branch = wanted.kind === 'branch' ? known.find(item => item.name === wanted.name) : undefined
  // A branch or a copy that is gone since: the folder is always there. Until the lists have come, the wish stays.
  const waiting = (wanted.kind === 'copy' && !repo.branches.data && !repo.branches.failed) || (wanted.kind === 'branch' && !repo.refs.value && !repo.refs.reason)
  const source: Source = (wanted.kind === 'copy' && copy?.state !== 'ready') || (wanted.kind === 'branch' && !branch) ? { kind: 'disk' } : wanted
  const show = (next: Source) => { say(undefined); repo.go({ code: { source: next, path: code.path } }) }
  const open = (path: string, fresh = false) => { say(undefined); repo.go({ code: { source, path, fresh } }) }
  const changed = info.changes.files.length
  const options: SearchOption[] = [{ value: 'disk', label: 'Папка на диске', description: 'как есть сейчас, вместе с изменениями без коммита' },
    ...copies.filter(item => item.state === 'ready').map(item => ({ value: 'copy:' + item.id, label: item.name, description: 'копия в «Потоке», её можно править' })),
    ...known.map(branchOption), ...wanted.kind === 'commit' ? [{ value: valueOf(wanted), label: 'Коммит ' + wanted.id.slice(0, 8) }] : []]
  return <div className="repo-code">
    <div className="repo-bar">
      <SearchSelect aria-label="Что показать" value={valueOf(source)} options={options} search="Найти ветку" empty="Такой ветки нет" onChange={value => show(sourceOf(value))} />
      <p>{source.kind === 'disk' ? <>На диске{info.branch && <> · <code>{info.branch}</code></>}</> :
        source.kind === 'copy' ? <>Копия ветки <code>{copy!.name}</code>: правки остаются в «Потоке»</> :
          source.kind === 'commit' ? <>Коммит <code>{source.id.slice(0, 8)}</code></> :
            <>Ветка <code>{branch!.name}</code> · коммит <code>{branch!.commit.slice(0, 8)}</code> · <When date={branch!.date} /></>}</p>
    </div>
    {source.kind === 'copy' && changed > 0 && copy!.base === info.branch && <p className="repos-quiet">
      В вашей папке без коммита {files(changed)}: в этой копии их изменений нет.</p>}
    {notice && <Notice>{notice}</Notice>}
    {waiting ? <p className="repos-quiet" role="status">Читаем ветки…</p> :
      source.kind === 'copy' ? <CopyFiles key={source.id} repo={repo} copy={source.id} path={code.path} fresh={code.fresh} open={open} say={say} /> :
        <ReadFiles key={valueOf(source)} repo={repo} commit={source.kind === 'disk' ? null : source.kind === 'commit' ? source.id : branch!.commit} name={valueOf(source)}
          branch={source.kind === 'disk' ? info.branch ?? undefined : branch?.name} path={code.path} open={open} />}
  </div>
}

function ReadFiles({ repo, commit, name, branch, path, open }: { repo: Repo; commit: string | null; name: string; branch?: string; path?: string; open: (path: string) => void }) {
  const { ref, serial } = repo
  const view = useView(path && (commit ?? '') + '\0' + path, () => api().repos.file({ ...ref, commit, path: path! }), serial)
  const file = view.value
  const known = repo.refs.value?.branches.find(item => item.name === branch)
  function edit() {
    const copies = known ? copiesOf(known, repo.branches.data?.branches ?? []).filter(item => item.state === 'ready') : []
    if (copies.length === 1) repo.go({ code: { source: { kind: 'copy', id: copies[0]!.id }, path } })
    else repo.work({ branch, path })
  }
  return <div className="file-browser">
    <FileTree key={(commit ?? '')} id={repo.node.id + ' ' + name} label="Файлы" serial={serial} selected={path} onOpen={open}
      load={dir => api().repos.files({ ...ref, commit, dir })} find={query => api().repos.find({ ...ref, commit, query })} />
    <section className="file-view" aria-label="Файл">
      {!path ? <p className="repos-quiet">Выберите файл слева.</p> : <>
        <header><code>{path}</code>{file && file.kind !== 'link' && <small>{size(file.bytes)}</small>}
          {file?.kind === 'text' && known?.usable && <Button variant="tonal" onClick={edit}><Pencil size={20} />Изменить</Button>}
        </header>
        {view.reason === 'gone' ? <p className="repos-quiet">Здесь такого файла нет.</p> : view.reason ? <ViewProblem view={view} /> :
          !file ? <p className="repos-quiet" role="status">Открываем файл…</p> :
          file.kind === 'binary' ? <p className="repos-quiet">Двоичный файл: его содержимое здесь не показывается.</p> :
          file.kind === 'large' ? <p className="repos-quiet">Файл больше 1 МБ: откройте его в своём редакторе.</p> :
          file.kind === 'link' ? <p className="repos-quiet">Ссылка на <code>{file.target}</code>. «Поток» по ней не переходит.</p> :
            <CodeEditor key={path + '\0' + file.text} text={file.text} path={path} label={'Текст файла ' + path} readOnly />}
      </>}
    </section>
  </div>
}

function CopyFiles({ repo, copy, path, fresh, open, say }: {
  repo: Repo; copy: string; path?: string; fresh?: boolean; open: (path: string, fresh?: boolean) => void; say: (text: string | undefined) => void
}) {
  const ref = { ...repo.ref, branch: copy }
  const [making, make] = useState<string>()
  // A file made here appears in the tree; the rest of it stays as it is.
  const [made, again] = useState(0)
  const name = making?.trim() ?? ''
  const valid = branchPath.safeParse(name).success
  return <div className="file-browser">
    <div className="file-side">
      <FileTree id={copy} label="Файлы ветки" serial={repo.serial + made} selected={path} onOpen={open}
        load={dir => api().repos.tree({ ...ref, dir }).then(value => ({ ok: true, value }))} find={query => api().repos.branchFind({ ...ref, query })} />
      <Button variant="text" onClick={() => make(path?.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '')}><NewFile size={20} />Новый файл</Button>
    </div>
    {path ? <FileEditor key={path} repo={repo} copy={copy} path={path} fresh={fresh} say={say}
      saved={created => { if (created) again(value => value + 1); repo.branches.reload() }} /> :
      <section className="file-view" aria-label="Файл"><p className="repos-quiet">Выберите файл слева.</p></section>}
    {making !== undefined && <Dialog title="Новый файл" onClose={() => make(undefined)} onSubmit={() => { if (valid) { open(name, true); make(undefined) } }} actions={<>
      <Button variant="text" onClick={() => make(undefined)}>Отмена</Button><Button variant="primary" type="submit" disabled={!valid}>Создать</Button></>}>
      <label className="repo-field"><span>Путь в репозитории</span>
        <Field value={making} maxLength={1024} placeholder="src/Refund.java" spellCheck={false} autoFocus onChange={event => make(event.target.value)} /></label>
      {name !== '' && !valid && !name.endsWith('/') && <p className="repos-quiet">Путь без «..», обратной косой черты и пустых частей.</p>}
    </Dialog>}
  </div>
}
