import type { RunStep } from '@flow/shared'
export function recordedStep<T extends Pick<RunStep, 'nodeId' | 'kind'>>(steps: T[], id: string, versioned: boolean) {
  return steps.findLast(item => versioned ? item.nodeId === id :
    item.kind === id || (id === 'ack' && item.kind === 'dispatch'))
}
