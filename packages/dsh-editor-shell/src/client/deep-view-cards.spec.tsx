import type { ReactElement } from 'react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { createMessageCardRegistry } from '../seats.ts'
import type { ShellMessageCardContext, ShellMessageCardPayload } from '../seats.ts'
import {
  DEEP_VIEW_OWNERS,
  DEEP_VIEW_TOOL_NAMES,
  deepViewCardModel,
  deepViewMessageCards,
  registerDeepViewMessageCards,
  type DeepViewCardProps,
  type DeepViewCardsService,
} from './deep-view-cards.tsx'

const context: ShellMessageCardContext = {
  sessionId: 'session-1',
  locale: 'zh',
  onApplied: () => {},
  refresh: () => {},
  note: () => {},
}

function payload(extra: Partial<ShellMessageCardPayload> = {}): ShellMessageCardPayload {
  return { result: undefined, context, ...extra }
}

function fakeService() {
  const Card = (props: DeepViewCardProps) => createElement('div', { 'data-card': props.callId })
  return { service: { Card } as DeepViewCardsService, Card }
}

describe('deepViewCardModel', () => {
  it('maps a pending call to title/view parsed from argsRaw', () => {
    const view = { type: 'chart', data: [1, 2] }
    const model = deepViewCardModel(payload({ pending: true, argsRaw: JSON.stringify({ title: '报告', view }) }))
    expect(model).toEqual({ title: '报告', view })
    expect(deepViewCardModel(payload({ pending: true, argsRaw: '{"title":"只有标题"}' }))).toEqual({ title: '只有标题', view: undefined })
    expect(deepViewCardModel(payload({ pending: true, argsRaw: '{"view":{"type":"table"}}' }))).toEqual({ title: undefined, view: { type: 'table' } })
  })

  it('declines a pending call without parseable title or view', () => {
    expect(deepViewCardModel(payload({ pending: true }))).toBeUndefined()
    expect(deepViewCardModel(payload({ pending: true, argsRaw: 'not json' }))).toBeUndefined()
    expect(deepViewCardModel(payload({ pending: true, argsRaw: '{}' }))).toBeUndefined()
    expect(deepViewCardModel(payload({ pending: true, argsRaw: 'null' }))).toBeUndefined()
  })

  it('maps a settled recognized presentation meta and its meta.answer', () => {
    const meta = { owner: 'dsh-deep-view', version: 1, viewId: 'v1', awaitReply: true }
    const answer = { id: 'v1', action: 'submit', values: { choice: 'a' } }
    expect(deepViewCardModel(payload({ meta }))).toEqual({ presentation: meta })
    expect(deepViewCardModel(payload({ meta: { ...meta, answer } }))).toEqual({ presentation: { ...meta, answer }, answer })
  })

  it('accepts canvas and widget owners and prefers meta.answer over the attached answer', () => {
    const canvas = { owner: 'deep-view/canvas', viewId: 'c1' }
    expect(deepViewCardModel(payload({ meta: canvas }))).toEqual({ presentation: canvas })
    const widget = { owner: 'deep-view/widget', viewId: 'w1' }
    expect(deepViewCardModel(payload({ meta: widget }))).toEqual({ presentation: widget })

    const attached = { id: 'v1', action: 'submit' }
    expect(deepViewCardModel(payload({ meta: { owner: 'dsh-deep-view', viewId: 'v1' }, answer: attached })))
      .toEqual({ presentation: { owner: 'dsh-deep-view', viewId: 'v1' }, answer: attached })
    const fromMeta = { id: 'v1', action: 'cancel' }
    expect(deepViewCardModel(payload({
      meta: { owner: 'dsh-deep-view', viewId: 'v1', answer: fromMeta },
      answer: attached,
    }))).toMatchObject({ answer: fromMeta })
  })

  it('maps an error or an unrecognized meta to failed', () => {
    const meta = { owner: 'dsh-deep-view', viewId: 'v1' }
    expect(deepViewCardModel(payload({ meta, isError: true }))).toEqual({ failed: true })
    expect(deepViewCardModel(payload({ meta: { owner: 'someone-else' } }))).toEqual({ failed: true })
    expect(deepViewCardModel(payload({ meta: 'string' }))).toEqual({ failed: true })
    expect(deepViewCardModel(payload())).toEqual({ failed: true })
  })
})

describe('deep-view message cards', () => {
  it('registers one card per deep-view tool with its owners', () => {
    const { service, Card } = fakeService()
    const cards = deepViewMessageCards(service)
    expect(cards.map((card) => card.toolName)).toEqual([...DEEP_VIEW_TOOL_NAMES])
    expect(cards.map((card) => card.owners)).toEqual(DEEP_VIEW_TOOL_NAMES.map((name) => DEEP_VIEW_OWNERS[name]))
    expect(cards[0]!.owners).toEqual(['dsh-deep-view'])
    expect(cards.find((card) => card.toolName === 'show_canvas')!.owners).toEqual(['deep-view/canvas'])
    expect(cards.find((card) => card.toolName === 'show_widget')!.owners).toEqual(['deep-view/widget'])
  })

  it('renders the service Card with the session, call id and mapped model', () => {
    const { service, Card } = fakeService()
    const render = deepViewMessageCards(service)[0]!.render
    const pending = render(payload({ pending: true, callId: 'call-1', argsRaw: '{"title":"报告","view":{"type":"table"}}' })) as ReactElement<DeepViewCardProps>
    expect(pending.type).toBe(Card)
    expect(pending.props).toEqual({ sessionId: 'session-1', callId: 'call-1', title: '报告', view: { type: 'table' } })

    const meta = { owner: 'dsh-deep-view', viewId: 'v1' }
    const settled = render(payload({ callId: 'call-1', meta, answer: { id: 'v1', action: 'submit', values: { a: 1 } } })) as ReactElement<DeepViewCardProps>
    expect(settled.props).toEqual({
      sessionId: 'session-1',
      callId: 'call-1',
      presentation: meta,
      answer: { id: 'v1', action: 'submit', values: { a: 1 } },
    })

    const failed = render(payload({ callId: 'call-1', isError: true })) as ReactElement<DeepViewCardProps>
    expect(failed.props).toEqual({ sessionId: 'session-1', callId: 'call-1', failed: true })
  })

  it('declines payloads without a call id or with no renderable model', () => {
    const { service } = fakeService()
    const render = deepViewMessageCards(service)[1]!.render
    expect(render(payload({ pending: true, argsRaw: '{"title":"x"}' }))).toBeNull()
    expect(render(payload({ callId: 'call-1', pending: true, argsRaw: 'not json' }))).toBeNull()
  })

  it('registers all cards in the registry and disposes them together', () => {
    const { service } = fakeService()
    const registry = createMessageCardRegistry()
    const listener = vi.fn()
    registry.subscribe(listener)
    const dispose = registerDeepViewMessageCards(registry, service)
    expect(listener).toHaveBeenCalledTimes(4)
    expect(registry.get('show_view')?.toolName).toBe('show_view')
    expect(registry.get('ask_view')?.toolName).toBe('ask_view')
    expect(registry.get('show_canvas')?.owners).toEqual(['deep-view/canvas'])
    expect(registry.get('show_widget')?.owners).toEqual(['deep-view/widget'])
    expect(registry.getByOwner('dsh-deep-view')?.toolName).toBe('show_view')
    expect(registry.getByOwner('deep-view/canvas')?.toolName).toBe('show_canvas')
    expect(registry.getByOwner('deep-view/widget')?.toolName).toBe('show_widget')
    dispose()
    expect(registry.get('show_view')).toBeUndefined()
    expect(registry.get('ask_view')).toBeUndefined()
    expect(registry.get('show_canvas')).toBeUndefined()
    expect(registry.get('show_widget')).toBeUndefined()
    expect(registry.getByOwner('dsh-deep-view')).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(8)
  })
})
