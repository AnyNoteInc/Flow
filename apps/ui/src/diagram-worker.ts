import mermaid from 'mermaid'

// S8-02: a diagram of an answer is drawn here, away from the page. The worker has no DOM and no window.flow,
// and the page shows what it returns as a picture, so nothing written in a diagram can run or load anything.
export type DrawRequest = { id: number; code: string; dark: boolean }
export type Drawing = { svg: string; width: number; height: number }
export type DrawReply = { id: number } & (Drawing | { error: string })

const scope = self as unknown as { onmessage: ((event: MessageEvent<DrawRequest>) => void) | null; postMessage(reply: DrawReply): void }

scope.onmessage = event => {
  const { id, code, dark } = event.data
  void (async (): Promise<DrawReply> => {
    try {
      const { svg, width, height } = await mermaid.render('diagram-' + id, code, { config: { theme: dark ? 'dark' : 'default' } })
      return { id, svg, width, height }
    } catch (error) {
      return { id, error: error instanceof Error ? error.message.split('\n', 1)[0]!.slice(0, 240) : '' }
    }
  })().then(reply => scope.postMessage(reply))
}
