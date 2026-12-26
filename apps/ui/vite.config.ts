/// <reference types="vitest/config" />
import { readFile } from 'node:fs/promises'
import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  build: { assetsInlineLimit: 0 },
  // S8-02: the diagram worker loads each kind of diagram when it is first drawn.
  worker: { format: 'es' },
  // S8-14: Vitest empties imported styles; `styles.test.ts` reads their text.
  test: { css: { include: [/\?raw$/] } },
  plugins: [{
    name: 'flow-ui-licenses',
    async generateBundle() {
      const resources = {
        'Material Symbols Rounded — Google': 'node_modules/@material-symbols/svg-400/LICENSE',
        'React Flow and @xyflow/system': 'node_modules/@xyflow/react/LICENSE',
        'Base UI': '../../packages/design-system/node_modules/@base-ui/react/LICENSE',
        // S7-11: the file editor. The same MIT terms of Marijn Haverbeke cover the packages it brings along:
        // @codemirror/language, @lezer/*, style-mod, w3c-keyname, crelt and @marijn/find-cluster-break.
        'CodeMirror 6': 'node_modules/@codemirror/view/LICENSE',
        // S8-02: Markdown and diagrams of answers. unified, micromark, mdast, hast and vfile come with them on the same MIT terms.
        'react-markdown': 'node_modules/react-markdown/license',
        'remark-gfm': 'node_modules/remark-gfm/license',
        'Mermaid': 'node_modules/mermaid/LICENSE',
        'Mermaid — third-party notices': 'node_modules/mermaid/THIRD_PARTY_NOTICES',
        'Roboto': '../../packages/design-system/node_modules/@fontsource-variable/roboto/LICENSE',
        'JetBrains Mono': '../../packages/design-system/node_modules/@fontsource-variable/jetbrains-mono/LICENSE',
      }
      const notices = await Promise.all(Object.entries(resources).map(async ([name, path]) =>
        name + '\n' + await readFile(new URL(path, import.meta.url), 'utf8')))
      this.emitFile({ type: 'asset', fileName: 'fonts-and-icons.txt', source: notices.join('\n\n') })
    },
  }],
})
