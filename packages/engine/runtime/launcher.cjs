'use strict';
// This source runs only in the dedicated Node process. No password or port is passed in argv.
const { createRequire, registerHooks } = require('node:module');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { readFileSync, realpathSync } = require('node:fs');
const { Server } = require('node:http');
const { dirname, join } = require('node:path');
const { pathToFileURL } = require('node:url');

const sha = value => createHash('sha256').update(value).digest('hex');

function createExecutionTransformer() {
  // n8n also serializes the single-use resume token in its flatted execution data.
  // Replace just its string-table entry with a one-way reference at the ORM boundary.
  // No state from a previous process may be used to authorize a resumed execution, unless the core hands the token
  // back: since S7-09 it keeps the token of a browser step sealed in its keychain and returns it after a restart.
  const pending = new Map();
  const transformExecution = (value, write) => {
    if (typeof value !== 'string' || !value.includes('"resumeToken"')) return value;
    const rows = JSON.parse(value);
    if (!Array.isArray(rows)) throw new Error('Unsupported n8n execution storage');
    if (!rows[0] || !Object.hasOwn(rows[0], 'resumeToken') || rows[0].resumeToken === undefined) return value;
    const index = rows[0].resumeToken;
    if (typeof index !== 'string' || !/^[1-9]\d*$/.test(index)) {
      throw new Error('Unsupported n8n execution storage');
    }
    if (Number(index) >= rows.length || !Object.hasOwn(rows, index)) throw new Error('Invalid n8n token index');
    const token = rows[index];
    if (write) {
      if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid n8n resume token');
      const reference = 'flow:' + sha(token);
      rows[index] = reference;
      const safe = JSON.stringify(rows);
      if (safe.includes(token)) throw new Error('Unexpected token copy');
      if (!pending.has(reference) && pending.size >= 16384) pending.delete(pending.keys().next().value);
      pending.set(reference, token);
      return safe;
    }
    rows[index] = pending.get(token) ?? randomBytes(32).toString('hex');
    return JSON.stringify(rows);
  };
  transformExecution.restore = token => {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return false;
    const reference = 'flow:' + sha(token);
    if (!pending.has(reference) && pending.size >= 16384) pending.delete(pending.keys().next().value);
    pending.set(reference, token);
    return true;
  };
  return transformExecution;
}

// Upstream persists the deployment key to config and the API bearer to SQLite.
// Adapt these storage paths in memory and disable discovery of profile extensions.
// Fail closed if a dependency changed.
// Neither auth checks, role scopes, license checks nor JWT validation are changed.
function protectStorage(runtime, existingKey) {
  const sources = new Map();
  const checked = (name, file, digest, changes) => {
    const path = realpathSync(join(dirname(runtime.resolve(name)), file));
    let source = readFileSync(path, 'utf8');
    if (sha(source) !== digest) throw new Error('Unsupported n8n storage implementation');
    for (const [pattern, replacement] of changes) {
      if (source.split(pattern).length !== 2) throw new Error('Unsupported n8n storage format');
      source = source.replace(pattern, () => replacement);
    }
    sources.set(pathToFileURL(path).href, source);
  };
  checked('../dist/index.js', 'load-nodes-and-credentials.js',
    'd7ba9c5599068552e1e4a5452dd6620a217a18650b9fa8a99cc6c18c3e0d26cf', [
      ['const customDirectories = [this.instanceSettings.customExtensionDir];', 'const customDirectories = [];'],
    ]);
  checked('n8n-core', 'instance-settings/instance-settings.js',
    '03a75948c3567ca7eda87121eac818637247300385f7c9049ada4ce081a21009', [
      ['const { encryptionKey, tunnelSubdomain, fsStorageMigrated } = settings;',
        'const { encryptionKey = encryptionKeyFromEnv, tunnelSubdomain, fsStorageMigrated } = settings;'],
      ['JSON.stringify(this.settings, null,', 'JSON.stringify({ ...this.settings, encryptionKey: undefined }, null,'],
    ]);
  // n8n only needs the complete token for the creation response and its own metadata.
  // Random signed API tokens have high entropy. The database stores a one-way lookup value.
  const keys = new Map();
  const remember = value => {
    if (typeof value !== 'string') return value;
    const digest = sha(value);
    if (keys.size < 16) keys.set(digest, value);
    return digest;
  };
  if (existingKey) remember(existingKey);
  Object.defineProperty(globalThis, '__flowStorage', {
    value: Object.freeze({ to: remember, from: digest => keys.get(digest) ?? digest, hash: sha }),
  });
  const transformExecution = createExecutionTransformer();
  restoreTokens = transformExecution.restore;
  Object.defineProperty(globalThis, '__flowExecution', { value: Object.freeze({
    to: value => transformExecution(value, true), from: value => transformExecution(value, false),
  }) });
  checked('@n8n/db', 'entities/execution-data.js',
    'b4cf403ee5bca1884f1d0c2e759ebe93496c56e1b0898a91b0d9333d18521f98', [
      ["(0, typeorm_1.Column)('text'),", "(0, typeorm_1.Column)('text', { transformer: globalThis.__flowExecution }),"],
    ]);
  checked('@n8n/db', 'entities/api-key.js',
    'dd2ef7eb13d2dfc85eea2a6ec120e343aa678dcbaede86dcdbe4313687495d0e', [
      ['(0, typeorm_1.Index)({ unique: true }),\n    (0, typeorm_1.Column)({ type: String })',
        '(0, typeorm_1.Index)({ unique: true }),\n    (0, typeorm_1.Column)({ type: String, transformer: globalThis.__flowStorage })'],
    ]);
  checked('@n8n/db', 'repositories/user.repository.js',
    '9e4521e3b0f693d35afb15e0c040a9e2d041eaad50a643e67076037932722327', [
      [".where('apiKey.apiKey = :apiKey', { apiKey })",
        ".where('apiKey.apiKey = :apiKey', { apiKey: globalThis.__flowStorage.hash(apiKey) })"],
    ]);
  registerHooks({
    load(url, context, next) {
      const source = sources.get(url);
      return source ? { format: 'commonjs', source, shortCircuit: true } : next(url, context);
    },
  });
}

function authorizeLoopback(port, gate, proof) {
  const expected = Buffer.from(gate);
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, ...args) {
    const [request, response] = args;
    if (['request', 'upgrade', 'checkContinue', 'connect'].includes(event) && request.socket?.localPort === port) {
      const supplied = Buffer.from(String(request.headers['x-flow-engine'] ?? ''));
      if (event !== 'request' || request.socket.remoteAddress !== '127.0.0.1' ||
        request.headers.host !== '127.0.0.1:' + port ||
        supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        if (event === 'request') { response.writeHead(403); response.end(); }
        else request.socket.destroy();
        return true;
      }
      // Strip the gate before the webhook node can copy request headers into execution history.
      delete request.headers['x-flow-engine'];
      for (let i = request.rawHeaders.length - 2; i >= 0; i -= 2) {
        if (request.rawHeaders[i].toLowerCase() === 'x-flow-engine') request.rawHeaders.splice(i, 2);
      }
      if (request.url === '/healthz/readiness') response.setHeader('x-flow-proof', proof);
    }
    return emit.call(this, event, ...args);
  };
}

const guardedQueues = new WeakSet();
function resizeQueue(queue, increase) {
  if (!Array.isArray(queue.queue) || typeof queue.resolveNext !== 'function' ||
      !Number.isSafeInteger(queue.capacity) || queue.capacity !== queue.currentCapacity ||
      queue.getAll().size !== queue.queue.length) throw new Error('Invalid queue');
  if (!guardedQueues.has(queue)) {
    const next = queue.resolveNext;
    // capacity = limit - running - waiting. Both dequeue and remove call
    // resolveNext even while running still exceeds a newly lowered limit.
    queue.resolveNext = function () {
      if (this.currentCapacity + this.queue.length > 0) return next.call(this);
    };
    guardedQueues.add(queue);
  }
  const waiting = queue.queue.length;
  queue.capacity += increase;
  const release = Math.min(waiting, Math.max(queue.currentCapacity + waiting, 0));
  for (let i = 0; i < release; i++) queue.resolveNext();
}

// n8n reads the environment once. Resize only the production queue of the
// pinned local service. In-flight executions keep their permits. The Flow
// scheduler applies the same limit to new work and owns admission ordering.
function resizeProduction(runtime, limit) {
  const servicePath = '../dist/concurrency/concurrency-control.service.js';
  const queuePath = '../dist/concurrency/concurrency-queue.js';
  if (sha(readFileSync(runtime.resolve(servicePath))) !== '14a18d001cffe7a7ef8e9d423be94512f44ff1a9a6a38a184978f71bd0b42655' ||
      sha(readFileSync(runtime.resolve(queuePath))) !== 'a806679cec2cb32f5e8362d663a75f1400130a12ef4ba8d2ac3174437dc62b37') {
    throw new Error('Unknown concurrency implementation');
  }
  const { ConcurrencyControlService } = runtime(servicePath);
  const service = runtime('@n8n/di').Container.get(ConcurrencyControlService);
  const queue = service.queues?.get('production');
  const previous = Number(process.env.N8N_CONCURRENCY_PRODUCTION_LIMIT);
  if (!service.isEnabled || !queue || !Number.isSafeInteger(queue.currentCapacity) ||
      service.limits.get('production') !== previous || previous <= 0) throw new Error('Invalid queue');
  resizeQueue(queue, limit - previous);
  service.limits.set('production', limit);
  process.env.N8N_CONCURRENCY_PRODUCTION_LIMIT = String(limit);
  return service.limits.get('production');
}

// Only generated, allowlisted graphs run here. A disposable instance may
// initiate TCP connections solely to its private node bridge, even during boot.
function limitTestSockets(port) {
  const { Socket } = require('node:net');
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!port || options?.host !== '127.0.0.1' || options.path || Number(options.port) !== port) {
      throw new Error('External network unavailable');
    }
    return connect.apply(this, args);
  };
}

let restoreTokens = () => false;

// The production sidecar evaluates this file with node -e. Requiring the
// module in tests must not install process handlers or start the server.
if (module.parent) module.exports = { createExecutionTransformer, resizeQueue };
else {
  process.once('disconnect', () => process.exit(1));
  process.once('message', async ({ cli, version, nodeMajor, encryptionKey, password, apiKey, gate, proof, bridge, isolated, maxSlots }) => {
    try {
      const runtime = createRequire(cli);
      if (process.versions.node.split('.')[0] !== nodeMajor || runtime('../package.json').version !== version) throw new Error('Wrong n8n version');
      if (isolated) limitTestSockets(bridge?.port);
      protectStorage(runtime, apiKey);
      authorizeLoopback(Number(process.env.N8N_PORT), gate, proof);
      if (bridge) Object.defineProperty(globalThis, '__flowBridge', { value: Object.freeze(bridge) });
      process.env.N8N_INSTANCE_OWNER_PASSWORD_HASH = await runtime('bcryptjs').hash(password, 10);
      process.env.N8N_ENCRYPTION_KEY = encryptionKey;
      process.env.N8N_RUNNERS_AUTH_TOKEN = randomBytes(32).toString('hex');
      process.argv = [process.execPath, cli, 'start'];
      runtime(cli);
      process.on('message', command => {
        // S7-09: the tokens of waiting browser steps, from the core's keychain after a restart.
        if (command?.type === 'tokens' && Number.isSafeInteger(command.id) && Array.isArray(command.tokens) && command.tokens.length <= 256) {
          const ok = command.tokens.every(token => restoreTokens(token));
          process.send?.({ type: 'tokens', id: command.id, ok });
          return;
        }
        if (command?.type !== 'slots' || !Number.isSafeInteger(command.id) || !Number.isSafeInteger(maxSlots) ||
            !Number.isSafeInteger(command.slots) || command.slots < 1 || command.slots > maxSlots) return;
        let slots;
        try { slots = resizeProduction(runtime, command.slots); } catch { /* The core reconciles a failed change. */ }
        process.send?.({ type: 'slots', id: command.id, slots, ok: slots === command.slots });
      });
    } catch {
      process.send?.('incompatible');
      process.exitCode = 1;
      process.disconnect();
    }
  });
}
