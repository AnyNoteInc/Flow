import { join } from 'node:path';
import { createMailbox } from './mailbox.mjs';
import { demonstrate } from './demo.mjs';

if (process.argv.length !== 2) throw new Error('Доступен только встроенный учебный ящик.');
const box = createMailbox(true);
const { second, version } = await demonstrate(box);
console.log(`n8n ${version} · тестовая почта · Codex replay · решения смоделированы`);
console.log(`Писем в корзине — ${second.after.trash.length}, во входящих — ${second.after.inbox.length}.`);
console.log(join(box.home, 'report.md'));
