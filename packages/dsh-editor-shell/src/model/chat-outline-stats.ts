import { BOT_INIT_SENTINEL, parseProjectContextEnvelope } from 'dsh-editor-workbench/contracts'
import type { SessionStatsProjection, TurnOutlineEntry } from '../dsh-compat.ts'
import type { Locale } from '../i18n/index.ts'
import { buildNovelIndexPrompt } from '../novel-index.ts'

export type OutlineItemView = {
  readonly turn: number
  readonly seq: number
  readonly prompt: string
  readonly response: string
  readonly loaded: boolean
}

export type OutlineStateView =
  | { readonly status: 'unavailable' }
  | { readonly status: 'empty'; readonly items: readonly [] }
  | { readonly status: 'ready'; readonly items: readonly OutlineItemView[] }

export type StatsSummaryView = {
  readonly turns: number
  readonly steps: number
  readonly tools: number
  readonly totalDurationMs: number
  readonly llmMs: number
  readonly toolMs: number
  readonly avgTtftMs: number | null
  readonly tokensPerSecond: number | null
}

export type StatsStateView =
  | { readonly status: 'unavailable' }
  | { readonly status: 'empty'; readonly stats: StatsSummaryView }
  | { readonly status: 'ready'; readonly stats: StatsSummaryView }

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Object.is(value, -0) ? 0 : value
}

function normalizePreview(text: unknown): string {
  if (typeof text !== 'string') return ''
  return text.replace(/\s+/g, ' ').trim()
}

const ENVELOPE_PREFIX = '{"schema":"dsh-editor.project-context"'
const REQUEST_PREFIX = '{"user_request":"'

/** Best-effort unescape of a JSON string body that the official preview cut short. */
function unescapePartial(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|u[0-9a-fA-F]{0,3}|.)?/g, (_match, body: string | undefined) => {
    if (body === undefined) return ''
    if (body === 'n') return '\n'
    if (body === 't') return '\t'
    if (body === 'r') return '\r'
    if (body === 'b' || body === 'f') return ''
    if (body.startsWith('u')) return body.length === 5 ? String.fromCharCode(Number.parseInt(body.slice(1), 16)) : ''
    return body
  })
}

/**
 * A clipped envelope preview starts with the envelope's own first key and either still
 * shows the schema key or ends in the ellipsis DSH appends when it clips a prompt.
 * Author text that merely looks like JSON is left alone.
 */
function isEnvelopePreview(text: string): boolean {
  if (!text.startsWith(REQUEST_PREFIX) && !text.startsWith(ENVELOPE_PREFIX)) return false
  return text.includes('"schema"') || /…$|\.\.\.$/.test(text)
}

/**
 * Author requests travel inside an editor envelope. The outline shows the request,
 * also when the official projection only kept a truncated prefix of the envelope.
 */
function outlineRequestText(text: string): string {
  const envelope = parseProjectContextEnvelope(text)
  if (envelope) return envelope.user_request
  const body = text.trimStart()
  if (!isEnvelopePreview(body)) return text
  const whole = /"user_request"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(body)
  if (whole) {
    try { return JSON.parse(whole[1]!) as string } catch { return '' }
  }
  const partial = /"user_request"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(body)
  return partial ? unescapePartial(partial[1]!) : ''
}

// DSH turnOutline clips the normalized prompt to 49 characters plus an ellipsis.
const indexPrompt = normalizePreview(buildNovelIndexPrompt())
const indexPreview = `${indexPrompt.slice(0, 49).trimEnd()}…`

/**
 * DSH filters context producers upstream. Only suppress Editor-owned prompts here:
 * the work-init prompt (and truncated prefixes of its sentinel) that `chatRows` hides,
 * and the index prompt the official projection clips.
 */
export function sanitizeOutlinePrompt(text: unknown): string {
  if (typeof text !== 'string') return ''
  const normalized = normalizePreview(outlineRequestText(text))
  if (!normalized || normalized === indexPrompt || normalized === indexPreview) return ''
  if (normalized.startsWith(BOT_INIT_SENTINEL)) return ''
  if (normalized.startsWith('【DSH') && BOT_INIT_SENTINEL.startsWith(normalized)) return ''
  return normalized
}

/** Narrow a raw `turnOutline` projection snapshot, dropping malformed rows. */
export function parseTurnOutline(raw: unknown): TurnOutlineEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const byTurn = new Map<number, TurnOutlineEntry>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (!isNonNegativeInt(record.turn) || !isNonNegativeInt(record.seq)) continue
    byTurn.set(record.turn, {
      turn: record.turn,
      seq: record.seq,
      prompt: sanitizeOutlinePrompt(record.prompt),
      response: normalizePreview(record.response),
    })
  }
  return [...byTurn.values()].sort((left, right) => left.turn - right.turn)
}

/** Narrow a raw `sessionStats` projection snapshot. */
export function parseSessionStats(raw: unknown): SessionStatsProjection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (!isNonNegativeInt(record.turns) || !isNonNegativeInt(record.steps)) return undefined
  const llmMs = nonNegativeNumber(record.llmMs) ?? 0
  const toolMs = nonNegativeNumber(record.toolMs) ?? 0
  const ttftMs = nonNegativeNumber(record.ttftMs) ?? 0
  const ttftSteps = isNonNegativeInt(record.ttftSteps) ? record.ttftSteps : 0
  const decodeMs = nonNegativeNumber(record.decodeMs) ?? 0
  const decodeTokens = nonNegativeNumber(record.decodeTokens) ?? 0
  return {
    turns: record.turns,
    steps: record.steps,
    llmMs,
    toolMs,
    ttftMs,
    ttftSteps,
    decodeMs,
    decodeTokens,
  }
}

/** Build the UI state for the turn outline list from the `turnOutline` projection. */
export function formatOutlineState(
  rawOutline: unknown,
  loadedSeqs?: ReadonlySet<number>,
): OutlineStateView {
  const entries = parseTurnOutline(rawOutline)
  if (entries === undefined) return { status: 'unavailable' }
  if (entries.length === 0) return { status: 'empty', items: [] }
  return {
    status: 'ready',
    items: entries.map((entry) => ({
      turn: entry.turn,
      seq: entry.seq,
      prompt: entry.prompt,
      response: entry.response,
      loaded: loadedSeqs ? loadedSeqs.has(entry.seq) : true,
    })),
  }
}

/** Count visible tool-result rows in the loaded chat window. */
export function countVisibleToolRows(rows: readonly { role: string }[]): number {
  let count = 0
  for (const row of rows) {
    if (row.role === 'tool') count += 1
  }
  return count
}

/** Build the UI state for session statistics from `sessionStats` and visible tool count. */
export function formatStatsState(rawStats: unknown, toolCount = 0): StatsStateView {
  const parsed = parseSessionStats(rawStats)
  if (parsed === undefined) return { status: 'unavailable' }
  const safeToolCount = isNonNegativeInt(toolCount) ? toolCount : 0
  const stats: StatsSummaryView = {
    turns: parsed.turns,
    steps: parsed.steps,
    tools: safeToolCount,
    totalDurationMs: parsed.llmMs + parsed.toolMs,
    llmMs: parsed.llmMs,
    toolMs: parsed.toolMs,
    avgTtftMs: parsed.ttftSteps > 0 ? parsed.ttftMs / parsed.ttftSteps : null,
    tokensPerSecond: parsed.decodeMs > 0 && parsed.decodeTokens > 0
      ? parsed.decodeTokens / (parsed.decodeMs / 1000)
      : null,
  }
  if (stats.turns === 0 && stats.steps === 0 && stats.tools === 0) {
    return { status: 'empty', stats }
  }
  return { status: 'ready', stats }
}

/** Format a millisecond duration cleanly for Chinese or English UI labels. */
export function formatOutlineDuration(ms: number, locale: Locale): string {
  const safe = nonNegativeNumber(ms) ?? 0
  if (safe < 1000) {
    const rounded = Math.round(safe)
    return locale === 'en' ? `${rounded}ms` : `${rounded} 毫秒`
  }
  const seconds = safe / 1000
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10
    const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
    return locale === 'en' ? `${text}s` : `${text} 秒`
  }
  const wholeSeconds = Math.round(seconds)
  const minutes = Math.floor(wholeSeconds / 60)
  if (minutes < 60) {
    const remSeconds = wholeSeconds % 60
    return locale === 'en' ? `${minutes}m ${remSeconds}s` : `${minutes} 分 ${remSeconds} 秒`
  }
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  return locale === 'en' ? `${hours}h ${remMinutes}m` : `${hours} 小时 ${remMinutes} 分`
}

/** Format decode throughput as a compact tokens/sec string. */
export function formatDecodeRate(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return '0'
  if (tps >= 100) return String(Math.round(tps))
  return (Math.round(tps * 10) / 10).toFixed(1)
}

/** Earliest finite `seq` in a transcript window (visible rows or raw nodes). */
export function earliestLoadedSeq(items: readonly { seq?: number }[]): number | undefined {
  let earliest: number | undefined
  for (const item of items) {
    if (typeof item.seq !== 'number' || !Number.isFinite(item.seq)) continue
    if (earliest === undefined || item.seq < earliest) earliest = item.seq
  }
  return earliest
}

export type ResolveRowTurnSeqsOptions = {
  /** Earliest seq in the raw loaded transcript, including hidden nodes. */
  readonly earliestSeq?: number
  /** When false, the history window is complete and every outline turn is treated as loaded. */
  readonly hasMore?: boolean
}

/**
 * Map the first visible row of each turn to its `data-turn-seq` anchor.
 * When `turnOutline` entries exist, each entry anchors the first row whose `seq >= entry.seq`.
 * Otherwise (or for trailing `user:` rows ahead of the projection), `user:` rows anchor on `row.seq`.
 */
export function resolveRowTurnSeqs(
  rows: readonly { id: string; role: string; seq?: number }[],
  outline: readonly TurnOutlineEntry[] | undefined,
  options?: ResolveRowTurnSeqsOptions,
): Map<string, number> {
  const result = new Map<string, number>()
  const sortedOutline = outline?.length
    ? [...outline].sort((left, right) => left.seq - right.seq)
    : undefined
  const assignedOutline = new Set<number>()
  const earliestSeq = options?.earliestSeq !== undefined && Number.isFinite(options.earliestSeq)
    ? options.earliestSeq
    : earliestLoadedSeq(rows)
  const historyComplete = options?.hasMore === false

  for (const row of rows) {
    if (typeof row.seq !== 'number' || !Number.isFinite(row.seq)) continue
    if (sortedOutline) {
      let matched: TurnOutlineEntry | undefined
      let nextEntry: TurnOutlineEntry | undefined
      for (const entry of sortedOutline) {
        if (entry.seq <= row.seq) matched = entry
        else {
          nextEntry = entry
          break
        }
      }
      if (matched) {
        const withinTurn = nextEntry === undefined || row.seq < nextEntry.seq
        const turnStartLoaded = historyComplete || (earliestSeq !== undefined && earliestSeq <= matched.seq)
        if (withinTurn && turnStartLoaded) {
          if (!assignedOutline.has(matched.seq)) {
            assignedOutline.add(matched.seq)
            result.set(row.id, matched.seq)
          } else if (row.id.startsWith('user:')) {
            result.set(row.id, row.seq)
          }
        }
        continue
      }
    }
    if (row.role === 'user' && row.id.startsWith('user:')) {
      result.set(row.id, row.seq)
    }
  }
  return result
}
