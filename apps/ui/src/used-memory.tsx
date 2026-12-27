import { useEffect, useState } from 'react'
import type { IndexedMemory } from '@flow/shared'
import { areaName, useMemoryAreas } from './memory-data'
import { useOwnerGeneration } from './owner'

export function UsedMemory({ run }: { run: string }) {
  const generation = useOwnerGeneration()
  const { areas } = useMemoryAreas(generation)
  const [data, set] = useState<{ generation: number; items: IndexedMemory[] }>()
  useEffect(() => {
    const api = window.flow
    if (!api || generation === undefined) return
    const session = generation
    let serial = 0
    function refresh() {
      const request = ++serial
      void api!.memory.used({ generation: session, run }).then(items => {
        if (serial === request) set({ generation: session, items })
      }, () => { if (request === serial) set(undefined) })
    }
    const changes = [api.on('memory.changed', refresh), api.on('settings.accessChanged', refresh)]
    refresh()
    return () => { serial++; changes.forEach(stop => stop()) }
  }, [generation, run])
  if (!data || data.generation !== generation || !data.items.length) return null
  return <details className="decision-draft">
    <summary>Заметки из памяти · {data.items.length}</summary>
    {data.items.map(({ entry }) => <p key={entry.id}>
      <a href={'#/memory?id=' + entry.id}>{areaName(entry.scope, areas?.state === 'ready' ? areas.areas : undefined)}</a> — {entry.text}
    </p>)}
  </details>
}
