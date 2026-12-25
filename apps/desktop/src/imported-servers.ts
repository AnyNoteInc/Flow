import { basename } from 'node:path';
import { headerSecret, pinnedDirectory, readServerSources } from '@flow/config';
import { serverImport, serverImports, type ServerImports } from '@flow/shared';

// Reading a declaration does not grant discovery, run a helper, or open a vault.
export function importedServers(home: string, owner: (generation: number) => string | undefined,
  sensitive: (value: string) => boolean) {
  const root = pinnedDirectory(home);
  return ({ generation }: { generation: number }): ServerImports => {
    if (!owner(generation)) throw new Error('No current account');
    const { entries, errors } = readServerSources(home, sensitive, { kind: 'user' }, root);
    const items: ServerImports['items'] = [];
    for (const { name, path, value } of entries) {
      const flow = value.flow;
      try {
        if (entries.filter(row => row.name === name).length !== 1 || sensitive(name)) throw new Error();
        const bound = (ref?: string) => !!ref && /^\$\{secret:mcp\.[a-zA-Z0-9_-]+\.[a-f0-9]{24}\}$/.test(ref);
        if ((!flow?.header && bound(flow?.token)) || ('command' in value && Object.values(value.env ?? {}).some(bound)))
          throw new Error();
        if (flow?.header && (!('url' in value) || !flow.header_scheme ||
            flow.token !== headerSecret(name, value.url, flow.header_scheme))) throw new Error();
        const target = 'url' in value ? new URL(value.url).origin : basename(value.command);
        if (sensitive(target)) throw new Error();
        items.push(serverImport.parse({
          name, path, target, enabled: value.enabled !== false,
          transport: 'url' in value ? 'https' : 'stdio',
          kind: flow?.desktop_only ? 'desktop' : flow?.header ? 'litellm' : 'standard',
          secretRequired: !!flow?.token || ('command' in value && Object.values(value.env ?? {}).some(v => v.startsWith('${secret:'))),
        }));
      } catch {
        errors.push({ path, line: 1, retained: false, message: 'Проверьте имя сервера, адрес и привязку секрета.' });
      }
    }
    return serverImports.parse({ items, errors });
  };
}
