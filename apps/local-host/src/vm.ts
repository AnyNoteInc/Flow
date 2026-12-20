import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalResources } from '@flow/shared';

/** A pinned VM image for one architecture: Lima downloads it and checks the digest. */
export interface PinnedImage { location: string; digest: string }
export interface VmSpec {
  resources: LocalResources;
  images: { aarch64: PinnedImage; x86_64: PinnedImage };
  /** Guest ports forwarded to 127.0.0.1 on the host; every other guest port stays inside. */
  ports: { guest: number; host: number }[];
  /** Shell scripts run as root on every boot, in order (the container stack, the secrets tmpfs). */
  provision: string[];
}
export type VmState = 'absent' | 'running' | 'stopped' | 'broken';
export interface VmDriver {
  state(): Promise<VmState>;
  /** Creates the instance from the spec; the data disk is created once and survives recreation. */
  create(spec: VmSpec): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Removes the instance (its system disk). The data disk stays unless `data` is set. */
  remove(options?: { data?: boolean }): Promise<void>;
  /** Changes CPUs and memory of a stopped instance; the data disk only grows. */
  resize(resources: LocalResources): Promise<void>;
  /** Runs a command in the guest as root; input goes to its stdin and is never an argument. */
  exec(command: string[], input?: string): Promise<{ code: number; stdout: string }>;
  /** Copy-on-write snapshot of the data disk before an update, and its restore. */
  backup(): Promise<void>;
  restore(): Promise<void>;
  dropBackup(): Promise<void>;
}

export const instanceName = 'flow-local';
const dataDisk = 'flow-data';

type Run = (args: string[], input?: string) => Promise<{ code: number; stdout: string }>;

function runner(limactl: string, home: string): Run {
  return (args, input) => new Promise((resolve, reject) => {
    // LIMA_HOME keeps every Lima file inside ~/.flow/state/vm; nothing reads ~/.lima.
    const child = spawn(limactl, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { LIMA_HOME: home, HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'dumb' },
    });
    const out: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', code => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8') }));
    child.stdin.end(input ?? '');
  });
}

/** Lima reads YAML; JSON is a subset of it, so the instance file is written as JSON. */
export function limaConfig(spec: VmSpec) {
  const { cpus, memoryGiB } = spec.resources;
  return {
    vmType: 'vz',
    cpus, memory: memoryGiB + 'GiB',
    // The system disk is disposable: updates recreate it. Data lives on the separate disk.
    disk: '12GiB',
    images: [
      { location: spec.images.aarch64.location, arch: 'aarch64', digest: spec.images.aarch64.digest },
      { location: spec.images.x86_64.location, arch: 'x86_64', digest: spec.images.x86_64.digest },
    ],
    additionalDisks: [{ name: dataDisk, format: true, fsType: 'ext4' }],
    // No host folders are shared with the guest: the VM reaches the host only over the network.
    mounts: [],
    mountType: 'virtiofs',
    containerd: { system: true, user: false },
    ssh: { localPort: 0, loadDotSSHPubKeys: false, forwardAgent: false, forwardX11: false },
    hostResolver: { enabled: true },
    portForwards: [
      ...spec.ports.map(port => ({ guestPort: port.guest, hostIP: '127.0.0.1', hostPort: port.host })),
      { guestPortRange: [1, 65535], ignore: true },
    ],
    provision: spec.provision.map(script => ({ mode: 'system', script })),
  };
}

export function limaDriver(options: { limactl: string; home: string }): VmDriver {
  const run = runner(options.limactl, options.home);
  const must = async (args: string[], what: string, input?: string) => {
    const result = await run(args, input);
    if (result.code !== 0) throw new Error('Lima ' + what + ' failed');
    return result;
  };
  const diskFile = join(options.home, '_disks', dataDisk, 'datadisk');
  const backupFile = join(options.home, 'backup', 'datadisk');
  const exists = (path: string) => stat(path).then(() => true, () => false);
  return {
    async state() {
      const listed = await run(['list', '--json']);
      if (listed.code !== 0) return 'broken';
      for (const line of listed.stdout.split('\n').filter(Boolean)) {
        const item = JSON.parse(line) as { name?: string; status?: string };
        if (item.name !== instanceName) continue;
        if (item.status === 'Running') return 'running';
        if (item.status === 'Stopped') return 'stopped';
        return 'broken';
      }
      return 'absent';
    },
    async create(spec) {
      await mkdir(options.home, { recursive: true, mode: 0o700 });
      if (!(await exists(diskFile))) await must(['disk', 'create', dataDisk, '--size', spec.resources.diskGiB + 'GiB', '--format', 'raw'], 'disk create');
      const file = join(options.home, instanceName + '.json.yaml');
      await writeFile(file, JSON.stringify(limaConfig(spec), null, 2), { mode: 0o600 });
      try {
        await must(['create', '--tty=false', '--name', instanceName, file], 'create');
      } finally {
        await rm(file, { force: true });
      }
    },
    async start() { await must(['start', '--tty=false', instanceName], 'start'); },
    async stop() { await must(['stop', instanceName], 'stop'); },
    async remove(removeOptions) {
      const current = await this.state();
      if (current !== 'absent') await must(['delete', '--force', instanceName], 'delete');
      if (removeOptions?.data && (await exists(diskFile))) await must(['disk', 'delete', '--force', dataDisk], 'disk delete');
    },
    async resize(resources) {
      await must(['edit', '--tty=false', '--set', `.cpus = ${resources.cpus} | .memory = "${resources.memoryGiB}GiB"`, instanceName], 'edit');
      await must(['disk', 'resize', dataDisk, '--size', resources.diskGiB + 'GiB'], 'disk resize');
    },
    async exec(command, input) {
      return run(['shell', '--workdir', '/', instanceName, '--', 'sudo', ...command], input);
    },
    async backup() {
      await mkdir(join(options.home, 'backup'), { recursive: true, mode: 0o700 });
      await rm(backupFile, { force: true });
      // On APFS this is a clone: instant and without a second copy of the data.
      await copyFile(diskFile, backupFile, constants.COPYFILE_FICLONE);
    },
    async restore() {
      await copyFile(backupFile, diskFile, constants.COPYFILE_FICLONE);
    },
    async dropBackup() { await rm(backupFile, { force: true }); },
  };
}
