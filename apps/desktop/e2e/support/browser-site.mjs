import { createServer } from 'node:http';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { connectSteps, summaryGraph } from '@flow/shared';

export const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
export const close = server => new Promise(resolve => server.close(() => resolve()));

/**
 * A training journal on this computer: a sign-in on the page itself, then a form to record the summary. A record
 * without the session of the sign-in is refused and kept in `refused`, not in `posts`.
 */
export function journal() {
  const posts = [], refused = [];
  const page = (title, body) => '<!doctype html><meta charset="utf-8"><title>' + title + '</title><body>' + body;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const send = (status, html, headers = {}) => { response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }); response.end(html); };
    const signed = /(?:^|;\s*)sid=1(?:;|$)/.test(request.headers.cookie ?? '');
    if (request.method === 'POST') {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const fields = Object.fromEntries(new URLSearchParams(body));
        if (url.pathname === '/journal' && !signed) {
          refused.push({ path: url.pathname, fields });
          return send(403, page('Нужен вход', '<h1>Нужен вход</h1>'));
        }
        posts.push({ path: url.pathname, fields });
        if (url.pathname === '/signin') send(303, '', { location: '/journal', 'set-cookie': 'sid=1; Path=/; HttpOnly; Max-Age=86400' });
        else send(200, page('Записано', '<h1>Записано</h1>'));
      });
      return;
    }
    if (url.pathname === '/journal' && !signed) return send(200, page('Вход', `<form method="post" action="/signin">
      <label>Логин <input name="user"></label><label>Пароль <input type="password" name="password"></label><button>Войти</button></form>`));
    if (url.pathname === '/journal') return send(200, page('Журнал', `<h1>Учебный журнал</h1>
      <form method="post" action="/journal"><label>Сводка <textarea name="summary"></textarea></label><button>Записать</button></form>`));
    send(404, page('Нет страницы', ''));
  });
  return { server, posts, refused };
}

/** The morning summary with a step that records it in the journal, signing in as `signin` says. */
export function journalGraph(origin, id, signin) {
  const base = summaryGraph(id, 'billing-api', 'billing');
  const step = { id: 'journal', name: 'Журнал', type: 'browser', position: [500, 0],
    parameters: { url: origin + '/journal', task: 'Запиши сводку в учебный журнал.', signin } };
  const nodes = [base.nodes[0], base.nodes[1], step, { ...base.nodes[2], position: [750, 0] }];
  return { ...base, nodes, connections: connectSteps(nodes) };
}

/** The first file of the profile that holds this text, as bytes: a password is in none of them. */
export async function leaked(home, text) {
  for (const name of await readdir(home, { recursive: true })) {
    const path = join(home, name);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile() || info.size > 64 * 1024 * 1024) continue;
    if ((await readFile(path)).includes(text)) return name;
  }
  return undefined;
}

/** Runs a script in the first page of the built-in browser on this origin, as the person's own hand would. */
export const inPage = (app, origin, script) => app.evaluate(async ({ webContents }, { origin, script }) => {
  const contents = webContents.getAllWebContents().find(item => item.getURL().startsWith(origin));
  if (!contents) throw new Error('No page');
  return contents.executeJavaScript(script, true);
}, { origin, script });
