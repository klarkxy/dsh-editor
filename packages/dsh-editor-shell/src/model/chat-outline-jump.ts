export type OutlineJumpDecision = 'idle' | 'wait' | 'load' | 'done' | 'fail'

export function historyWindowFingerprint(nodes: readonly { seq?: number }[]): string {
  const first = nodes[0]?.seq
  const last = nodes[nodes.length - 1]?.seq
  return `${nodes.length}:${first ?? ''}:${last ?? ''}`
}

/**
 * Decide the next outline-jump step. Pagination failure or a finished load
 * that did not move the history window must stop; do not retry the same page.
 */
export function decideOutlineJump(input: {
  pendingSeq: number | null
  targetFound: boolean
  hasMore: boolean
  loadingOlder: boolean
  loadFailed: boolean
  historyUnchangedAfterLoad: boolean
}): OutlineJumpDecision {
  if (input.pendingSeq === null) return 'idle'
  if (input.targetFound) return 'done'
  if (input.loadFailed || input.historyUnchangedAfterLoad) return 'fail'
  if (!input.hasMore) return 'fail'
  if (input.loadingOlder) return 'wait'
  return 'load'
}
