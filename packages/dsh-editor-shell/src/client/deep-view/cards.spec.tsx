import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ShellMessageCardContext } from '../../seats.ts'
import type { PendingInteraction } from '../../adapter.ts'
import type { ShellContext } from '../shared.ts'
import type { WritingChangeReceipt } from 'dsh-editor-workbench/contracts'
import { PendingCard, ProjectContextReceiptView } from '../chat-cards.tsx'
import { LegacyProposalCard, ProposalCard } from '../chat-proposal.tsx'
import { WritingChangeCard } from '../chat-writing-change.tsx'
import { t } from '../../i18n/index.ts'
import {
  DeepViewCard,
  DeepViewRoot,
  ShellViewButton,
  ShellViewMarkdown,
  ensureDeepViewStyles,
} from './host.tsx'
import { writingChangeView } from './views.ts'

function messageContext(): ShellMessageCardContext {
  return {
    sessionId: 's1',
    locale: 'zh',
    onApplied() {},
    refresh() {},
    note() {},
  }
}

function fakeCtx(): ShellContext {
  return {
    connection: {
      rpc: {
        call: async () => ({ ok: false, error: { message: 'not in SSR test' } }),
      },
    },
  } as unknown as ShellContext
}

describe('deep-view host adapter', () => {
  it('injects the deep-view style element once', () => {
    type StyleStub = { attrs: Record<string, string>; textContent: string }
    const appended: StyleStub[] = []
    const created: StyleStub[] = []
    const doc = {
      head: {
        querySelector: (selector: string) => selector === 'style[data-dsh-deep-view]' && appended.length ? appended[0] : null,
        appendChild: (el: StyleStub) => { appended.push(el) },
      },
      createElement: () => {
        const el: StyleStub = { attrs: {}, textContent: '', setAttribute(name: string, value: string) { el.attrs[name] = value } } as StyleStub
        created.push(el)
        return el
      },
    } as unknown as Document
    ensureDeepViewStyles(doc)
    ensureDeepViewStyles(doc)
    expect(appended).toHaveLength(1)
    expect(created).toHaveLength(1)
    expect(created[0]?.attrs['data-dsh-deep-view']).toBe('')
    expect(created[0]?.textContent).toContain('.dvui-root')
  })

  it('maps deep-view button variants onto shell buttons', () => {
    const primary = renderToStaticMarkup(createElement(ShellViewButton, {
      variant: 'primary',
      size: 'sm',
      className: 'dvui-submit',
      children: '应用',
      ...({ 'data-tone': 'primary' } as Record<string, string>),
    }))
    expect(primary).toContain('dsh-button')
    expect(primary).toContain('data-variant="primary"')
    expect(primary).toContain('data-size="sm"')
    expect(primary).toContain('data-tone="primary"')
    expect(primary).toContain('应用')
    const ghost = renderToStaticMarkup(createElement(ShellViewButton, { variant: 'ghost', children: '定位' }))
    expect(ghost).toContain('data-variant="ghost"')
    const outline = renderToStaticMarkup(createElement(ShellViewButton, { variant: 'outline', size: 'md', children: '更多' }))
    expect(outline).toContain('data-variant="secondary"')
    expect(outline).toContain('data-size="md"')
  })

  it('renders markdown text through the shell Markdown renderer', () => {
    const markup = renderToStaticMarkup(createElement(ShellViewMarkdown, {
      text: '**重点** 说明',
      labels: { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' },
    }))
    expect(markup).toContain('<strong>重点</strong>')
    expect(markup).toContain('说明')
  })

  it('renders a WidgetCard with deep-view root, title, and bound buttons', () => {
    const markup = renderToStaticMarkup(
      createElement(DeepViewRoot, null,
        createElement(DeepViewCard, {
          title: '改写 第一章',
          view: writingChangeView({
            status: 'applied',
            summary: '改写了开头',
            note: '',
            noteTone: 'info',
            busy: false,
            diffOpen: false,
            labels: {
              applied: '已写入',
              undone: '已撤销',
              locate: '定位',
              undo: '撤销',
              undoing: '正在撤销…',
              viewDiff: '查看改动',
              hideDiff: '隐藏改动',
            },
          }),
          onSubmit: () => {},
        })),
    )
    expect(markup).toContain('dvui-root')
    expect(markup).toContain('data-dvui-scheme="light"')
    expect(markup).toContain('dvui-view')
    expect(markup).toContain('dvui-title')
    expect(markup).toContain('改写 第一章')
    expect(markup).toContain('改写了开头')
    expect(markup).toContain('dsh-button')
    expect(markup).toContain('定位')
    expect(markup).toContain('撤销')
    expect(markup).toContain('查看改动')
  })
})

describe('converted editor cards', () => {
  it('renders WritingChangeCard through the deep-view card inside its test-id wrapper', () => {
    const receipt: WritingChangeReceipt = {
      marker: 'dsh-editor.writing-change',
      version: 1,
      id: 'wc-1',
      kind: 'edit',
      summary: '润色了一段',
      status: 'applied',
      paths: ['正文/第一章.md'],
      count: 1,
    }
    const markup = renderToStaticMarkup(createElement(WritingChangeCard, {
      ctx: fakeCtx(),
      sessionId: 's1',
      receipt,
      messageCardContext: messageContext(),
    }))
    expect(markup).toContain('data-testid="dsh-chat-writing-change"')
    expect(markup).toContain('dsh-deep-view-card')
    expect(markup).toContain('dvui-root')
    expect(markup).toContain('dvui-view')
    expect(markup).toContain('润色了一段')
    expect(markup).toContain(t('chat.changeLocate'))
    expect(markup).toContain(t('chat.changeUndo'))
    expect(markup).toContain(t('chat.changeViewDiff'))
  })

  it('renders ProposalCard and LegacyProposalCard as deep-view cards', () => {
    const proposal = {
      marker: 'dsh-editor.proposal' as const,
      version: 1 as const,
      kind: 'edit' as const,
      summary: '润色开头',
      path: '正文/第一章.md',
      oldText: '旧句子',
      newText: '新句子',
    }
    const active = renderToStaticMarkup(createElement(ProposalCard, {
      ctx: fakeCtx(),
      sessionId: 's1',
      proposal,
      onApplied() {},
    }))
    expect(active).toContain('proposal-card checking dsh-deep-view-card')
    expect(active).toContain('dvui-root')
    expect(active).toContain('dvui-view')
    expect(active).toContain('润色开头')
    expect(active).toContain('data-testid="dsh-proposal-hunks"')

    const legacy = renderToStaticMarkup(createElement(LegacyProposalCard, {
      ctx: fakeCtx(),
      sessionId: 's1',
      proposal,
      receiptId: 'r-1',
    }))
    expect(legacy).toContain('data-testid="dsh-chat-legacy-proposal"')
    expect(legacy).toContain('dsh-deep-view-card')
    expect(legacy).toContain('dvui-root')
    expect(legacy).toContain(t('adapter.legacyProposal'))
  })

  it('renders approval and question pending cards through the deep-view card', () => {
    const approval: PendingInteraction = {
      kind: 'approval',
      key: 'approval-1',
      sessionId: 's1',
      payload: { approvalId: 'a1', toolName: 'bash', reason: '运行命令' },
      respond: async () => ({ accepted: true }),
    } as unknown as PendingInteraction
    const approvalMarkup = renderToStaticMarkup(createElement(PendingCard, { item: approval }))
    expect(approvalMarkup).toContain('pending-card dsh-deep-view-card')
    expect(approvalMarkup).toContain('dvui-root')
    expect(approvalMarkup).toContain(t('chat.needsAuth'))
    expect(approvalMarkup).toContain(t('chat.allowOnce'))
    expect(approvalMarkup).toContain(t('chat.refuse'))
    expect(approvalMarkup).toContain('bash')

    const question: PendingInteraction = {
      kind: 'question',
      key: 'question-1',
      sessionId: 's1',
      payload: {
        questions: [{
          id: 'q1',
          header: '设定确认',
          question: '主角去哪？',
          detail: '选一个或自己写',
          options: [{ label: '北境', description: '寒冷之地' }, { label: '南城' }],
        }],
      },
      respond: async () => ({ accepted: true }),
    } as unknown as PendingInteraction
    const questionMarkup = renderToStaticMarkup(createElement(PendingCard, { item: question }))
    expect(questionMarkup).toContain('pending-card dsh-deep-view-card')
    expect(questionMarkup).toContain('dvui-root')
    expect(questionMarkup).toContain(t('chat.needsAnswers'))
    expect(questionMarkup).toContain('主角去哪？')
    expect(questionMarkup).toContain('北境')
    expect(questionMarkup).toContain(t('chat.submitAllAnswers'))
  })

  it('renders the context receipt as a closed deep-view disclosure', () => {
    const markup = renderToStaticMarkup(createElement(ProjectContextReceiptView, {
      receipt: {
        sources: [{
          path: '正文/第一章.md',
          kind: 'fixed',
          version: 'v1',
          includedChars: 120,
          status: 'included',
          truncated: false,
        }],
      },
    }))
    expect(markup).toContain('project-context-receipt dsh-deep-view-card')
    expect(markup).toContain('data-chat-quote-exclude=""')
    expect(markup).toContain('dvui-root')
    expect(markup).toContain('dvui-disclosure')
    expect(markup).toContain('dvui-disclosure-summary')
    expect(markup).toContain(t('chat.contextSummary', { included: 1, total: 1, worldbook: 0 }))
    expect(markup).not.toContain('第一章')
  })
})
