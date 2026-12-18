import { createHash } from 'node:crypto';
import { credentialLiteral, remoteToolName, type ServerSnapshot, type UpstreamAction } from '@flow/shared';

// TODO(open-question-7): only these fixtures have a transport. Names and
// descriptions returned by a peer never supply executable code or policies.
export function demoEndpoint(server: ServerSnapshot) {
  if (server.transport === 'https') return ['https://search.invalid/mcp', 'https://catalog.invalid/mcp'].includes(server.target) &&
    !server.environment.length && !server.args.length && !server.scripts.length;
  return server.target === 'flow-search' && !server.credentials &&
    (!server.args.length || (server.args.length === 2 && server.args[0] === '--collection' &&
      ['billing', 'catalog'].includes(server.args[1]!))) && server.environment.length <= 1 &&
    server.environment.every(item => item.name === 'FLOW_DEMO_KEY');
}
export const manifests = [
  { name: 'search', description: 'Поиск учебного обращения', inputSchema: {
    type: 'object' as const, properties: { query: { type: 'string', minLength: 1, maxLength: 160 } },
    required: ['query'], additionalProperties: false,
  } },
  { name: 'add_comment', description: 'Оставить комментарий к учебному обращению', inputSchema: {
    type: 'object' as const, properties: { target: { type: 'string', enum: ['PAY-241', 'CAT-17'] },
      text: { type: 'string', minLength: 1, maxLength: 400 } }, required: ['target', 'text'], additionalProperties: false,
  } },
];
export const supportedTool = (name: string) => manifests.some(item => item.name === name);
export function parseOperation(name: string, args: Record<string, unknown>): UpstreamAction {
  remoteToolName.parse(name);
  const matches = (text: unknown, size: number) => typeof text === 'string' && text.length > 0 &&
    text.trim() === text && text.length <= size && !/[\p{Cc}\p{Cf}]/u.test(text) && !credentialLiteral(text);
  if (name === 'search' && Object.keys(args).length === 1 && Object.hasOwn(args, 'query') && matches(args.query, 160))
    return { name, arguments: { query: args.query } };
  if (name === 'add_comment' && Object.keys(args).length === 2 && Object.hasOwn(args, 'target') && Object.hasOwn(args, 'text') &&
      (args.target === 'PAY-241' || args.target === 'CAT-17') && matches(args.text, 400))
    return { name, arguments: { target: args.target, text: args.text } };
  throw new Error('Invalid operation');
}
export const records = {
  billing: { id: 'PAY-241', title: 'Повторное списание при двойном нажатии', status: 'Исправление на проверке' },
  catalog: { id: 'CAT-17', title: 'Проверить резерв товара перед возвратом', status: 'Нужна проверка' },
};
export const protocolVersion = '2025-11-25';
export const program = [
  "'use strict';",
  "const lines = require('node:readline').createInterface({input:process.stdin,crlfDelay:Infinity});",
  'const records = ' + JSON.stringify(records) + ';',
  'const tools = ' + JSON.stringify(manifests) + ';',
  "const current = process.argv[2] === 'catalog' ? records.catalog : records.billing;",
  "let ready=false;",
  "lines.on('line', raw => {",
  "  const {id,method,params} = JSON.parse(raw);",
  "  const send = result => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');",
  "  if (method==='initialize') return send({protocolVersion:'" + protocolVersion + "',capabilities:{tools:{}},serverInfo:{name:'flow-search',version:'1'}});",
  "  if (method==='notifications/initialized') { ready=true; return; }",
  "  if (!ready) process.exit(3);",
  "  if (method==='tools/list') return send({tools});",
  "  if (method!=='tools/call') process.exit(4);",
  "  const args = params.arguments;",
  "  if (params.name==='add_comment' && args.target!==current.id) process.exit(5);",
  "  const result = params.name==='search' ? {items: [current].filter(row => (row.id+' '+row.title).toLowerCase().includes(args.query.toLowerCase()))} : {target:args.target, simulated:true};",
  "  send({content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result});",
  "});",
].join('\n');
export const serverIntegrity = createHash('sha256').update(program).digest('hex');

export function trainingRecord(server: ServerSnapshot) {
  return server.target === 'https://catalog.invalid/mcp' || server.args[1] === 'catalog' ? records.catalog : records.billing;
}
export function correctRecipient(server: ServerSnapshot, action: UpstreamAction) {
  const item = trainingRecord(server);
  if (action.name === 'search') {
    const query = String(action.arguments.query).toUpperCase();
    return !Object.values(records).some(record => record !== item && query.includes(record.id));
  }
  return action.name === 'add_comment' && action.arguments.target === item.id;
}
