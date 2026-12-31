import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ChatOutlinePopoverContent,
  ChatOutlineTrigger,
  EMPTY_PROJECTION_SOURCE,
  projectionSource,
} from './chat-outline.tsx'
import { formatOutlineState, formatStatsState } from '../model/chat-outline-stats.ts'
import { resetLocaleForTests, setLocale } from '../i18n/index.ts'
import { Badge, DataList } from '../ui/index.ts'
import type { SessionFace } from '../dsh-compat.ts'

afterEach(() => {
  resetLocaleForTests()
})

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>

function elements(node: ReactNode): El[] {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return []
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement(node)) return []
  const el = node as El
  return [el, ...elements(el.props.children)]
}

function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement(node)) return textOf((node as El).props.children)
  return ''
}

describe('projectionSource', () => {
  it('reads projection faces cleanly and falls back when projections are absent', () => {
    const face = { getSnapshot: () => [], subscribe: () => () => {} }
    const session = { projections: { faceOf: vi.fn(() => face) } } as unknown as Pick<SessionFace, 'projections'>
    expect(projectionSource(session, 'turnOutline')).toBe(face)
    expect(session.projections.faceOf).toHaveBeenCalledWith('turnOutline')

    expect(projectionSource(undefined, 'sessionStats')).toBe(EMPTY_PROJECTION_SOURCE)
    expect(projectionSource({} as Pick<SessionFace, 'projections'>, 'turnOutline')).toBe(EMPTY_PROJECTION_SOURCE)
    expect(projectionSource({
      projections: {
        faceOf: () => { throw new Error('missing') },
      },
    }, 'sessionStats')).toBe(EMPTY_PROJECTION_SOURCE)
  })
})

describe('ChatOutlinePopoverContent', () => {
  it('renders formatted stats summary and clickable turn outline entries', () => {
    const onSelectTurn = vi.fn()
    const outline = formatOutlineState([
      { turn: 1, seq: 10, prompt: '第一轮请帮我改写开头', response: '好的，我先调整夜景描写。' },
      { turn: 2, seq: 25, prompt: '第二轮再核对人物称呼', response: '已核对，统一为阿清。' },
    ], new Set([25]))
    const stats = formatStatsState({
      turns: 2,
      steps: 3,
      llmMs: 3200,
      toolMs: 800,
      ttftMs: 600,
      ttftSteps: 2,
      decodeMs: 2000,
      decodeTokens: 100,
    }, 2)

    const tree = ChatOutlinePopoverContent({
      locale: 'zh',
      outline,
      stats,
      hasMore: true,
      onSelectTurn,
    })
    const all = elements(tree)
    expect(all.some((el) => el.type === Badge && textOf(el) === '2 轮 · 3 步')).toBe(true)
    expect(all.some((el) => el.type === DataList.Root)).toBe(true)
    const contentText = textOf(tree)
    expect(contentText).toContain('4 秒')
    expect(contentText).toContain('2 次')
    expect(contentText).toContain('300 毫秒')
    expect(contentText).toContain('50.0 tok/s')
    expect(contentText).toContain('较早')

    const items = all.filter((el) => el.props['data-testid'] === 'dsh-chat-outline-item')
    expect(items).toHaveLength(2)
    expect(items[0]?.props['data-turn-target']).toBe(10)
    expect(items[1]?.props['data-turn-target']).toBe(25)
    expect(items[0]?.props['aria-describedby']).toContain('dsh-outline-prompt-1')
    expect(items[0]?.props['aria-describedby']).toContain('dsh-outline-response-1')

    ;(items[0]?.props.onClick as () => void)()
    expect(onSelectTurn).toHaveBeenCalledWith({
      turn: 1,
      seq: 10,
      prompt: '第一轮请帮我改写开头',
      response: '好的，我先调整夜景描写。',
      loaded: false,
    })
  })

  it('keeps an init turn jump target without showing the hidden work-init prompt', () => {
    const tree = ChatOutlinePopoverContent({
      locale: 'zh',
      outline: formatOutlineState([
        { turn: 1, seq: 4, prompt: '【DSH Editor 作品概况】下面是这部作品的概况', response: '索引已建好。' },
      ]),
      stats: formatStatsState(undefined),
      onSelectTurn: vi.fn(),
    })
    const contentText = textOf(tree)
    expect(contentText).not.toContain('【DSH Editor 作品概况】')
    expect(contentText).toContain('第 1 轮')
    expect(contentText).toContain('索引已建好。')
  })

  it('renders graceful empty and unavailable states', () => {
    const emptyTree = ChatOutlinePopoverContent({
      locale: 'zh',
      outline: formatOutlineState([]),
      stats: formatStatsState({ turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 }, 0),
      onSelectTurn: vi.fn(),
    })
    expect(textOf(emptyTree)).toContain('暂无会话统计')
    expect(textOf(emptyTree)).toContain('暂无对话轮次')

    setLocale('en')
    const unavailableTree = ChatOutlinePopoverContent({
      locale: 'en',
      outline: formatOutlineState(undefined),
      stats: formatStatsState(undefined),
      onSelectTurn: vi.fn(),
    })
    expect(textOf(unavailableTree)).toContain('Stats unavailable')
    expect(textOf(unavailableTree)).toContain('Turn outline unavailable')
  })
})

describe('ChatOutlineTrigger', () => {
  it('keeps the directory label stable when the underlying turn count resets', () => {
    const html = renderToStaticMarkup(
      <ChatOutlineTrigger
        locale="zh"
        outline={formatOutlineState([{ turn: 1, seq: 10, prompt: '问', response: '答' }])}
        stats={formatStatsState(undefined)}
        onSelectTurn={vi.fn()}
      />,
    )
    expect(html).toContain('data-testid="dsh-chat-outline-trigger"')
    expect(html).toContain('>目录<')
    expect(html).not.toContain('目录 ·')
    expect(html).toContain('aria-label="目录与统计"')
  })
})
