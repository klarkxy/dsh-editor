import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ScrollArea, Text } from '../ui/index.ts'
import { ChatHistory, ChatQueueSection, HistoryAnchor } from './chat-history.tsx'
import { ChatEntry, ChatProcessBlock, ChatProcessStack, ChatRowView, ChatStepItem, PendingCard } from './chat-cards.tsx'
import { ChatSecretText } from './chat-secret-text.tsx'
import { clusterChatRows } from '../model/chat-cards.ts'
import { PluginChatEvents } from './plugin-surfaces.tsx'
import type { EditorRemote, SessionFace } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'

type Element = ReactElement<Record<string, unknown> & { children?: ReactNode }>
type Props = Parameters<typeof ChatHistory>[0]

function elements(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}

function props(overrides: Partial<Props> = {}): Props {
  return {
    ctx: {} as ShellContext,
    session: { sessionId: 'session-1' } as SessionFace,
    locale: 'zh', hidden: false,
    snapshot: { sessionId: 'session-1', running: false, pendingSubmissions: [], openState: 'open', promptError: null },
    historyRef: { current: null }, bottomPinnedRef: { current: true },
    historyBlocks: [], messageCardTick: 0,
    messageCardContext: { sessionId: 'session-1', locale: 'zh', onApplied: vi.fn(), refresh: vi.fn(), note: vi.fn() },
    handleApplied: vi.fn(), isNewMessage: () => false,
    partial: { text: '', thinking: '' }, hasPartial: false,
    visibleCalls: [], queuedSubmissions: [], pendingItems: [],
    outgoing: null, outgoingIsCanonical: false, hasTurnError: false, initGuide: null,
    ...overrides,
  }
}

describe('ChatHistory boundary', () => {
  it('attaches live process steps once to the final process group and retains row identity', () => {
    const row = { id: 'user:1', role: 'user' as const, text: '继续' }
    const input = props({
      snapshot: { ...props().snapshot, running: true },
      historyBlocks: clusterChatRows([row, { id: 'thinking:2', role: 'thinking', text: '先整理' }]),
      visibleCalls: [{ callId: 'read-live', name: 'read' }],
      partial: { text: '', thinking: '继续思考' },
    })
    const tree = elements(ChatHistory(input))
    expect(tree.filter((element) => element.type === ChatProcessStack)).toHaveLength(1)
    expect(tree.filter((element) => element.type === ChatStepItem)).toHaveLength(2)
    const renderedRow = tree.find((element) => element.type === ChatRowView)!
    expect(renderedRow.key).toBe(row.id)
    expect(renderedRow.props.row).toBe(row)
    expect(renderedRow.props.messageCardContext).toBe(input.messageCardContext)
    expect(renderedRow.props.onApplied).toBe(input.handleApplied)
  })

  it('keeps native pending requests and plugin visibility attached to their original lifetime', () => {
    const pending = {
      kind: 'approval' as const, key: 'approval-1', sessionId: 'session-1',
      payload: { approvalId: 'approval-1' }, respond: vi.fn(),
    }
    const input = props({ pendingItems: [pending], hidden: true })
    const tree = elements(ChatHistory(input))
    const renderedPending = tree.find((element) => element.type === PendingCard)!
    expect(renderedPending.key).toBe(pending.key)
    expect(renderedPending.props.item).toBe(pending)
    const plugin = tree.find((element) => element.type === PluginChatEvents)!
    expect(plugin.props.hidden).toBe(true)
    expect(plugin.props.onApplied).toBe(input.handleApplied)
  })

  it('shows failed local sends and removes local echoes once native history contains them', () => {
    const input = props({ outgoing: { text: '保留这段草稿', state: 'failed', afterRows: 0 } })
    const failed = elements(ChatHistory(input))
    expect(failed.find((element) => element.type === ChatEntry)?.key).toBe('local-outgoing')
    expect(failed.some((element) => element.type === Text && element.props.role === 'alert')).toBe(true)
    expect(elements(ChatHistory({ ...input, outgoingIsCanonical: true }))
      .filter((element) => element.type === ChatEntry)).toHaveLength(0)
  })

  it('masks credentials in queued prompts while the previous turn is still running', () => {
    const token = `ghp_${'a1b2c3'.repeat(6)}`
    const queued = { requestId: 'q1', placement: 'queued' as const, text: `请用 ${token} 继续` }
    const input = props({
      snapshot: { ...props().snapshot, running: true },
      historyBlocks: clusterChatRows([{ id: 'user:1', role: 'user' as const, text: '上一轮' }]),
      queuedSubmissions: [queued],
    })
    const tree = elements(ChatHistory(input))
    expect(tree.find((element) => element.key === 'queue:q1')).toBeTruthy()
    expect(tree.find((element) => element.type === ChatSecretText)?.props.text).toBe(queued.text)
    expect(queued.text).toContain(token)
    const html = renderToStaticMarkup(ChatHistory(input))
    expect(html).not.toContain(token)
    expect(html).toContain('已排队')
  })

  it('lets author scroll release and resume the existing follow ref without hiding empty streams', () => {
    const input = props({ hasPartial: true })
    const tree = elements(ChatHistory(input))
    expect(tree.find((element) => element.type === ChatEntry)?.key).toBe('partial-replying')
    const scroll = tree.find((element) => element.type === ScrollArea)!
    const onScroll = scroll.props.onScroll as (event: { currentTarget: { scrollHeight: number; scrollTop: number; clientHeight: number } }) => void
    onScroll({ currentTarget: { scrollHeight: 1000, scrollTop: 400, clientHeight: 300 } })
    expect(input.bottomPinnedRef.current).toBe(false)
    onScroll({ currentTarget: { scrollHeight: 1000, scrollTop: 670, clientHeight: 300 } })
    expect(input.bottomPinnedRef.current).toBe(true)
  })

  it('preserves the old row offset on prepend and accounts for browser scroll anchoring', () => {
    let top = 42
    const anchor = { getBoundingClientRect: () => ({ top }) }
    const view = {
      scrollTop: 60, getBoundingClientRect: () => ({ top: 12 }), contains: (node: unknown) => node === anchor,
      firstElementChild: { firstElementChild: { nextElementSibling: anchor } },
    }
    const current = { firstRowKey: 'a', historyRef: { current: view as unknown as HTMLDivElement }, bottomPinnedRef: { current: false }, children: null }
    const previous = { ...current, firstRowKey: 'b' }
    const boundary = new HistoryAnchor(current)
    const snapshot = boundary.getSnapshotBeforeUpdate(previous)
    top += 210
    boundary.componentDidUpdate(previous, null, snapshot)
    expect(view.scrollTop).toBe(270)
    const anchored = boundary.getSnapshotBeforeUpdate(previous)
    view.scrollTop += 50
    boundary.componentDidUpdate(previous, null, anchored)
    expect(view.scrollTop).toBe(320)
    current.bottomPinnedRef.current = true
    expect(boundary.getSnapshotBeforeUpdate(previous)).toBeNull()
  })

  it('offers an explicit retry only for a failed read and keeps scroll loading active', () => {
    const onHistoryScroll = vi.fn()
    const retryHistory = vi.fn()
    const input = props({ snapshot: { ...props().snapshot, hasMore: true }, onHistoryScroll })
    expect(renderToStaticMarkup(ChatHistory(input))).not.toContain('加载更早消息')
    const scroll = elements(ChatHistory(input)).find((element) => element.type === ScrollArea)!
    const onScroll = scroll.props.onScroll as (event: { currentTarget: Partial<HTMLDivElement> }) => void
    onScroll({ currentTarget: { scrollHeight: 800, scrollTop: 0, clientHeight: 300 } })
    expect(onHistoryScroll).toHaveBeenCalledOnce()
    const html = renderToStaticMarkup(ChatHistory({ ...input, retryHistory }))
    expect(html).toContain('更早的对话暂时无法显示')
    expect(html).toContain('重试')
  })

  it('marks turn anchor entries with data-turn-seq from turnSeqByRowId', () => {
    const userRow = { id: 'user:11', role: 'user' as const, text: '第一轮', seq: 11 }
    const assistantRow = { id: 'assistant:14', role: 'assistant' as const, text: '回复', seq: 14 }
    const stepRow = { id: 'thinking:21', role: 'thinking' as const, text: '思考', seq: 21 }
    const input = props({
      historyBlocks: clusterChatRows([userRow, assistantRow, stepRow]),
      turnSeqByRowId: new Map([['user:11', 10], ['thinking:21', 20]]),
    })
    const tree = elements(ChatHistory(input))
    const rowViews = tree.filter((el) => el.type === ChatRowView)
    expect(rowViews[0]?.props.turnSeq).toBe(10)
    expect(rowViews[1]?.props.turnSeq).toBeUndefined()
    const processBlocks = tree.filter((el) => el.type === ChatProcessBlock)
    expect(processBlocks[0]?.props['data-turn-seq']).toBe(20)
  })

  it('renders durable inbox queue controls and resume button when remote queue APIs exist', () => {
    const updateQueue = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const resumeQueue = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
    const token = `ghp_${'a1b2c3'.repeat(6)}`
    const durableQueued = [
      { id: 'msg-1', placement: 'queued' as const, text: `继续处理 ${token}`, editable: true },
    ]
    const durableSteering = [
      { id: 'msg-2', placement: 'steering' as const, text: '先核对人物名字', editable: true },
    ]
    const htmlRunning = renderToStaticMarkup(ChatHistory(props({
      ctx: { remote: { session: { updateQueue, resumeQueue } } as unknown as EditorRemote } as ShellContext,
      snapshot: { ...props().snapshot, running: true },
      durableQueued,
      durableSteering,
    })))
    expect(htmlRunning).not.toContain(token)
    expect(htmlRunning).toContain('排队中')
    expect(htmlRunning).toContain('编辑')
    expect(htmlRunning).toContain('插队发送')
    expect(htmlRunning).toContain('移除')
    expect(htmlRunning).toContain('正在转向')
    expect(htmlRunning).not.toContain('继续发送')

    const htmlIdle = renderToStaticMarkup(ChatHistory(props({
      ctx: { remote: { session: { updateQueue, resumeQueue } } as unknown as EditorRemote } as ShellContext,
      snapshot: { ...props().snapshot, running: false },
      durableQueued,
    })))
    expect(htmlIdle).toContain('继续发送')

    /* Without remote queue APIs, actions stay hidden cleanly. */
    const htmlUnavailable = renderToStaticMarkup(ChatHistory(props({
      ctx: { remote: { session: {} } as unknown as EditorRemote } as ShellContext,
      snapshot: { ...props().snapshot, running: false },
      durableQueued,
    })))
    expect(htmlUnavailable).toContain('排队中')
    expect(htmlUnavailable).not.toContain('dsh-chat-queue-edit')
    expect(htmlUnavailable).not.toContain('dsh-chat-queue-resume')
    expect(ChatQueueSection).toBeTypeOf('function')
  })
})
