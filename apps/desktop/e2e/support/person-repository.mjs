import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { until } from './workflow.mjs';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Анна', GIT_AUTHOR_EMAIL: 'a@example.invalid',
  GIT_COMMITTER_NAME: 'Анна', GIT_COMMITTER_EMAIL: 'a@example.invalid' };
export const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
/** Everything in a folder, by name, size and time: the person's repository must stay as it was. */
export async function snapshot(path) {
  const rows = [];
  for (const name of await readdir(path, { recursive: true })) {
    const info = await stat(join(path, name));
    rows.push(`${name} ${info.isFile() ? info.size + ' ' + info.mtimeMs : 'dir'}`);
  }
  return rows.sort();
}

/**
 * `code/shop` with a server of its own: a merged branch, one that only the server has, one the server has no more, a
 * commit that was not sent and two changes without a commit.
 */
export async function personRepository(base) {
  const code = join(base, 'code'), shop = join(code, 'shop'), server = join(base, 'server.git');
  await mkdir(shop, { recursive: true });
  git(shop, 'init', '-q', '-b', 'main');
  git(shop, 'config', 'user.name', 'Анна');
  git(shop, 'config', 'user.email', 'a@example.invalid');
  let minutes = 60;
  async function commit(subject, files, author = 'Анна') {
    for (const [name, text] of Object.entries(files)) await writeFile(join(shop, name), text);
    git(shop, 'add', '.');
    dated(author, 'commit', '-q', '-m', subject);
  }
  // Commits a minute apart: their order does not hang on the clock of a fast computer.
  function dated(author, ...args) {
    const date = new Date(Date.now() - minutes-- * 60_000).toISOString();
    execFileSync('git', args, { cwd: shop, env: { ...env, GIT_AUTHOR_NAME: author, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  }
  await commit('Начало', { 'package.json': JSON.stringify({ scripts: { build: 'tsc', test: 'vitest' } }) + '\n', 'total.ts': 'export const total = 1;\n',
    'README.md': '# Магазин\n\n<img src="logo.png">\n\nСчитает **итог** заказа.\n' });
  git(shop, 'checkout', '-q', '-b', 'fix/tax');
  await commit('Учесть налог', { 'tax.ts': 'export const tax = 0.2;\n' }, 'Борис');
  git(shop, 'checkout', '-q', 'main');
  await commit('Описать запуск', { 'run.md': 'npm start\n' });
  dated('Анна', 'merge', '-q', '--no-ff', '-m', 'Влить налог', 'fix/tax');
  git(shop, 'tag', 'v1');
  git(base, 'init', '-q', '--bare', server);
  git(shop, 'remote', 'add', 'origin', 'file://' + server);
  git(shop, 'push', '-q', '-u', 'origin', 'main');
  git(shop, 'checkout', '-q', '-b', 'release');
  await commit('Выпуск', { 'version.txt': '1.0\n' });
  git(shop, 'push', '-q', '-u', 'origin', 'release');
  git(shop, 'checkout', '-q', 'main');
  git(shop, 'branch', '-q', '-D', 'release');
  git(shop, 'branch', '-q', 'old');
  git(shop, 'push', '-q', '-u', 'origin', 'old');
  git(server, 'branch', '-q', '-D', 'old');
  git(shop, 'fetch', '-q', '--prune');
  await commit('Проверить итог', { 'total.test.ts': 'expect(total).toBe(1);\n' });
  await writeFile(join(shop, 'total.ts'), 'export const total = 2;\n');
  await writeFile(join(shop, 'Заметка.txt'), 'Спросить про скидку\n');
  git(shop, 'status');
  return { code, shop, server };
}

const detailOf = page => page.getByRole('region', { name: 'Сведения' });
const tabOf = (page, name) => detailOf(page).getByRole('tab', { name, exact: true });

/** Adds the folder and opens its repository in the tree. */
export async function openRepository(desktop, page, code, name) {
  await desktop.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, code);
  await page.getByRole('link', { name: 'Репозитории', exact: true }).click();
  await page.getByRole('button', { name: 'Добавить папку' }).click();
  await page.getByRole('tree', { name: 'Репозитории и папки' }).getByRole('treeitem', { name, exact: true }).click();
  await tabOf(page, 'Обзор').waitFor();
}

/** S8-12: everything a person reads of `personRepository`, tab by tab. */
export async function readRepository(page, shot = async () => {}) {
  const detail = detailOf(page), tab = name => tabOf(page, name).click();
  // The state of the folder in one line.
  await detail.getByText('main · 2 изменения · впереди на 1', { exact: true }).waitFor();

  const numbers = detail.getByRole('region', { name: 'Статистика' });
  await numbers.locator('div', { hasText: /^Коммиты5$/ }).waitFor();
  await numbers.locator('div', { hasText: /^Авторы2$/ }).waitFor();
  await numbers.getByRole('list', { name: 'Языки' }).getByText('TypeScript').waitFor();
  await detail.getByRole('img', { name: /^Коммитов за год: 6\. Больше всего за неделю: \d/ }).waitFor();
  await detail.getByRole('region', { name: 'Авторы', exact: true }).getByText('4 коммита').waitFor();
  const readme = detail.getByRole('region', { name: 'README' });
  await readme.getByRole('heading', { name: 'Магазин' }).waitFor();
  assert.equal(await readme.innerText().then(text => text.includes('img')), false);
  const changes = detail.getByRole('region', { name: 'Изменения без коммита' });
  await changes.getByRole('button', { name: /^Заметка\.txt · Новый/ }).waitFor();
  await changes.getByRole('button', { name: /^total\.ts · Изменён/ }).click();
  await changes.locator('[data-kind=removed]', { hasText: 'total = 1' }).waitFor();
  await changes.locator('[data-kind=added]', { hasText: 'total = 2' }).waitFor();
  await shot('repository-overview');

  // The code as it lies on disk, then as a branch has it: the same file, and what stands above it says which one.
  await tab('Код');
  const files = detail.getByRole('tree', { name: 'Файлы' }), source = detail.getByRole('combobox', { name: 'Что показать' });
  await files.getByRole('treeitem', { name: 'total.ts', exact: true }).click();
  const text = detail.getByRole('textbox', { name: 'Текст файла total.ts' });
  await text.getByText('total = 2').waitFor();
  await detail.getByText('Сейчас на ветке main', { exact: true }).waitFor();
  await source.click();
  await page.getByRole('combobox', { name: 'Найти ветку' }).fill('release');
  await page.getByRole('option', { name: /origin\/release/ }).click();
  await text.getByText('total = 1').waitFor();
  await detail.getByText(/^Коммит [0-9a-f]{8} · /).waitFor();
  assert.equal(await source.innerText(), 'origin/release');
  await files.getByRole('treeitem', { name: 'version.txt' }).waitFor();
  assert.equal(await files.getByRole('treeitem', { name: 'Заметка.txt' }).count(), 0);
  await detail.getByRole('searchbox', { name: 'Найти файл' }).fill('tax');
  await detail.getByRole('list', { name: 'Найденные файлы' }).getByRole('button', { name: 'tax.ts' }).click();
  await detail.getByRole('textbox', { name: 'Текст файла tax.ts' }).getByText('tax = 0.2').waitFor();
  await shot('repository-code');

  // The graph: children first, branches and tags on their commits, the merge with its two parents.
  await tab('История');
  const log = detail.getByRole('list', { name: 'Коммиты' });
  await log.waitFor();
  // Rows draw their text a moment after they come (content-visibility): read what they hold, not what is drawn.
  const subjects = () => log.locator('.commit-subject > span:last-child').allTextContents();
  assert.deepEqual(await subjects(), ['Проверить итог', 'Выпуск', 'Влить налог', 'Описать запуск', 'Учесть налог', 'Начало']);
  const merge = log.getByRole('listitem').filter({ hasText: 'Влить налог' });
  assert.equal(await merge.locator('circle[data-merge]').count(), 1);
  assert.deepEqual((await merge.locator('.commit-label').allTextContents()).sort(), ['old', 'origin/main', 'v1']);
  await shot('repository-history');
  await merge.getByRole('button').focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  const commit = detail.getByRole('article', { name: 'Коммит' });
  await commit.getByRole('heading', { name: 'Влить налог' }).waitFor();
  assert.equal(await commit.getByRole('button', { name: /^Предыдущий коммит/ }).count(), 2);
  await commit.getByRole('button', { name: /^tax\.ts · Новый/ }).click();
  await commit.locator('[data-kind=added]', { hasText: 'tax = 0.2' }).waitFor();
  await shot('repository-commit');
  await commit.getByRole('button', { name: 'К истории' }).click();
  // The keyboard is back where the person left the list.
  await until(page, () => document.activeElement?.closest('.commit-list li')?.textContent.includes('Влить налог'));

  // Every branch the repository has, found by a part of its name.
  await tab('Ветки');
  const row = name => detail.locator('.branch-row').filter({ has: page.locator('code').getByText(name, { exact: true }) });
  await row('main').getByText('сейчас в папке').waitFor();
  await row('main').getByText('не отправлено: 1').waitFor();
  await row('old').getByText('на сервере удалена').waitFor();
  await row('fix/tax').getByText('Борис').waitFor();
  await detail.getByRole('region', { name: 'Только на сервере' }).getByText('origin/release').waitFor();
  assert.equal(await row('origin/main').count(), 0, 'A branch of the server that a local one follows is shown twice');
  await detail.getByText(/^Сведения о сервере на момент вашего последнего git fetch/).waitFor();
  await shot('repository-branches');
  await detail.getByRole('searchbox', { name: 'Найти ветку' }).fill('tax');
  await row('main').waitFor({ state: 'detached' });
  assert.equal(await detail.locator('.branch-row').count(), 1);
  await row('fix/tax').getByRole('button', { name: 'История ветки fix/tax' }).click();
  await until(page, () => document.querySelectorAll('.commit-list li').length === 2);
  assert.deepEqual(await subjects(), ['Учесть налог', 'Начало']);
  await tab('Обзор');
}

/** From a file of the person's folder to the same file in Flow's copy of its branch: «Изменить», a name, the text. */
export async function editInCopy(page, branch) {
  const detail = detailOf(page);
  await tabOf(page, 'Код').click();
  await detail.getByRole('combobox', { name: 'Что показать' }).click();
  await page.getByRole('option', { name: /^Папка на диске/ }).click();
  await detail.getByRole('tree', { name: 'Файлы' }).getByRole('treeitem', { name: 'total.ts', exact: true }).click();
  await detail.getByRole('button', { name: 'Изменить', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Работать в ветке' });
  await dialog.getByText('В вашей папке без коммита 2 файла. В копию они не попадут.').waitFor();
  assert.equal(await dialog.getByRole('combobox', { name: 'От какой ветки' }).innerText(), 'main');
  // The window opens on the only thing to type.
  await page.keyboard.type(branch);
  await page.keyboard.press('Enter');
  const text = detail.getByRole('textbox', { name: 'Текст файла total.ts' });
  await detail.getByText('Копия в «Потоке»: ваша папка не меняется').waitFor();
  assert.equal(await detail.getByRole('combobox', { name: 'Что показать' }).innerText(), branch);
  // The change that has no commit stayed in the person's folder, and the screen says so.
  await text.getByText('total = 1').waitFor();
  await detail.getByText('В вашей папке без коммита 2 файла: в этой копии их изменений нет.').waitFor();
  await text.click();
  await page.keyboard.press('Meta+End');
  await page.keyboard.type('export const half = total / 2;\n');
  await page.keyboard.press('Meta+s');
  await detail.getByText('Сохранено в копии ветки.').waitFor();
}

/** S8-12: saved commands and a shell in the open copy of a branch. They last through other tabs, sections and a new chat. */
export async function runInCopy(page, copy, shot = async () => {}) {
  const detail = detailOf(page), tab = name => tabOf(page, name).click();
  const printed = text => page.waitForFunction(value => document.querySelector('.terminal-screen pre')?.textContent?.includes(value), text);
  await tab('Параметры');
  // Filled in from the files of the repository: nothing runs before the person has saved it.
  await detail.getByText('Поля заполнены по файлам репозитория', { exact: false }).waitFor();
  assert.equal(await detail.getByRole('combobox', { name: 'Проверка: тесты' }).inputValue(), 'npm run test');
  await detail.getByRole('combobox', { name: 'Подготовка: зависимости и настройки' }).fill('');
  await detail.getByRole('combobox', { name: 'Сборка' }).fill('NPM_TOKEN=abcdef123 npm i');
  await detail.getByRole('button', { name: 'Сохранить команды' }).click();
  await detail.getByRole('alert').filter({ hasText: 'в команде есть токен или пароль' }).waitFor();
  await detail.getByRole('combobox', { name: 'Сборка' }).fill('pwd; echo $((6 * 7))-собрано');
  await detail.getByRole('combobox', { name: 'Проверка: тесты' }).fill('exit 3');
  await detail.getByRole('button', { name: 'Сохранить команды' }).click();
  await detail.getByText('Команды сохранены.', { exact: false }).waitFor();
  await shot('repository-options');

  await tab('Терминал');
  assert.equal(await detail.getByRole('button', { name: 'Подготовить' }).count(), 0);
  await detail.getByRole('button', { name: 'Собрать' }).click();
  await printed('42-собрано');
  await printed(copy);
  await detail.getByText('Команда завершилась с кодом 0.').waitFor();
  await detail.getByRole('button', { name: 'Проверить' }).click();
  await detail.getByText('Команда завершилась с кодом 3.').waitFor();
  await detail.getByRole('button', { name: 'Новый терминал' }).click();
  await printed('$ ');
  await page.keyboard.type('echo привет-$((20 + 1))');
  await page.keyboard.press('Enter');
  await printed('привет-21');
  await shot('repository-terminal');

  // Another tab, another section and a new chat: the repository, its tab and the shell are as they were.
  await tab('История');
  await tab('Терминал');
  await printed('привет-21');
  const { generation } = await page.evaluate(() => window.flow.chat.state('main'));
  await page.evaluate(() => window.flow.chat.new());
  await until(page, async before => (await window.flow.chat.state('main')).generation !== before, generation);
  await page.getByRole('link', { name: 'Журналы', exact: true }).click();
  await page.getByRole('heading', { name: 'Журналы', level: 1 }).waitFor();
  await page.getByRole('link', { name: 'Репозитории', exact: true }).click();
  await printed('привет-21');
  assert.equal(await tabOf(page, 'Терминал').getAttribute('aria-selected'), 'true');
  await page.getByRole('textbox', { name: 'Ввод в терминал' }).focus();
  await page.keyboard.type('echo снова-$((30 + 3))');
  await page.keyboard.press('Enter');
  await printed('снова-33');
  await detail.getByRole('button', { name: 'Закрыть терминал 3' }).click();
}

/** A branch only the server has goes on under its own name in a copy: a new file, a commit, and the copy goes away when asked. */
export async function continueBranch(page) {
  const detail = detailOf(page);
  await tabOf(page, 'Ветки').click();
  await detail.getByRole('button', { name: 'Работать в ветке origin/release' }).click();
  const dialog = page.getByRole('dialog', { name: 'Работать в ветке' });
  assert.equal(await dialog.getByRole('combobox', { name: 'От какой ветки' }).innerText(), 'origin/release');
  await dialog.getByRole('button', { name: 'Продолжить эту' }).click();
  await dialog.getByRole('button', { name: 'Начать' }).click();
  const copy = detail.getByRole('region', { name: 'Только на сервере' }).getByRole('region', { name: 'Копия release' });
  await copy.getByRole('button', { name: 'Код', exact: true }).click();
  await detail.getByRole('treeitem', { name: 'version.txt', exact: true }).waitFor();
  await detail.getByRole('button', { name: 'Новый файл' }).click();
  await page.getByRole('dialog', { name: 'Новый файл' }).getByRole('textbox', { name: 'Путь в репозитории' }).fill('notes/release.md');
  await page.keyboard.press('Enter');
  await detail.getByRole('textbox', { name: 'Текст файла notes/release.md' }).click();
  await page.keyboard.type('Выпустить в среду');
  await page.keyboard.press('Meta+s');
  await detail.getByText('Сохранено в копии ветки.').waitFor();
  await detail.getByRole('treeitem', { name: 'release.md', exact: true }).waitFor();
  await tabOf(page, 'Ветки').click();
  await copy.getByRole('button', { name: /^notes\/release\.md · Новый/ }).waitFor();
  await copy.getByRole('textbox', { name: 'Сообщение коммита' }).fill('Записать день выпуска');
  await copy.getByRole('button', { name: 'Сделать коммит' }).click();
  await copy.getByText('Копия в «Потоке» · 1 коммит', { exact: true }).waitFor();
  await copy.locator('.copy-command').waitFor();
  await copy.getByRole('button', { name: 'Ещё о копии release' }).click();
  await page.getByRole('menuitem', { name: 'Удалить копию' }).click();
  await page.getByRole('dialog', { name: 'Удалить копию release?' }).getByRole('button', { name: 'Удалить', exact: true }).click();
  await copy.waitFor({ state: 'detached' });
}

/** Each tab fits the smallest window, where the list and the repository take turns. */
export async function fitsNarrow(page, name, shot = async () => {}) {
  const size = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await page.setViewportSize({ width: 860, height: 600 });
  const tree = page.getByRole('tree', { name: 'Репозитории и папки' });
  assert.equal(await tree.isVisible(), false);
  for (const tab of ['Обзор', 'Код', 'Ветки', 'История', 'Терминал', 'Параметры']) {
    await tabOf(page, tab).click();
    await page.getByRole('tabpanel').waitFor();
    assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth + 1), tab + ' is wider than the window');
    await shot('repository-narrow-' + tab);
  }
  await page.getByRole('button', { name: 'К списку репозиториев' }).click();
  await tree.getByRole('treeitem', { name, exact: true }).click();
  await tabOf(page, 'Параметры').waitFor();
  assert.equal(await tabOf(page, 'Параметры').getAttribute('aria-selected'), 'true');
  await page.setViewportSize(size);
}

/** A file already changed is changed again in another program: back in the window the person sees it, with nothing pressed. */
export async function showsReturned(page, edit) {
  const detail = detailOf(page);
  await tabOf(page, 'Код').click();
  await detail.getByRole('combobox', { name: 'Что показать' }).click();
  await page.getByRole('option', { name: /^Папка на диске/ }).click();
  await detail.getByRole('tree', { name: 'Файлы' }).getByRole('treeitem', { name: 'total.ts', exact: true }).click();
  const text = detail.getByRole('textbox', { name: 'Текст файла total.ts' });
  await text.getByText('total = 2').waitFor();
  await edit();
  // The screen reads anew at most once in five seconds.
  for (let tries = 0; tries < 20 && !await text.getByText('total = 3').isVisible(); tries++) {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(500);
  }
  await text.getByText('total = 3').waitFor();
}
