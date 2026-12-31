import type { ComponentType, ReactNode } from 'react'
import type { ShellMessageCard, ShellMessageCardPayload, ShellMessageCardRegistry } from '../seats.ts'

/** Tool names whose results @klarkxy/dsh-deep-view draws as cards in its own chat. */
export const DEEP_VIEW_TOOL_NAMES = ['show_view', 'ask_view', 'show_canvas', 'show_widget'] as const

/** The `meta.owner` values deep-view persists on each card tool result. */
export const DEEP_VIEW_OWNERS: Record<(typeof DEEP_VIEW_TOOL_NAMES)[number], readonly string[]> = {
  show_view: ['dsh-deep-view'],
  ask_view: ['dsh-deep-view'],
  show_canvas: ['deep-view/canvas'],
  show_widget: ['deep-view/widget'],
}

const PRESENTATION_OWNERS = new Set(['dsh-deep-view', 'deep-view/canvas', 'deep-view/widget'])

/** CardProps subset the editor passes to `dshDeepView.Card` (plugin client.tsx). */
export type DeepViewCardProps = {
  sessionId: string
  callId: string
  presentation?: unknown
  title?: unknown
  view?: unknown
  failed?: boolean
  answer?: unknown
}

/** `ctx.dshDeepView` service provided by the deep-view client plugin. */
export type DeepViewCardsService = {
  Card: ComponentType<DeepViewCardProps>
  store?: unknown
}

/** Card props derived from one message-card payload. */
export type DeepViewCardModel = {
  presentation?: unknown
  title?: unknown
  view?: unknown
  failed?: boolean
  answer?: unknown
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function parseRunningArgs(argsRaw: string | undefined): { title?: unknown; view?: unknown } | undefined {
  if (typeof argsRaw !== 'string' || argsRaw.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(argsRaw)
  } catch {
    return undefined
  }
  const args = record(parsed)
  return args ? { title: args.title, view: args.view } : undefined
}

/**
 * Map one tool row to Card props:
 * - pending running call: `title` / `view` parsed from `argsRaw`;
 * - settled result: `presentation` = node `meta` for a recognized owner, with
 *   the committed answer (`meta.answer`, else the following user message's);
 * - error or unrecognized meta: `failed: true`.
 */
export function deepViewCardModel(payload: ShellMessageCardPayload): DeepViewCardModel | undefined {
  if (payload.pending) {
    const args = parseRunningArgs(payload.argsRaw)
    if (!args || (args.title === undefined && args.view === undefined)) return undefined
    return { title: args.title, view: args.view }
  }
  const meta = record(payload.meta)
  if (payload.isError !== true && meta && typeof meta.owner === 'string' && PRESENTATION_OWNERS.has(meta.owner)) {
    const answer = record(meta.answer) ?? record(payload.answer)
    return { presentation: payload.meta, ...(answer ? { answer } : {}) }
  }
  return { failed: true }
}

export function deepViewMessageCards(service: DeepViewCardsService): ShellMessageCard[] {
  const Card = service.Card
  const render = (payload: ShellMessageCardPayload): ReactNode | null => {
    if (!payload.callId) return null
    const model = deepViewCardModel(payload)
    if (!model) return null
    return <Card sessionId={payload.context.sessionId} callId={payload.callId} {...model} />
  }
  return DEEP_VIEW_TOOL_NAMES.map((toolName) => ({
    toolName,
    owners: DEEP_VIEW_OWNERS[toolName],
    render,
  }))
}

/** Register one card per deep-view tool; returns the disposer. */
export function registerDeepViewMessageCards(registry: ShellMessageCardRegistry, service: DeepViewCardsService): () => void {
  const disposers = deepViewMessageCards(service).map((card) => registry.register(card))
  return () => {
    for (const dispose of disposers) dispose()
  }
}
