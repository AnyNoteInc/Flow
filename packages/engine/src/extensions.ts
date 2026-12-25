import { lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export const extensionFiles = ['FlowAgent.node.js', 'FlowApproval.node.js', 'FlowBrowser.node.js', 'FlowMessage.node.js', 'FlowStep.node.js', 'FlowWait.node.js', 'FlowWorktree.node.js', 'package.json'];
export async function validateExtensions(folder: string) {
  if (!isAbsolute(folder) || folder.includes(';') || !(await lstat(folder)).isDirectory()) {
    throw new Error('Invalid extension folder');
  }
  // n8n loads constructors before applying its node allowlist. Do not let it
  // scan stale files, nested packages, credential classes or external links.
  const entries = await readdir(folder);
  if (entries.length !== extensionFiles.length) throw new Error('Unexpected extension files');
  for (const file of entries) {
    const info = await lstat(join(folder, file));
    if (!extensionFiles.includes(file) || !info.isFile() || info.nlink !== 1 ||
        info.size > 4 * 1024 * 1024 || info.size < 1) throw new Error('Untrusted extension file');
  }
  if (await readFile(join(folder, 'package.json'), 'utf8') !== '{"type":"commonjs"}') throw new Error('Invalid node manifest');
}
