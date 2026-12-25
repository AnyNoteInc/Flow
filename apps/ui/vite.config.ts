import { readFile } from 'node:fs/promises'
import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  build: { assetsInlineLimit: 0 },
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
        'Roboto': '../../packages/design-system/node_modules/@fontsource-variable/roboto/LICENSE',
        'JetBrains Mono': '../../packages/design-system/node_modules/@fontsource-variable/jetbrains-mono/LICENSE',
      }
      const notices = await Promise.all(Object.entries(resources).map(async ([name, path]) =>
        name + '\n' + await readFile(new URL(path, import.meta.url), 'utf8')))
      this.emitFile({ type: 'asset', fileName: 'fonts-and-icons.txt', source: notices.join('\n\n') })
    },
  }],
})
