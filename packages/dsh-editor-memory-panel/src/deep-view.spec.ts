import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { uiEn, uiZh } from '@klarkxy/dsh-deep-view/copy'
import type { ShellToolSeatContext } from 'dsh-editor-seats'
import {
  MemoryDeepViewCard,
  MemoryDeepViewRoot,
  MemoryViewMarkdown,
  ensureDeepViewStyles,
  memoryDeepViewCopy,
} from './deep-view.tsx'
import { memoryChangeView } from './memory-view.ts'
import { setMemoryLocale } from './messages.ts'

const labels = {
  status: '待确认',
  newContent: '新内容',
  before: '写入前',
  after: '写入后',
  evidence: '依据',
  confirm: '确认写入',
  applying: '正在写入…',
  undo: '撤销写入',
  undoing: '正在撤销…',
  back: '返回列表',
}

function sampleView() {
  return memoryChangeView({
    summary: '记住主角怕水',
    path: '人物卡/主角.md',
    status: 'pending',
    meta: ['规则', '明确', '刚刚'],
    before: null,
    after: '主角怕水。',
    evidence: [],
    failedMessage: '',
    note: '',
    noteFailed: false,
    busy: '',
    canConfirm: true,
    canUndo: false,
    canBack: false,
    labels,
  })
}

describe('memory deep-view adapter', () => {
  it('injects the deep-view style element once', () => {
    type StyleStub = { attrs: Record<string, string>; textContent: string }
    const appended: StyleStub[] = []
    const doc = {
      head: {
        querySelector: (selector: string) => selector === 'style[data-dsh-deep-view]' && appended.length ? appended[0] : null,
        appendChild: (el: StyleStub) => { appended.push(el) },
      },
      createElement: () => ({ attrs: {}, textContent: '', setAttribute(name: string, value: string) { this.attrs[name] = value } }) as StyleStub,
    } as unknown as Document
    ensureDeepViewStyles(doc)
    ensureDeepViewStyles(doc)
    expect(appended).toHaveLength(1)
    expect(appended[0]?.attrs['data-dsh-deep-view']).toBe('')
    expect(appended[0]?.textContent).toContain('.dvui-root')
  })

  it('maps widget copy keys through the deep-view copy tables', () => {
    expect(memoryDeepViewCopy('zh').t('Copy')).toBe(uiZh.copy)
    expect(memoryDeepViewCopy('en').t('Expand')).toBe(uiEn.expand)
    expect(memoryDeepViewCopy('zh').t('View')).toBe(uiZh.view)
    expect(memoryDeepViewCopy('en').t('Unknown')).toBe('Unknown')
    expect(memoryDeepViewCopy('en').t('{n} selected: {values}', { n: 2, values: 'X' })).toBe('2 selected: X')
    expect(memoryDeepViewCopy('zh').labels.code.copyLabel).toBe(uiZh.copy)
  })

  it('renders text nodes as plain pre-wrapped text', () => {
    const markup = renderToStaticMarkup(createElement(MemoryViewMarkdown, {
      text: '第一行\n第二行 *原样*',
      labels: { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' },
    }))
    expect(markup).toBe('<div class="memory-dv-text">第一行\n第二行 *原样*</div>')
  })

  it('renders the chat card with shell-compatible dsh-button submits', () => {
    setMemoryLocale('zh')
    const markup = renderToStaticMarkup(
      createElement(MemoryDeepViewRoot, null,
        createElement(MemoryDeepViewCard, { view: sampleView(), inChat: true })),
    )
    expect(markup).toContain('dvui-root')
    expect(markup).toContain('data-dvui-scheme="light"')
    expect(markup).toContain('dvui-disclosure')
    expect(markup).toContain('记住主角怕水 · 人物卡/主角.md · 待确认')
    expect(markup).toContain('dsh-button')
    expect(markup).toContain('data-variant="primary"')
    expect(markup).toContain('data-size="sm"')
    expect(markup).toContain('data-tone="primary"')
    expect(markup).toContain('确认写入')
    expect(markup).toContain('memory-dv-text')
  })

  it('renders standalone sidebar submits without host button and forwards to host button when present', () => {
    setMemoryLocale('zh')
    const standalone = renderToStaticMarkup(
      createElement(MemoryDeepViewRoot, null,
        createElement(MemoryDeepViewCard, { view: sampleView() })),
    )
    expect(standalone).toContain('primary-action')
    expect(standalone).not.toContain('dsh-button')

    const host = ((props: Record<string, unknown>) => {
      const { children, ...rest } = props
      return createElement('button', { ...rest, 'data-host': '1' }, children as never)
    }) as unknown as NonNullable<ShellToolSeatContext['Button']>
    const hosted = renderToStaticMarkup(
      createElement(MemoryDeepViewRoot, null,
        createElement(MemoryDeepViewCard, { view: sampleView(), hostButton: host })),
    )
    expect(hosted).toContain('data-host="1"')
    expect(hosted).toContain('确认写入')
  })

  it('uses English labels after switching memory locale', () => {
    setMemoryLocale('en')
    const view = memoryChangeView({
      summary: 'Remember',
      path: 'rules.md',
      status: 'pending',
      meta: [],
      before: null,
      after: 'x',
      evidence: [],
      failedMessage: '',
      note: '',
      noteFailed: false,
      busy: '',
      canConfirm: true,
      canUndo: false,
      canBack: false,
      labels: { ...labels, status: 'Pending', newContent: 'New content', confirm: 'Confirm write' },
    })
    const markup = renderToStaticMarkup(
      createElement(MemoryDeepViewRoot, null,
        createElement(MemoryDeepViewCard, { view, inChat: true })),
    )
    expect(markup).toContain('aria-label="View"')
    expect(markup).toContain('Confirm write')
    setMemoryLocale('zh')
  })
})
