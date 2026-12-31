import type { ChatRow } from '../adapter.ts'
import type { ShellMessageCard, ShellMessageCardRegistry } from '../seats.ts'
import { t } from '../i18n/index.ts'

/** Presentation owner recorded on a tool result (`meta.owner`), when present. */
export function messageOwner(meta: unknown): string | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const owner = (meta as { owner?: unknown }).owner
  return typeof owner === 'string' ? owner : undefined
}

/**
 * Registered card for this row: by tool name first; history rows that lost
 * `node.call` fall back to the result's `meta.owner`.
 */
export function messageCardFor(row: ChatRow, cards?: ShellMessageCardRegistry): ShellMessageCard | undefined {
  if (!cards) return undefined
  const byTool = row.toolName ? cards.get(row.toolName) : undefined
  if (byTool) return byTool
  const owner = messageOwner(row.meta)
  return owner ? cards.getByOwner(owner) : undefined
}

export function isChatStepRow(row: ChatRow, cards?: ShellMessageCardRegistry) {
  if (row.writingChange) return false
  if (messageCardFor(row, cards)) return false
  if (row.role === 'thinking') return true
  return row.role === 'tool' && Boolean(row.error || row.content)
}

export function clusterChatRows(rows: readonly ChatRow[], cards?: ShellMessageCardRegistry) {
  const blocks: Array<{ kind: 'item'; row: ChatRow } | { kind: 'steps'; rows: ChatRow[] }> = []
  for (const row of rows) {
    if (!isChatStepRow(row, cards)) {
      blocks.push({ kind: 'item', row })
      continue
    }
    const last = blocks.at(-1)
    if (last?.kind === 'steps') last.rows.push(row)
    else blocks.push({ kind: 'steps', rows: [row] })
  }
  return blocks
}

/** DSH compact transcript: first line when settled, last line while streaming. */
export function stepPreview(text: string, running = false): string {
  const visible = text.replaceAll('**', '').trim()
  if (!visible) return ''
  if (running) {
    const newline = visible.lastIndexOf('\n')
    return (newline === -1 ? visible : visible.slice(newline + 1)).trim()
  }
  const newline = visible.indexOf('\n')
  return (newline === -1 ? visible : visible.slice(0, newline)).trim()
}

/** Same rule as DSH `TurnProcessNodeView`: tools take the label, else the thought label. */
export function turnProcessLabel(input: { tools: number; running?: boolean }): string {
  if (input.running && input.tools === 0) return t('chat.thinking')
  if (input.tools === 1) return t('chat.turnToolOne', { count: 1 })
  if (input.tools > 1) return t('chat.turnTools', { count: input.tools })
  return t('chat.turnThought')
}

export function toolStepTitle(row: ChatRow): string {
  return row.text || row.detail || row.toolName || ''
}

/** Keep thinking, tool use, and errors; details stay inside each row. */
export function processDetailRows(rows: readonly ChatRow[]): ChatRow[] {
  return rows.filter((row) => row.role === 'thinking' || row.role === 'tool')
}
