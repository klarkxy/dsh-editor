import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { parseProjectContextEnvelope } from '../contracts/context.ts'
import { parseWritingChangeReceipt, WRITING_CHANGE_TOOL_NAME, type WritingChangeReceipt } from '../writing/change-contracts.ts'

export { BOT_INIT_SENTINEL }

export type BotHistoryRow = {
  seq: number
  role: 'user' | 'assistant' | 'tool'
  text: string
  time: number
  writingChange?: WritingChangeReceipt
}

/** Shared CJK-aware estimator used by the handoff pipeline and tail budgets. */
export function estimateTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0
    if ((cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0xA4CF) || (cp >= 0xAC00 && cp <= 0xD7A3)
      || (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFF00 && cp <= 0xFF60) || (cp >= 0x20000)) cjk++
    else other++
  }
  return cjk + Math.ceil(other / 4)
}

export type SessionEventLike = {
  seq: number
  type: string
  data: unknown
  time?: number
  surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number }
}

function eventTime(event: SessionEventLike): number {
  const raw = (event as { time?: unknown }).time ?? (event as { at?: unknown }).at
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
}

function textBlocks(data: unknown): string {
  if (!data || typeof data !== 'object') return ''
  const content = (data as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block === 'object' && (block as { type?: string }).type === 'text')
    .map((block) => String((block as { text?: string }).text ?? ''))
    .join('')
}

export function transcriptMatchIndex(text: string, query: string): number {
  return text.toLowerCase().indexOf(query.toLowerCase())
}

/** Read original append events even when shadowed by compaction. Replacements
 *  (including legacy context retirement) are model projections, not new turns. */
export function transcriptRows(events: readonly SessionEventLike[]): BotHistoryRow[] {
  const rows: BotHistoryRow[] = []
  for (const event of events) {
    if (event.surfaceOp && event.surfaceOp !== 'append') continue
    if (event.type === 'user/message') {
      // DSH also uses the user role for reminders and plugin context. Trust
      // provenance so an author can quote reminder or handoff markup verbatim.
      const data = event.data as { source?: { kind?: string } } | undefined
      if (data?.source?.kind !== 'user') continue
      const raw = textBlocks(data)
      const text = raw.trimStart().startsWith('{') ? parseProjectContextEnvelope(raw)?.user_request ?? raw : raw
      if (!text || text.startsWith(BOT_INIT_SENTINEL)) continue
      rows.push({ seq: event.seq, role: 'user', text, time: eventTime(event) })
    } else if (event.type === 'assistant/message') {
      const data = event.data as { message?: unknown; toolCalls?: unknown[] } | undefined
      if (!data || (Array.isArray(data.toolCalls) && data.toolCalls.length > 0)) continue
      const text = textBlocks(data.message ?? data)
      if (!text) continue
      rows.push({ seq: event.seq, role: 'assistant', text, time: eventTime(event) })
    }
  }
  return rows
}

function writingChangeFromEvent(event: SessionEventLike, calls: Map<string, string>): WritingChangeReceipt | undefined {
  const data = event.data
  if (!data || typeof data !== 'object') return undefined
  const record = data as Record<string, unknown>
  const message = record.message as { toolCallId?: string; isError?: boolean } | undefined
  if (message) {
    if (message.isError || !message.toolCallId || calls.get(message.toolCallId) !== WRITING_CHANGE_TOOL_NAME) return undefined
    return parseWritingChangeReceipt(textBlocks(message))
  }
  const name = typeof record['name'] === 'string' ? record['name']
    : typeof record['toolName'] === 'string' ? record['toolName']
      : (record['call'] && typeof record['call'] === 'object' && typeof (record['call'] as { name?: unknown }).name === 'string'
        ? (record['call'] as { name: string }).name : undefined)
  if (name !== undefined && name !== WRITING_CHANGE_TOOL_NAME) return undefined
  const text = typeof record['content'] === 'string' ? record['content'] : textBlocks(data)
  return parseWritingChangeReceipt(text)
}

/** Author-facing history: transcript rows plus verified writing_change receipts.
 *  Handoff/recall keep using transcriptRows so summaries stay text-only. */
export function transcriptDisplayRows(events: readonly SessionEventLike[]): BotHistoryRow[] {
  const rows = transcriptRows(events)
  const extras: BotHistoryRow[] = []
  const calls = new Map<string, string>()
  for (const event of events) {
    if (event.type === 'tool/call') {
      const call = event.data as { callId?: string; name?: string } | undefined
      if (call?.callId && call.name) calls.set(call.callId, call.name)
      continue
    }
    if (event.type !== 'tool/result' && event.type !== 'tool-result') continue
    if (event.surfaceOp && event.surfaceOp !== 'append') continue
    const receipt = writingChangeFromEvent(event, calls)
    if (!receipt) continue
    extras.push({ seq: event.seq, role: 'tool', text: receipt.summary, time: eventTime(event), writingChange: receipt })
  }
  if (extras.length === 0) return rows
  return [...rows, ...extras].sort((a, b) => a.seq - b.seq)
}

/** Whole exchanges: an author message and everything until the next author message, newest first. */
export function transcriptExchanges(rows: readonly BotHistoryRow[]): BotHistoryRow[][] {
  const exchanges: BotHistoryRow[][] = []
  let current: BotHistoryRow[] = []
  for (const row of rows) {
    if (row.role === 'user' && current.length) {
      exchanges.unshift(current)
      current = []
    }
    current.push(row)
  }
  if (current.length) exchanges.unshift(current)
  return exchanges
}

export function formatExchangeRows(rows: readonly BotHistoryRow[]): string {
  return rows.map((row) => `${row.role === 'user' ? '作者' : '搭档'}：${row.text}`).join('\n\n')
}
