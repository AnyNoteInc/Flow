import { agentHeader, instructions, serverFile, skillHeader, workflowDocument, workflowFile } from '@flow/shared';
import matter from 'gray-matter';
import { parse as parseToml, TomlError } from 'smol-toml';
import { isNode, LineCounter, parseDocument, YAMLParseError } from 'yaml';

class InvalidHeader extends Error {
  constructor(readonly line: number) {
    super('Invalid header');
  }
}

export function parseFile(path: string, content: string) {
  if (path === 'AGENTS.md') return instructions.parse(content);
  if (path.startsWith('mcp/')) return serverFile.parse(parseToml(content));
  if (path.startsWith('workflows/')) {
    const input = JSON.parse(content);
    if (input?.schemaVersion !== undefined || path.endsWith('.draft.json')) {
      const graph = workflowDocument.parse(input);
      if (path.split('/')[1]?.split('.')[0] !== graph.id) throw new Error('Wrong workflow name');
      return graph;
    }
    return workflowFile.parse(input);
  }

  // gray-matter supports executable front matter. Only accept an unlabelled YAML header.
  if (!/^---\r?\n/.test(content) || !/\n---(?:\r?\n|$)/.test(content)) {
    throw new InvalidHeader(1);
  }
  const header = path.startsWith('skills/') ? skillHeader : agentHeader;
  const lineCounter = new LineCounter();
  const file = matter(content, {
    engines: {
      yaml(source: string) {
        const document = parseDocument(source, { lineCounter, logLevel: 'error' });
        if (document.errors.length) throw document.errors[0];
        const result = header.safeParse(document.toJS({ maxAliasCount: 0 }));
        if (result.success) return result.data;
        const field = document.getIn(result.error.issues[0]?.path ?? [], true);
        // gray-matter retains the opening delimiter's newline in the YAML text.
        const offset = isNode(field) && field.range ? field.range[0] : 0;
        throw new InvalidHeader(lineCounter.linePos(offset).line);
      },
    },
  });
  // gray-matter bypasses the YAML engine for empty or comment-only headers.
  return { header: header.parse(file.data), content: instructions.parse(file.content) };
}

// Parser exceptions can contain raw configuration, including credentials.
export function errorLine(error: unknown) {
  if (error instanceof TomlError || error instanceof InvalidHeader) return error.line;
  if (error instanceof YAMLParseError) return error.linePos?.[0]?.line;
  if (error instanceof SyntaxError) {
    const line = /\bline (\d+)/.exec(error.message)?.[1];
    if (line) return Number(line);
  }
}
