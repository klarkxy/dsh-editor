import {
  createElement,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Button, Notice, TextArea } from '../ui/index.ts'
import { ChatHistory, ChatQueueSection } from './chat-history.tsx'
import { ChatStepItem } from './chat-cards.tsx'
import type { EditorRemote, SessionFace } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'
import { createMessageCardRegistry, type ShellMessageCardContext, type ShellMessageCardPayload } from '../seats.ts'

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: vi.fn(),
  useRef: vi.fn(),
  useEffect: vi.fn(),
}))

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>

function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}

let slots: unknown[] = []
let cursor = 0
let pendingEffects: Array<{ fn: () => void | (() => void); deps: unknown[] | undefined }> = []
const mountedEffects: Array<{ deps: unknown[] | undefined; cleanup?: () => void } | undefined> = []

function depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === undefined || b === undefined) return false
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

function wireHooks(): void {
  vi.mocked(useState).mockImplementation(((initial: unknown) => {
    const slot = cursor++
    if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [slots[slot], (next: SetStateAction<unknown>) => {
      slots[slot] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slots[slot]) : next
    }]
  }) as typeof useState)
  vi.mocked(useRef).mockImplementation(((initial: unknown) => {
    const slot = cursor++
    if (!(slot in slots)) slots[slot] = { current: initial }
    return slots[slot]
  }) as typeof useRef)
  vi.mocked(useEffect).mockImplementation(((fn: () => void | (() => void), deps?: unknown[]) => {
    pendingEffects.push({ fn, deps })
  }) as typeof useEffect)
}

function runRender<T>(fn: () => T): T {
  cursor = 0
  pendingEffects = []
  const tree = fn()
  const batch = pendingEffects
  for (const [index, eff] of batch.entries()) {
    const previous = mountedEffects[index]
    if (previous !== undefined && depsEqual(previous.deps, eff.deps)) continue
    previous?.cleanup?.()
    const cleanup = eff.fn()
    mountedEffects[index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
  }
  mountedEffects.length = batch.length
  return tree
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  slots = []
  cursor = 0
  pendingEffects = []
  mountedEffects.length = 0
  wireHooks()
})

describe('ChatQueueSection actions', () => {
  it('supports multiline TextArea inline edit (Shift+Enter newline, IME-safe Enter save, Escape cancel), steer, remove, resume, and surfaces action errors (#5)', async () => {
    const updateQueue = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const resumeQueue = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const ctx = {
      remote: { session: { updateQueue, resumeQueue } } as unknown as EditorRemote,
    } as ShellContext
    const durableQueued = [
      { id: 'item-1', placement: 'queued' as const, text: '第一行\n第二行', editable: true },
    ]

    const renderSection = (running: boolean) => runRender(() => ChatQueueSection({
      ctx,
      sessionId: 'session-1',
      running,
      durableQueued,
      durableSteering: [],
      isNewMessage: () => false,
    }))

    let tree = renderSection(true)
    const editBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-edit')!
    ;(editBtn.props.onClick as () => void)()

    tree = renderSection(true)
    const textarea = elements(tree).find((el) => el.type === TextArea && el.props['data-testid'] === 'dsh-chat-queue-input')!
    expect(textarea.props.value).toBe('第一行\n第二行')
    ;(textarea.props.onChange as (val: string) => void)('修改第一行\n修改第二行')
    tree = renderSection(true)

    /* Shift+Enter inserts newline instead of submitting. */
    const textareaAfterEdit = elements(tree).find((el) => el.type === TextArea && el.props['data-testid'] === 'dsh-chat-queue-input')!
    const shiftPreventDefault = vi.fn()
    ;(textareaAfterEdit.props.onKeyDown as (event: unknown) => void)({
      key: 'Enter',
      shiftKey: true,
      preventDefault: shiftPreventDefault,
      nativeEvent: { isComposing: false, keyCode: 13 },
    })
    expect(shiftPreventDefault).not.toHaveBeenCalled()
    expect(updateQueue).not.toHaveBeenCalled()

    /* IME Enter must not submit the inline edit. */
    const imePreventDefault = vi.fn()
    ;(textareaAfterEdit.props.onKeyDown as (event: unknown) => void)({
      key: 'Enter',
      shiftKey: false,
      preventDefault: imePreventDefault,
      nativeEvent: { isComposing: true, keyCode: 229 },
    })
    expect(imePreventDefault).not.toHaveBeenCalled()
    expect(updateQueue).not.toHaveBeenCalled()

    /* Plain Enter saves and preserves all newlines. */
    const enterPreventDefault = vi.fn()
    ;(textareaAfterEdit.props.onKeyDown as (event: unknown) => void)({
      key: 'Enter',
      shiftKey: false,
      preventDefault: enterPreventDefault,
      nativeEvent: { isComposing: false, keyCode: 13 },
    })
    await flush()
    expect(enterPreventDefault).toHaveBeenCalledTimes(1)
    expect(updateQueue).toHaveBeenCalledWith({
      sessionId: 'session-1',
      itemId: 'item-1',
      action: { kind: 'edit', content: [{ type: 'text', text: '修改第一行\n修改第二行' }] },
    })

    /* Escape cancels inline editing without submitting. */
    tree = renderSection(true)
    ;(elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-edit')!.props.onClick as () => void)()
    tree = renderSection(true)
    const escPreventDefault = vi.fn()
    ;(elements(tree).find((el) => el.type === TextArea && el.props['data-testid'] === 'dsh-chat-queue-input')!.props.onKeyDown as (event: unknown) => void)({
      key: 'Escape',
      preventDefault: escPreventDefault,
      nativeEvent: { isComposing: false, keyCode: 27 },
    })
    expect(escPreventDefault).toHaveBeenCalledTimes(1)
    tree = renderSection(true)
    expect(elements(tree).find((el) => el.type === TextArea)).toBeUndefined()

    /* Steer & remove invoke updateQueue with the right action kinds. */
    const steerBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-steer')!
    ;(steerBtn.props.onClick as () => void)()
    await flush()
    expect(updateQueue).toHaveBeenLastCalledWith({
      sessionId: 'session-1',
      itemId: 'item-1',
      action: { kind: 'steer' },
    })

    tree = renderSection(true)
    const removeBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-remove')!
    ;(removeBtn.props.onClick as () => void)()
    await flush()
    expect(updateQueue).toHaveBeenLastCalledWith({
      sessionId: 'session-1',
      itemId: 'item-1',
      action: { kind: 'remove' },
    })

    /* When idle with queued items, resume button calls resumeQueue and surfaces failure notice on error. */
    resumeQueue.mockResolvedValueOnce({ ok: false as const, error: { code: 'failed', message: 'nope' } } as never)
    tree = renderSection(false)
    const resumeBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-resume')!
    ;(resumeBtn.props.onClick as () => void)()
    await flush()
    expect(resumeQueue).toHaveBeenCalledWith({ sessionId: 'session-1' })

    tree = renderSection(false)
    const errorNotice = elements(tree).find((el) => el.type === Notice && el.props.tone === 'danger')
    expect(errorNotice?.props.title).toBe('队列操作未能完成，请重试。')
  })

  it('requires explicit reveal confirmation before opening plaintext edit for queued messages containing secrets (#6)', () => {
    const updateQueue = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const ctx = {
      remote: { session: { updateQueue } } as unknown as EditorRemote,
    } as ShellContext
    const secret = 'sk-test-1234567890abcdefghij'
    const durableQueued = [
      { id: 'item-secret', placement: 'queued' as const, text: `使用密钥 ${secret} 继续`, editable: true },
    ]

    const renderSection = () => runRender(() => ChatQueueSection({
      ctx,
      sessionId: 'session-1',
      running: true,
      durableQueued,
      durableSteering: [],
      isNewMessage: () => false,
    }))

    let tree = renderSection()
    const editBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-edit')!
    ;(editBtn.props.onClick as () => void)()

    /* Single click on Edit must NOT open TextArea or expose raw secret plaintext. */
    tree = renderSection()
    expect(elements(tree).find((el) => el.type === TextArea)).toBeUndefined()
    const confirmNotice = elements(tree).find((el) => el.type === Notice && el.props['data-testid'] === 'dsh-chat-queue-secret-confirm')
    expect(confirmNotice).toBeDefined()
    const confirmHtml = renderToStaticMarkup(tree)
    expect(confirmHtml).not.toContain(secret)

    /* Cancelling reveal dismisses the warning without ever exposing plaintext. */
    const cancelBtn = elements(confirmNotice!.props.action as ReactNode).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-secret-cancel')!
    ;(cancelBtn.props.onClick as () => void)()
    tree = renderSection()
    expect(elements(tree).find((el) => el.type === TextArea)).toBeUndefined()
    expect(elements(tree).find((el) => el.type === Notice && el.props['data-testid'] === 'dsh-chat-queue-secret-confirm')).toBeUndefined()

    /* Explicit reveal confirmation opens TextArea populated with the original text. */
    ;(elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-edit')!.props.onClick as () => void)()
    tree = renderSection()
    const confirmNotice2 = elements(tree).find((el) => el.type === Notice && el.props['data-testid'] === 'dsh-chat-queue-secret-confirm')!
    const revealBtn = elements(confirmNotice2.props.action as ReactNode).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-secret-reveal')!
    ;(revealBtn.props.onClick as () => void)()
    tree = renderSection()
    const textarea = elements(tree).find((el) => el.type === TextArea && el.props['data-testid'] === 'dsh-chat-queue-input')!
    expect(textarea.props.value).toBe(`使用密钥 ${secret} 继续`)
  })

  it('keeps an active editing draft for item A intact when opening and cancelling secret reveal confirmation for item B (#7)', () => {
    const updateQueue = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const ctx = {
      remote: { session: { updateQueue } } as unknown as EditorRemote,
    } as ShellContext
    const secret = 'sk-test-1234567890abcdefghij'
    const durableQueued = [
      { id: 'item-a', placement: 'queued' as const, text: '普通排队消息 A', editable: true },
      { id: 'item-b', placement: 'queued' as const, text: `含密钥消息 ${secret}`, editable: true },
    ]

    const renderSection = () => runRender(() => ChatQueueSection({
      ctx,
      sessionId: 'session-1',
      running: true,
      durableQueued,
      durableSteering: [],
      isNewMessage: () => false,
    }))

    /* Start editing item A and type a draft. */
    let tree = renderSection()
    const editButtons = elements(tree).filter((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-edit')
    expect(editButtons).toHaveLength(2)
    ;(editButtons[0]!.props.onClick as () => void)()
    tree = renderSection()
    const textareaA = elements(tree).find((el) => el.type === TextArea && el.props['data-testid'] === 'dsh-chat-queue-input')!
    ;(textareaA.props.onChange as (val: string) => void)('正在修改的草稿 A')
    tree = renderSection()

    /* Click Edit on secret item B -> shows confirmation without clearing item A's draft. */
    const editButtonB = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-edit')!
    ;(editButtonB.props.onClick as () => void)()
    tree = renderSection()
    const confirmNotice = elements(tree).find((el) => el.type === Notice && el.props['data-testid'] === 'dsh-chat-queue-secret-confirm')
    expect(confirmNotice).toBeDefined()
    expect(elements(tree).find((el) => el.type === TextArea && el.props['data-testid'] === 'dsh-chat-queue-input')?.props.value).toBe('正在修改的草稿 A')

    /* Cancel item B's secret confirmation -> item A's editing draft remains untouched. */
    const cancelBtn = elements(confirmNotice!.props.action as ReactNode).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-secret-cancel')!
    ;(cancelBtn.props.onClick as () => void)()
    tree = renderSection()
    expect(elements(tree).find((el) => el.type === Notice && el.props['data-testid'] === 'dsh-chat-queue-secret-confirm')).toBeUndefined()
    expect(elements(tree).find((el) => el.type === TextArea && el.props['data-testid'] === 'dsh-chat-queue-input')?.props.value).toBe('正在修改的草稿 A')

    /* Confirming reveal on item B finally switches editing over to item B. */
    const editButtonB2 = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-edit')!
    ;(editButtonB2.props.onClick as () => void)()
    tree = renderSection()
    const confirmNotice2 = elements(tree).find((el) => el.type === Notice && el.props['data-testid'] === 'dsh-chat-queue-secret-confirm')!
    const revealBtn = elements(confirmNotice2.props.action as ReactNode).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-secret-reveal')!
    ;(revealBtn.props.onClick as () => void)()
    tree = renderSection()
    expect(elements(tree).find((el) => el.type === TextArea && el.props['data-testid'] === 'dsh-chat-queue-input')?.props.value).toBe(`含密钥消息 ${secret}`)
  })

  it('keeps failure notice alive when the last queued item leaves the projection during an in-flight action and resets on session change (#7)', async () => {
    let resolveRemove!: (result: { ok: false; error: { code: string; message: string } }) => void
    const updateQueue = vi.fn(() => new Promise<{ ok: false; error: { code: string; message: string } }>((resolve) => {
      resolveRemove = resolve
    }))
    const ctx = {
      remote: { session: { updateQueue } } as unknown as EditorRemote,
    } as ShellContext
    let queued = [{ id: 'item-last', placement: 'queued' as const, text: '最后一条排队消息', editable: true }]
    let currentSessionId = 'session-1'

    /* ChatHistory always mounts ChatQueueSection even when durableQueued/durableSteering are empty. */
    const historyTree = ChatHistory({
      ctx,
      session: { sessionId: currentSessionId } as SessionFace,
      locale: 'zh',
      hidden: false,
      snapshot: { sessionId: currentSessionId, running: true, pendingSubmissions: [], openState: 'open', promptError: null },
      historyRef: { current: null },
      bottomPinnedRef: { current: true },
      historyBlocks: [],
      messageCardTick: 0,
      messageCardContext: { sessionId: currentSessionId, locale: 'zh', onApplied: vi.fn(), refresh: vi.fn(), note: vi.fn() },
      handleApplied: vi.fn(),
      isNewMessage: () => false,
      partial: { text: '', thinking: '' },
      hasPartial: false,
      visibleCalls: [],
      queuedSubmissions: [],
      durableQueued: [],
      durableSteering: [],
      pendingItems: [],
      outgoing: null,
      outgoingIsCanonical: false,
      hasTurnError: false,
    })
    expect(elements(historyTree).some((el) => el.type === ChatQueueSection)).toBe(true)

    const renderSection = () => runRender(() => ChatQueueSection({
      ctx,
      sessionId: currentSessionId,
      running: true,
      durableQueued: queued,
      durableSteering: [],
      isNewMessage: () => false,
    }))

    let tree = renderSection()
    const removeBtn = elements(tree).find((el) => el.type === Button && el.props['data-testid'] === 'dsh-chat-queue-remove')!
    ;(removeBtn.props.onClick as () => void)()

    /* Last queued item leaves projection while remove RPC is still in flight. */
    queued = []
    tree = renderSection()
    expect(tree).toBeNull()

    /* In-flight RPC fails: failure notice must still surface even though queue is now empty! */
    resolveRemove({ ok: false, error: { code: 'not-found', message: 'already started' } })
    await flush()
    tree = renderSection()
    const errorNotice = elements(tree).find((el) => el.type === Notice && el.props.tone === 'danger')
    expect(errorNotice?.props.title).toBe('队列操作未能完成，请重试。')

    /* Switching sessions resets the error notice cleanly. */
    currentSessionId = 'session-2'
    renderSection()
    tree = renderSection()
    expect(tree).toBeNull()
  })

  it('shows the running tool target beside its status label', () => {
    const tree = ChatHistory({
      ctx: {} as ShellContext,
      session: { sessionId: 'session-1' } as SessionFace,
      locale: 'zh',
      hidden: false,
      snapshot: { sessionId: 'session-1', running: true, pendingSubmissions: [], openState: 'open', promptError: null },
      historyRef: { current: null },
      bottomPinnedRef: { current: true },
      historyBlocks: [],
      messageCardTick: 0,
      messageCardContext: { sessionId: 'session-1', locale: 'zh', onApplied: vi.fn(), refresh: vi.fn(), note: vi.fn() },
      handleApplied: vi.fn(),
      isNewMessage: () => false,
      partial: { text: '', thinking: '' },
      hasPartial: false,
      visibleCalls: [
        { callId: 'call-1', name: 'read', argsRaw: '{"path":"项目总览.md"}' },
        { callId: 'call-2', name: 'pwsh' },
      ],
      queuedSubmissions: [],
      pendingItems: [],
      outgoing: null,
      outgoingIsCanonical: false,
      hasTurnError: false,
    })
    const running = elements(tree).filter((el) => el.type === ChatStepItem && el.props.busy === true)
    expect(running.map((el) => [el.props.label, el.props.preview])).toEqual([
      ['正在啃资料…', '项目总览.md'],
      ['正在捣鼓…', undefined],
    ])
  })

  it('mounts a registered card for a running call and falls back to the tool step when it declines', () => {
    const registry = createMessageCardRegistry()
    const messageCardContext: ShellMessageCardContext = { sessionId: 'session-1', locale: 'zh', onApplied: vi.fn(), refresh: vi.fn(), note: vi.fn() }
    const render = vi.fn((props: ShellMessageCardPayload) => props.callId === 'call-live'
      ? createElement('div', {
          'data-live-card': props.callId,
          'data-pending': String(props.pending),
          'data-args': String(props.argsRaw),
        })
      : null)
    registry.register({ toolName: 'ask_view', owners: ['dsh-deep-view'], render })
    const tree = ChatHistory({
      ctx: {} as ShellContext,
      session: { sessionId: 'session-1' } as SessionFace,
      locale: 'zh',
      hidden: false,
      snapshot: { sessionId: 'session-1', running: true, pendingSubmissions: [], openState: 'open', promptError: null },
      historyRef: { current: null },
      bottomPinnedRef: { current: true },
      historyBlocks: [],
      messageCards: registry,
      messageCardTick: 0,
      messageCardContext,
      handleApplied: vi.fn(),
      isNewMessage: () => false,
      partial: { text: '', thinking: '' },
      hasPartial: false,
      visibleCalls: [
        { callId: 'call-live', name: 'ask_view', argsRaw: '{"title":"选一个"}' },
        { callId: 'call-declined', name: 'ask_view' },
      ],
      queuedSubmissions: [],
      pendingItems: [],
      outgoing: null,
      outgoingIsCanonical: false,
      hasTurnError: false,
    })
    const live = elements(tree).find((el) => el.props['data-live-card'] === 'call-live')
    expect(live?.props['data-pending']).toBe('true')
    expect(live?.props['data-args']).toBe('{"title":"选一个"}')
    expect(render).toHaveBeenCalledTimes(2)
    expect(render.mock.calls[0]?.[0]).toMatchObject({
      callId: 'call-live',
      argsRaw: '{"title":"选一个"}',
      pending: true,
      result: undefined,
      context: messageCardContext,
    })
    expect(render.mock.calls[0]?.[0]).not.toHaveProperty('meta')
    const running = elements(tree).filter((el) => el.type === ChatStepItem && el.props.busy === true)
    expect(running).toHaveLength(1)
  })
})
