import type { ReactElement, ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { createMessageCardRegistry } from '../seats.ts'
import type { ShellMessageCardContext, ShellMessageCardPayload } from '../seats.ts'
import {
  ChatProcessBlock,
  ChatRowView,
  ChatStepFromRow,
  ChatStepHead,
  ChatStepItem,
  UserBubbleText,
} from './chat-cards.tsx'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { Disclosure } from '../ui/disclosure.tsx'
import { collectStyles } from '../design-system/layers.ts'
import '../app/assistant/assistant.styles.ts'
import {
  clusterChatRows,
  isChatStepRow,
  messageCardFor,
  processDetailRows,
  stepPreview,
  toolStepTitle,
  turnProcessLabel,
} from '../model/chat-cards.ts'
import { ActivityDots } from './ui/index.ts'
import './chat.styles.ts'
import './base.styles.ts'
import type { ChatRow } from '../adapter.ts'

const shellStyles = collectStyles()

type El = ReactElement & { props: Record<string, unknown> & { children?: ReactNode } }

function kids(node: ReactNode): El[] {
  if (node == null || node === false) return []
  if (Array.isArray(node)) return node.flatMap(kids)
  if (typeof node === 'object' && node !== null && 'props' in node) return [node as El]
  return []
}

function findClass(node: ReactNode, className: string): El | undefined {
  for (const child of kids(node)) {
    const cls = String(child.props.className ?? '')
    if (cls.split(/\s+/).includes(className)) return child
    const nested = findClass(child.props.children, className)
    if (nested) return nested
  }
  return undefined
}

function row(partial: Partial<ChatRow> & Pick<ChatRow, 'id' | 'role' | 'text'>): ChatRow {
  return partial
}

describe('ChatStepHead', () => {
  it('keeps the mark column for state; the row itself is Disclosure summary content (§5)', () => {
    const thinking = ChatStepHead({ label: '思考' }) as El
    const failed = ChatStepHead({ tone: 'error', label: 'read' }) as El
    expect(String(thinking.props.className)).toContain('chat-step-head')
    expect(findClass(thinking, 'chat-step-mark')?.props['aria-hidden']).toBe('true')
    expect(String(findClass(thinking, 'chat-step-status')?.props.className)).toContain('is-muted')
    expect(findClass(failed, 'chat-step-label')?.props.children).toBe('read')
    expect(findClass(failed, 'chat-step-error-dot')).toBeDefined()
    expect(String(findClass(failed, 'chat-step-status')?.props.className)).toContain('is-error')
    const ok = ChatStepHead({ tone: 'ok', label: '搞定' }) as El
    expect(String(findClass(ok, 'chat-step-status')?.props.className)).toContain('is-ok')
    expect(String(findClass(failed, 'chat-step-label')?.props.children)).not.toContain('⚠')
    /* 可展开行交给 Disclosure：chevron 由 Disclosure 提供，样式移到行尾。 */
    const item = ChatStepItem({ className: 'tool', expandable: true, label: 'read' }) as El
    expect(kids(item.props.children).some((child) => child.type === Disclosure)).toBe(true)
  })

  it('keeps a mark slot for running tools so the label still lines up', () => {
    const running = ChatStepHead({ busy: true, label: 'read' }) as El
    expect(running.props.className).toContain('chat-step-head')
    expect(kids(findClass(running, 'chat-step-mark')?.props.children)[0]?.type).toBe(ActivityDots)
  })
})

describe('DSH compact process copy', () => {
  it('uses the first settled line and the last streaming line', () => {
    expect(stepPreview('first\nsecond\nthird')).toBe('first')
    expect(stepPreview('first\nsecond\nthird', true)).toBe('third')
    expect(stepPreview('**bold** line')).toBe('bold line')
  })

  it('matches DSH turn-process labels: tools win, else thought', () => {
    expect(turnProcessLabel({ tools: 0 })).toBe('琢磨过了')
    expect(turnProcessLabel({ tools: 1 })).toBe('动了 1 次工具')
    expect(turnProcessLabel({ tools: 3 })).toBe('动了 3 次工具')
    expect(turnProcessLabel({ tools: 0, running: true })).toBe('正在琢磨…')
    expect(turnProcessLabel({ tools: 2, running: true })).toBe('动了 2 次工具')
  })
})

describe('clusterChatRows', () => {
  it('folds consecutive thinking and tool steps into one process group', () => {
    const user = row({ id: 'u', role: 'user', text: '清理废稿' })
    const think = row({ id: 't', role: 'thinking', text: '先看目录' })
    const done = row({ id: 'd', role: 'tool', text: '搞定', content: 'ok' })
    const fail = row({ id: 'f', role: 'tool', text: '没搞定', error: true, content: 'denied' })
    const notice = row({ id: 'n', role: 'notice', text: '请重试' })
    expect(clusterChatRows([user, think, done, fail, notice])).toEqual([
      { kind: 'item', row: user },
      { kind: 'steps', rows: [think, done, fail] },
      { kind: 'item', row: notice },
    ])
  })

  it('keeps proposals out of the process stack', () => {
    const proposal = row({ id: 'p', role: 'tool', text: '提案', proposal: { marker: 'dsh-editor.proposal' } as ChatRow['proposal'] })
    const think = row({ id: 't', role: 'thinking', text: '想' })
    expect(isChatStepRow(proposal)).toBe(false)
    expect(clusterChatRows([proposal, think])).toEqual([
      { kind: 'item', row: proposal },
      { kind: 'steps', rows: [think] },
    ])
  })
})

describe('ChatStepFromRow', () => {
  it('keeps thinking as a title and folds the full text into the body', () => {
    const tree = ChatStepFromRow({
      row: row({ id: 't', role: 'thinking', text: '先看目录\n再动手' }),
    }) as El
    expect(tree.type).toBe(ChatStepItem)
    expect(tree.props.label).toBe('琢磨')
    expect(tree.props.tone).toBe('muted')
    expect(tree.props.preview).toBeUndefined()
    expect(tree.props.expandable).toBe(true)
    expect(tree.props.children).toBe('先看目录\n再动手')
  })

  it('keeps tool and error titles, and folds the reason into the body', () => {
    const tree = ChatStepFromRow({
      row: row({
        id: 'f',
        role: 'tool',
        text: '没搞定',
        toolName: 'read',
        detail: 'read',
        error: true,
        reason: '「read」不在允许范围',
        content: 'Error: DSH Editor only allows project search',
      }),
    }) as El
    expect(tree.type).toBe(ChatStepItem)
    expect(tree.props.label).toBe('没搞定')
    expect(tree.props.tone).toBe('error')
    expect(tree.props.preview).toBeUndefined()
    expect(kids(tree.props.children).some((child) => child.props.className === 'tool-error-reason')).toBe(true)
    expect(kids(tree.props.children).some((child) => child.props.className === 'chat-step-code' || child.type === 'pre')).toBe(true)
    expect(findClass(tree, 'rt-CalloutRoot')).toBeUndefined()
  })

  it('marks successful tools as ok so the head can show a green dot', () => {
    const tree = ChatStepFromRow({
      row: row({ id: 'd', role: 'tool', text: '搞定', toolName: 'pwsh', content: 'ok' }),
    }) as El
    expect(tree.props.tone).toBe('ok')
    expect(tree.props.label).toBe('搞定')
  })

  it('prefers the friendly outcome over the raw tool name', () => {
    expect(toolStepTitle(row({ id: 'd', role: 'tool', text: '看完啦', toolName: 'read', detail: 'read' }))).toBe('看完啦')
  })

  it('shows the tool call target beside the status label', () => {
    const tree = ChatStepFromRow({
      row: row({ id: 'd', role: 'tool', text: '看完啦', object: '项目总览.md', content: 'ok' }),
    }) as El
    expect(tree.props.preview).toBe('项目总览.md')
    const head = ChatStepHead({ tone: 'ok', label: '看完啦', preview: '项目总览.md' }) as El
    expect(findClass(head, 'chat-step-preview')?.props.children).toBe('项目总览.md')
    const plain = ChatStepFromRow({ row: row({ id: 'd', role: 'tool', text: '搞定', content: 'ok' }) }) as El
    expect(plain.props.preview).toBeUndefined()
  })

  it('keeps thinking, tool use, and errors in the expanded process list', () => {
    const think = row({ id: 't', role: 'thinking', text: '先看目录' })
    const shell = row({ id: 's', role: 'tool', text: '搞定', toolName: 'pwsh', content: 'ok' })
    const fail = row({ id: 'f', role: 'tool', text: '没搞定', toolName: 'read', error: true, reason: '拦下了' })
    expect(processDetailRows([think, shell, fail])).toEqual([think, shell, fail])
  })
})

describe('execution record disclosure (§5)', () => {
  it('expands a failed step row by default and keeps done steps collapsed', () => {
    const fail = ChatStepFromRow({
      row: row({ id: 'f', role: 'tool', text: '没搞定', error: true, reason: '拦下了' }),
    }) as El
    expect(fail.props.defaultOpen).toBe(true)
    const done = ChatStepFromRow({
      row: row({ id: 'd', role: 'tool', text: '搞定', content: 'ok' }),
    }) as El
    expect(done.props.defaultOpen).toBe(false)
  })

  it('expands a settled process block by default only when a row failed', () => {
    const fail = row({ id: 'f', role: 'tool', text: '没搞定', error: true, reason: '拦下了' })
    const ok = row({ id: 'd', role: 'tool', text: '搞定', content: 'ok' })
    const failedBlock = ChatProcessBlock({ rows: [ok, fail] }) as El
    const disclosure = kids(failedBlock.props.children).find((child) => child.type === Disclosure)!
    expect(disclosure.props.defaultOpen).toBe(true)
    const okBlock = ChatProcessBlock({ rows: [ok] }) as El
    expect(kids(okBlock.props.children).find((child) => child.type === Disclosure)!.props.defaultOpen).toBe(false)
  })
})

describe('chat process CSS', () => {
  it('uses Disclosure rows instead of the old toggle/details chrome (§5)', () => {
    expect(shellStyles).not.toContain('.chat-process-toggle')
    expect(shellStyles).not.toContain('.chat-step-summary')
    expect(shellStyles).toContain('.chat-step-preview')
    expect(shellStyles).not.toContain('.chat-step-card')
    const layered = collectStyles()
    /* 单行执行记录：Disclosure 头行 + 箭头移到行尾 + 内容缩进对齐标题。 */
    expect(layered).toContain('.chat-step .dsh-disclosure__summary')
    expect(layered).toContain('order: 2')
    expect(layered).toContain('.chat-process .dsh-disclosure__summary')
  })

  it('keeps collapsed process rows to one ellipsized line and wraps only the opened body', () => {
    expect(shellStyles).toMatch(/\.chat-step-preview \{[^}]*white-space: nowrap/)
    expect(shellStyles).toMatch(/\.chat-step-preview \{[^}]*text-overflow: ellipsis/)
    expect(shellStyles).toMatch(/\.chat-step-body \{[^}]*white-space: pre-wrap/)
    expect(shellStyles).toContain('.panel-resizer::before')
    // The grab strip is a named control: the hit area is at least the small
    // control height even though the drawn rule stays hairline-thin.
    expect(shellStyles).toMatch(/\.panel-resizer \{[^}]*width: 12px/)
    expect(shellStyles).toMatch(/\.panel-resizer::before \{[^}]*width: 1px/)
  })

  it('colors process-row status dots green for success and red for failure', () => {
    expect(shellStyles).toContain('.chat-step-status.is-ok { background: var(--dsh-ui-success); }')
    expect(shellStyles).toContain('.chat-step-status.is-error')
    expect(shellStyles).toContain('background: var(--dsh-ui-danger)')
  })

  it('registers token-styled user quote and selection trigger rules without literals', () => {
    expect(shellStyles).toContain('.chat-user-quote')
    expect(shellStyles).toContain('var(--dsh-ui-accent)')
    expect(shellStyles).toContain('var(--dsh-ui-muted)')
    expect(shellStyles).toContain('.chat-quote-trigger')
    expect(shellStyles).toContain('var(--dsh-ui-elevation-panel)')
  })
})

describe('message quotes in ChatRowView and UserBubbleText', () => {
  it('renders Markdown blockquote spans cleanly inside sent user messages', () => {
    const html = renderToStaticMarkup(createElement(UserBubbleText, {
      text: '> 雨停的时候，信还没有拆。\n> 她将台灯向桌边移了半寸。\n\n把这里改得更克制。',
    }))
    expect(html).toContain('<blockquote')
    expect(html).toContain('data-testid="dsh-chat-user-quote"')
    expect(html).toContain('雨停的时候，信还没有拆。\n她将台灯向桌边移了半寸。')
    expect(html).toContain('把这里改得更克制。')
    expect(html).not.toContain('&gt; 雨停的时候')
  })

  it('keeps plain user text without blockquote markup when no quotes are present', () => {
    const html = renderToStaticMarkup(createElement(UserBubbleText, { text: 'a > b 普通文本' }))
    expect(html).not.toContain('<blockquote')
    expect(html).toContain('a &gt; b 普通文本')
  })

  it('does not render fenced > lines as quotes beside a real blockquote', () => {
    const html = renderToStaticMarkup(createElement(UserBubbleText, {
      text: '> 雨停的时候，信还没有拆。\n\n```\nterminal\n> look\n```\n\n请对照这段记录',
    }))
    expect(html).toContain('<blockquote')
    expect(html).toContain('雨停的时候，信还没有拆。')
    expect(html).toContain('```\nterminal\n&gt; look\n```')
    expect(html).toContain('请对照这段记录')
    expect(html.match(/<blockquote/g)).toHaveLength(1)
  })

  it('does not render a fenced > line as a quote when an empty list follows a quote', () => {
    const html = renderToStaticMarkup(createElement(UserBubbleText, {
      text: '> 引用\n- \n    ~~~\n  > 代码原文\n    ~~~',
    }))
    expect(html).toContain('data-testid="dsh-chat-user-quote"')
    expect(html).toContain('引用')
    expect(html).toContain('&gt; 代码原文')
    expect(html.match(/<blockquote/g)).toHaveLength(1)
    expect(html).not.toContain('> 代码原文</')
  })

  it('masks a private key whose header was split into a quote and whose body is in following text', () => {
    const body = 'MIIEpAIBAAKCAQEA'
    const html = renderToStaticMarkup(createElement(UserBubbleText, {
      text: `> -----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`,
    }))
    expect(html).toContain('data-testid="dsh-chat-user-quote"')
    expect(html).toContain('-----BEGIN RSA PRIVATE KEY-----')
    expect(html).toContain('data-testid="dsh-chat-secret"')
    expect(html).not.toContain(body)
    expect(html).toContain('-----END RSA PRIVATE KEY-----')
  })

  it('still masks a private key that is quoted on every line and a prefixed key in a quote', () => {
    const body = 'MIIEpAIBAAKCAQEA'
    const quotedPem = renderToStaticMarkup(createElement(UserBubbleText, {
      text: `> -----BEGIN RSA PRIVATE KEY-----\n> ${body}\n> -----END RSA PRIVATE KEY-----`,
    }))
    expect(quotedPem).toContain('data-testid="dsh-chat-user-quote"')
    expect(quotedPem).toContain('data-testid="dsh-chat-secret"')
    expect(quotedPem).not.toContain(body)

    const key = 'sk-test-1234567890abcdefghij'
    const quotedKey = renderToStaticMarkup(createElement(UserBubbleText, {
      text: `> 用这个 ${key}\n\n请检查`,
    }))
    expect(quotedKey).toContain('data-testid="dsh-chat-user-quote"')
    expect(quotedKey).toContain('data-testid="dsh-chat-secret"')
    expect(quotedKey).not.toContain(key)
    expect(quotedKey).toContain('请检查')
  })

  it('marks settled assistant reply bodies as quote selection sources', () => {
    const html = renderToStaticMarkup(createElement(ChatRowView, {
      row: row({ id: 'a1', role: 'assistant', text: '可以先收紧第一段的动作描写。' }),
      ctx: {} as never,
      sessionId: 'session-1',
      locale: 'zh',
      cardTick: 0,
      enter: false,
      messageCardContext: { sessionId: 'session-1', locale: 'zh', onApplied: () => {}, refresh: () => {}, note: () => {} },
      onApplied: () => {},
    }))
    expect(html).toContain('data-chat-quote-source=""')
    expect(html).toContain('data-testid="dsh-chat-assistant-body"')
    expect(html).toContain('可以先收紧第一段的动作描写。')
  })
})

describe('deep-view message card lookup and payload', () => {
  const cardContext: ShellMessageCardContext = {
    sessionId: 'session-1',
    locale: 'zh',
    onApplied: () => {},
    refresh: () => {},
    note: () => {},
  }

  it('matches by tool name first and falls back to meta.owner for history rows', () => {
    const registry = createMessageCardRegistry()
    const showView = { toolName: 'show_view', owners: ['dsh-deep-view'], render: () => null }
    const canvas = { toolName: 'show_canvas', owners: ['deep-view/canvas'], render: () => null }
    registry.register(showView)
    registry.register(canvas)
    expect(messageCardFor(row({ id: 'a', role: 'tool', text: '', toolName: 'show_view' }), registry)).toBe(showView)
    expect(messageCardFor(row({ id: 'b', role: 'tool', text: '', meta: { owner: 'deep-view/canvas' } }), registry)).toBe(canvas)
    expect(messageCardFor(row({ id: 'c', role: 'tool', text: '', meta: { owner: 'dsh-deep-view' } }), registry)).toBe(showView)
    expect(messageCardFor(row({ id: 'd', role: 'tool', text: '', meta: { owner: 'other' } }), registry)).toBeUndefined()
    expect(messageCardFor(row({ id: 'e', role: 'tool', text: '', meta: 'not-an-object' }), registry)).toBeUndefined()
    expect(messageCardFor(row({ id: 'f', role: 'tool', text: '', toolName: 'show_view' }))).toBeUndefined()

    /* A row claimed by a card is not folded into a process step group. */
    expect(isChatStepRow(row({ id: 'g', role: 'tool', text: '', toolName: 'show_view', content: 'ok' }), registry)).toBe(false)
    expect(isChatStepRow(row({ id: 'h', role: 'tool', text: '', meta: { owner: 'deep-view/canvas' }, content: 'ok' }), registry)).toBe(false)
    expect(isChatStepRow(row({ id: 'i', role: 'tool', text: '', toolName: 'read', content: 'ok' }), registry)).toBe(true)
  })

  it('hands a registered card the call id, meta, answer, argsRaw and error flag', () => {
    const registry = createMessageCardRegistry()
    const render = vi.fn((_props: ShellMessageCardPayload) => null)
    registry.register({ toolName: 'ask_view', owners: ['dsh-deep-view'], render })
    const meta = { owner: 'dsh-deep-view', version: 1, viewId: 'v1', awaitReply: true }
    const answer = { id: 'v1', action: 'submit', values: { pick: 'a' } }
    const html = renderToStaticMarkup(createElement(ChatRowView, {
      row: row({
        id: 'tool-result:2', seq: 2, role: 'tool', text: '等待回答', toolName: 'ask_view',
        callId: 'call-1', meta, answer, argsRaw: '{"title":"选一个"}', isError: false,
      }),
      ctx: {} as never,
      sessionId: 'session-1',
      locale: 'zh',
      cardTick: 0,
      enter: false,
      messageCards: registry,
      messageCardContext: cardContext,
      onApplied: () => {},
    }))
    expect(render).toHaveBeenCalledTimes(1)
    expect(render.mock.calls[0]?.[0]).toEqual({
      result: '等待回答',
      context: cardContext,
      callId: 'call-1',
      meta,
      answer,
      argsRaw: '{"title":"选一个"}',
      isError: false,
    })
    /* render returned null: Chat keeps the default tool row. */
    expect(html).toContain('<article class="chat-row tool">')
    expect(html).toContain('等待回答')
  })

  it('renders a card found by owner when the tool name is gone', () => {
    const registry = createMessageCardRegistry()
    registry.register({
      toolName: 'show_widget',
      owners: ['deep-view/widget'],
      render: (props: ShellMessageCardPayload) => createElement('div', {
        'data-deep-view-card': String(props.callId),
        'data-has-meta': String(props.meta !== undefined),
      }),
    })
    const html = renderToStaticMarkup(createElement(ChatRowView, {
      row: row({
        id: 'tool-result:9', seq: 9, role: 'tool', text: '已展示',
        callId: 'call-9', meta: { owner: 'deep-view/widget', version: 1, viewId: 'w1' }, isError: false,
      }),
      ctx: {} as never,
      sessionId: 'session-1',
      locale: 'zh',
      cardTick: 0,
      enter: false,
      messageCards: registry,
      messageCardContext: cardContext,
      onApplied: () => {},
    }))
    expect(html).toContain('data-deep-view-card="call-9"')
    expect(html).toContain('data-has-meta="true"')
  })
})
