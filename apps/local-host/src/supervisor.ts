import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  imageMirror, localResources, type AgentServiceState, type ImageMirror, type LocalResources, type LocalServerState, type LocalServerStatus,
} from '@flow/shared';
import type { SecretStore } from './secrets.js';
import type { VmDriver, VmSpec } from './vm.js';

export interface Logger {
  log(level: 'info' | 'warn' | 'error', event: string, message: string, context?: { source?: string; data?: Record<string, unknown> }): void;
}
type Problem = NonNullable<LocalServerStatus['problem']>;
export class LocalError extends Error {
  constructor(readonly problem: Problem, message: string) { super(message); }
}

const pinnedImage = z.strictObject({ location: z.string().max(1024), digest: z.string().regex(/^sha(?:256|512):[0-9a-f]{64,128}$/) });
const appliedSpec = z.strictObject({ aarch64: pinnedImage, x86_64: pinnedImage });
/** What flow-local remembers between restarts, in ~/.flow/state/local/state.json. No secrets. */
const savedState = z.strictObject({
  enabled: z.boolean(), resources: localResources, mirror: imageMirror.optional(),
  /** The pins the running instance was created from, so an update can roll back to them. */
  pins: z.string().max(128).nullable(), images: appliedSpec.nullable(),
});
type Saved = z.infer<typeof savedState>;

export interface SupervisorOptions {
  driver: VmDriver;
  secrets: SecretStore;
  /** state.json of the service. */
  stateFile: string;
  /** The current pins: an id of the versions in versions.json, and the spec they produce. */
  pins: string;
  spec(resources: LocalResources, mirror: ImageMirror | undefined): VmSpec;
  /** Puts the secrets into the guest's tmpfs; called after every start. */
  pushSecrets(driver: VmDriver, secrets: SecretStore): Promise<void>;
  /** Whether the core in the VM answers its health check. */
  probe(): Promise<boolean>;
  /** The API address of the core, forwarded to the host's loopback. */
  server: string;
  agent(): AgentServiceState;
  logger: Logger;
  now?: () => number;
  /** Health checks every tickMs; a gap three times longer means the Mac slept. */
  tickMs?: number;
  restartGapMs?: number;
  maxFailures?: number;
  /** How long a fresh start may take to become healthy. */
  startTimeoutMs?: number;
  wait?: (ms: number) => Promise<void>;
}

export function createSupervisor(options: SupervisorOptions) {
  const now = options.now ?? Date.now;
  const tickMs = options.tickMs ?? 15_000;
  const restartGapMs = options.restartGapMs ?? 60_000;
  const maxFailures = options.maxFailures ?? 3;
  const startTimeoutMs = options.startTimeoutMs ?? 300_000;
  const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const { driver, logger } = options;
  const log = (level: 'info' | 'warn' | 'error', event: string, message: string, data?: Record<string, unknown>) =>
    logger.log(level, event, message, { source: 'local-host', data });

  let saved: Saved = { enabled: false, resources: { cpus: 2, memoryGiB: 4, diskGiB: 20 }, pins: null, images: null };
  let state: LocalServerState = 'absent';
  let problem: Problem | null = null;
  let failures = 0;
  let checkedAt: string | null = null;
  let lastTick = now();
  let lastRestart = 0;
  let grace = false;
  let timer: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let busy = false;

  /** One operation at a time: enable, disable, resize, restart and update never interleave. */
  function exclusive<T>(job: () => Promise<T>): Promise<T> {
    const next = queue.then(async () => {
      busy = true;
      try { return await job(); } finally { busy = false; }
    });
    queue = next.catch(() => undefined);
    return next;
  }

  async function save() {
    await mkdir(dirname(options.stateFile), { recursive: true, mode: 0o700 });
    const temporary = options.stateFile + '.tmp';
    await writeFile(temporary, JSON.stringify(savedState.parse(saved), null, 2), { mode: 0o600 });
    await rename(temporary, options.stateFile);
  }

  async function healthy(timeoutMs: number) {
    const until = now() + timeoutMs;
    for (;;) {
      if (await options.probe().catch(() => false)) return true;
      if (now() >= until) return false;
      await wait(2_000);
    }
  }

  function classify(error: unknown): Problem {
    if (error instanceof LocalError) return error.problem;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOSPC') return 'disk';
    return 'health';
  }

  async function bringUp() {
    const spec = options.spec(saved.resources, saved.mirror);
    let current = await driver.state();
    if (current !== 'absent' && saved.pins !== null && saved.pins !== options.pins) {
      await update(spec);
      return;
    }
    if (current === 'broken') {
      // A broken instance is recreated; the data disk survives.
      log('warn', 'local.vm.recreate', 'ВМ локального сервера повреждена, пересоздаю её без потери данных');
      await driver.remove();
      current = 'absent';
    }
    if (current === 'absent') {
      state = 'installing';
      try { await driver.create(spec); } catch (error) { throw new LocalError(classify(error) === 'disk' ? 'disk' : 'download', (error as Error).message); }
      saved = { ...saved, pins: options.pins, images: spec.images };
      await save();
    }
    state = 'starting';
    if ((await driver.state()) !== 'running') await driver.start();
    await options.pushSecrets(driver, options.secrets);
    if (!(await healthy(startTimeoutMs))) throw new LocalError('health', 'The core did not become healthy');
    state = 'running';
    problem = null;
    failures = 0;
    checkedAt = new Date(now()).toISOString();
    log('info', 'local.running', 'Локальный сервер работает');
  }

  async function update(spec: VmSpec) {
    state = 'updating';
    log('info', 'local.update', 'Обновляю локальный сервер', { from: saved.pins, to: options.pins });
    const previous = saved.images;
    await driver.stop().catch(() => undefined);
    await driver.backup();
    try {
      await driver.remove();
      await driver.create(spec);
      await driver.start();
      await options.pushSecrets(driver, options.secrets);
      if (!(await healthy(startTimeoutMs))) throw new LocalError('health', 'The updated core is not healthy');
      saved = { ...saved, pins: options.pins, images: spec.images };
      await save();
      await driver.dropBackup();
      state = 'running';
      problem = null;
      failures = 0;
      checkedAt = new Date(now()).toISOString();
      log('info', 'local.updated', 'Локальный сервер обновлён');
    } catch (error) {
      log('error', 'local.update.failed', 'Обновление не удалось, возвращаю прежнюю версию', { reason: classify(error) });
      await driver.stop().catch(() => undefined);
      await driver.remove().catch(() => undefined);
      await driver.restore();
      if (!previous) throw new LocalError('update', 'Nothing to roll back to');
      await driver.create({ ...spec, images: previous });
      await driver.start();
      await options.pushSecrets(driver, options.secrets);
      await driver.dropBackup();
      if (!(await healthy(startTimeoutMs))) throw new LocalError('update', 'The rollback is not healthy either');
      state = 'running';
      // Running on the previous version: the settings say the update was rolled back.
      problem = 'update';
      checkedAt = new Date(now()).toISOString();
    }
  }

  async function attempt() {
    try {
      await bringUp();
    } catch (error) {
      problem = classify(error);
      state = 'failed';
      log('error', 'local.failed', 'Локальный сервер не запустился', { reason: problem });
      throw error;
    }
  }

  async function tick() {
    const at = now();
    const slept = at - lastTick > tickMs * 3;
    lastTick = at;
    if (slept) {
      // The VM pauses with the Mac. The first check after waking is not counted as a failure.
      grace = true;
      log('info', 'local.wake', 'Мак проснулся, проверяю локальный сервер');
    }
    if (!saved.enabled || busy || (state === 'failed' && problem === 'crashloop')) return;
    if (await options.probe().catch(() => false)) {
      if (state !== 'running') log('info', 'local.running', 'Локальный сервер снова работает');
      state = 'running';
      failures = 0;
      grace = false;
      if (problem !== 'update') problem = null;
      checkedAt = new Date(now()).toISOString();
      return;
    }
    if (grace) { grace = false; return; }
    if (now() - lastRestart < restartGapMs) return;
    failures += 1;
    lastRestart = now();
    if (failures >= maxFailures) {
      state = 'failed';
      problem = 'crashloop';
      log('error', 'local.crashloop', 'Локальный сервер падает снова и снова, перезапуск остановлен', { failures });
      return;
    }
    log('warn', 'local.restart', 'Локальный сервер не отвечает, перезапускаю', { failures });
    await exclusive(async () => {
      await driver.stop().catch(() => undefined);
      await attempt().catch(() => undefined);
    });
  }

  return {
    /** Reads state.json and brings the server up if it was enabled. */
    async start() {
      try {
        saved = savedState.parse(JSON.parse(await readFile(options.stateFile, 'utf8')));
      } catch {
        saved = { ...saved, enabled: false };
      }
      state = (await driver.state()) === 'absent' ? 'absent' : 'stopped';
      timer = setInterval(() => void tick().catch(() => undefined), tickMs);
      timer.unref();
      if (saved.enabled) await exclusive(attempt).catch(() => undefined);
    },
    status(): LocalServerStatus {
      return {
        state, resources: saved.resources, server: state === 'running' ? options.server : null,
        agent: options.agent(), failures, problem: state === 'failed' && !problem ? 'health' : problem, checkedAt,
      };
    },
    enable(resources: LocalResources, mirror: ImageMirror | undefined) {
      return exclusive(async () => {
        saved = { ...saved, enabled: true, resources, mirror };
        failures = 0;
        problem = null;
        await save();
        await attempt();
      });
    },
    disable(erase: boolean) {
      return exclusive(async () => {
        saved = { ...saved, enabled: false };
        await save();
        state = 'stopping';
        if ((await driver.state()) === 'running') await driver.stop();
        if (erase) {
          await driver.remove({ data: true });
          await options.secrets.clear();
          await driver.dropBackup();
          await rm(options.stateFile, { force: true });
          saved = { ...saved, pins: null, images: null };
          state = 'absent';
        } else {
          state = 'stopped';
        }
        problem = null;
        failures = 0;
        log('info', 'local.disabled', erase ? 'Локальный сервер удалён вместе с данными' : 'Локальный сервер остановлен');
      });
    },
    resize(resources: LocalResources) {
      return exclusive(async () => {
        if (resources.diskGiB < saved.resources.diskGiB) throw new LocalError('disk', 'The data disk only grows');
        const running = (await driver.state()) === 'running';
        if (running) await driver.stop();
        await driver.resize(resources);
        saved = { ...saved, resources };
        await save();
        if (saved.enabled) await attempt();
      });
    },
    /** Stops the health checks and the VM: the service is going away (logout, removal). */
    async close() {
      if (timer) clearInterval(timer);
      await exclusive(async () => {
        if ((await driver.state()) === 'running') await driver.stop().catch(() => undefined);
      }).catch(() => undefined);
    },
    /** For tests: one health check now. */
    tick,
  };
}
export type Supervisor = ReturnType<typeof createSupervisor>;
