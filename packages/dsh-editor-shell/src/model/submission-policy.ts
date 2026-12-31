import type { PendingSubmission } from '../dsh-compat.ts'
import { isImeEvent } from '../ui/ime.ts'
import { authorRequestText } from './turn-context.ts'

export const CONVERSATION_SETTINGS_NAMESPACE = 'ui-conversation'

export type BusyEnterBehavior = 'queue' | 'steer'
export type ComposerSubmitGesture = 'enter' | 'accelerated'
export type SubmitMode = 'queue' | 'steer'

export const DEFAULT_BUSY_ENTER_BEHAVIOR: BusyEnterBehavior = 'queue'

/** Decode `ui-conversation.busyEnter` with safe fallback to `'queue'`. */
export function decodeBusyEnterBehavior(value: unknown): BusyEnterBehavior {
  const busyEnter = (value as { busyEnter?: unknown } | null | undefined)?.busyEnter
  return busyEnter === 'steer' ? 'steer' : DEFAULT_BUSY_ENTER_BEHAVIOR
}

/**
 * Resolve the submission delivery mode for a composer gesture.
 *
 * Aligns with upstream `@deepseek-ai/dsh-client-ui-conversation` while keeping
 * Chinese IME composition strictly protected: when `isComposing` is true, returns
 * `null` so no submission occurs. Outside running state, delivery is always
 * `'queue'`. While running, plain Enter / Send button uses `busyEnter` and
 * Cmd/Ctrl+Enter (`'accelerated'`) flips to the opposite mode.
 */
export function resolveSubmitMode(
  busyEnter: BusyEnterBehavior,
  running: boolean,
  gesture: ComposerSubmitGesture,
  isComposing = false,
): SubmitMode | null {
  if (isComposing) return null
  if (!running) return 'queue'
  if (gesture === 'enter') return busyEnter
  return busyEnter === 'queue' ? 'steer' : 'queue'
}

export type ComposerKeyEventLike = {
  key: string
  shiftKey?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  repeat?: boolean
  isComposing?: boolean
  keyCode?: number
}

/**
 * Map a composer textarea keydown event to a submit gesture, or `null` if it
 * must not submit (including IME composition, Shift+Enter newlines, Alt/mixed
 * modifier chords, and key repeats).
 */
export function composerSubmitGesture(input: ComposerKeyEventLike): ComposerSubmitGesture | null {
  if (input.key !== 'Enter') return null
  if (isImeEvent(input)) return null
  if (input.shiftKey || input.altKey || input.repeat) return null
  if (input.ctrlKey && input.metaKey) return null
  if (input.ctrlKey || input.metaKey) return 'accelerated'
  return 'enter'
}

export type DurableQueueItem = {
  readonly id: string
  readonly placement: 'queued' | 'steering'
  readonly text: string
  /** True only when all content blocks are plain text (safe for inline edit). */
  readonly editable: boolean
  readonly rpcId?: string
  /** Original wire text when it wraps the request in an editor envelope; edits rebuild from it. */
  readonly wire?: string
}

export type ParsedInboxQueue = {
  readonly durableQueued: readonly DurableQueueItem[]
  readonly durableSteering: readonly DurableQueueItem[]
  readonly pendingEchoes: readonly PendingSubmission[]
}

/** Extract display text and plain-text editability from wire inbox message content. */
export function extractQueueText(content: unknown): { text: string; editable: boolean } {
  if (!Array.isArray(content) || content.length === 0) return { text: '', editable: false }
  const parts: string[] = []
  let allText = true
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      allText = false
      continue
    }
    const record = block as { type?: unknown; text?: unknown }
    if (record.type === 'text' && typeof record.text === 'string') {
      parts.push(record.text)
    } else {
      allText = false
      if (typeof record.text === 'string' && record.text) parts.push(record.text)
    }
  }
  return { text: parts.join('\n'), editable: allText && parts.length > 0 }
}

function parseInboxList(
  rawList: unknown,
  placement: 'queued' | 'steering',
  inChatRpcIds: ReadonlySet<string>,
): DurableQueueItem[] {
  if (!Array.isArray(rawList)) return []
  const items: DurableQueueItem[] = []
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as {
      id?: unknown
      content?: unknown
      source?: { kind?: unknown; rpcId?: unknown }
    }
    if (typeof record.id !== 'string' || !record.id) continue
    const rpcId = record.source?.kind === 'user' && typeof record.source.rpcId === 'string'
      ? record.source.rpcId
      : undefined
    if (rpcId && inChatRpcIds.has(rpcId)) continue
    const { text: wire, editable } = extractQueueText(record.content)
    const text = authorRequestText(wire)
    items.push({
      id: record.id,
      placement,
      text,
      editable,
      ...(text === wire ? {} : { wire }),
      ...(rpcId ? { rpcId } : {}),
    })
  }
  return items
}

/**
 * Reconcile the Host's durable `inbox` projection (`next-turn` / `next-step`)
 * with local `pendingSubmissions` echoes so admitted messages are shown once
 * with their durable `itemId` for native queue actions.
 */
export function parseInboxQueue(
  rawInbox: unknown,
  pendingSubmissions: readonly PendingSubmission[],
): ParsedInboxQueue {
  const inChatRpcIds = new Set(
    pendingSubmissions
      .filter((item) => item.placement === 'transcript')
      .map((item) => item.requestId),
  )
  const record = rawInbox && typeof rawInbox === 'object'
    ? rawInbox as { 'next-turn'?: unknown; 'next-step'?: unknown }
    : undefined
  const durableQueued = parseInboxList(record?.['next-turn'], 'queued', inChatRpcIds)
  const durableSteering = parseInboxList(record?.['next-step'], 'steering', inChatRpcIds)
  const admittedRpcIds = new Set<string>()
  for (const item of durableQueued) if (item.rpcId) admittedRpcIds.add(item.rpcId)
  for (const item of durableSteering) if (item.rpcId) admittedRpcIds.add(item.rpcId)
  const pendingEchoes = pendingSubmissions
    .filter((item) => (item.placement === 'queued' || item.placement === 'steering') && !admittedRpcIds.has(item.requestId))
    .map((item) => {
      const text = authorRequestText(item.text)
      return text === item.text ? item : { ...item, text }
    })
  return { durableQueued, durableSteering, pendingEchoes }
}
