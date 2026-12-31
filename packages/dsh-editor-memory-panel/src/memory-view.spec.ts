import { describe, expect, it } from 'vitest'
import type { ViewNode } from '@klarkxy/dsh-deep-view/contracts'
import { MEMORY_ACTION, memoryCardKey, memoryChangeView, type MemoryChangeViewInput } from './memory-view.ts'

type Node = ViewNode & { children?: Node[] }

function bodyChildren(view: ViewNode): Node[] {
  const disclosure = view as Node
  const stack = (disclosure.children ?? [])[0] as Node
  return (stack.children ?? []) as Node[]
}

function baseInput(overrides: Partial<MemoryChangeViewInput> = {}): MemoryChangeViewInput {
  return {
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
    labels: {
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
    },
    ...overrides,
  }
}

describe('memoryChangeView', () => {
  it('builds a disclosure summary with status and opens attention states', () => {
    const pending = memoryChangeView(baseInput())
    expect(pending).toMatchObject({
      type: 'disclosure',
      summary: '记住主角怕水 · 人物卡/主角.md · 待确认',
      tone: 'info',
      defaultOpen: true,
    })
    expect(memoryChangeView(baseInput({ status: 'failed', labels: { ...baseInput().labels, status: '失败' } }))).toMatchObject({ tone: 'bad', defaultOpen: true })
    expect(memoryChangeView(baseInput({ status: 'stale', labels: { ...baseInput().labels, status: '已过期' } }))).toMatchObject({ tone: 'warn', defaultOpen: true })
    expect(memoryChangeView(baseInput({ status: 'applied', labels: { ...baseInput().labels, status: '已写入' } }))).toMatchObject({ tone: 'neutral', defaultOpen: false })
    expect(memoryChangeView(baseInput({ status: 'undone', labels: { ...baseInput().labels, status: '已撤销' } }))).toMatchObject({ tone: 'neutral', defaultOpen: false })
  })

  it('renders meta, new content as a single code node, and evidence lines', () => {
    const view = memoryChangeView(baseInput({
      evidence: [
        { source: '正文/第一章.md', quote: '他不敢下水' },
        { source: '来自对话', quote: '主角怕水' },
      ],
    }))
    const children = bodyChildren(view)
    expect(children[0]).toMatchObject({ type: 'text', tone: 'muted', text: '规则 · 明确 · 刚刚' })
    expect(children[1]).toMatchObject({ type: 'code', code: '主角怕水。', title: '新内容', wrap: true, maxLines: 22 })
    expect(children[2]).toMatchObject({ type: 'text', tone: 'muted', text: '依据' })
    expect(children[3]).toMatchObject({ type: 'text', tone: 'muted', text: '正文/第一章.md 他不敢下水' })
    expect(children[4]).toMatchObject({ type: 'text', tone: 'muted', text: '来自对话 主角怕水' })
  })

  it('renders before and after code nodes when updating existing content', () => {
    const view = memoryChangeView(baseInput({ before: '旧版本', after: '新版本' }))
    const codes = bodyChildren(view).filter((child) => child.type === 'code')
    expect(codes).toHaveLength(2)
    expect(codes[0]).toMatchObject({ code: '旧版本', title: '写入前' })
    expect(codes[1]).toMatchObject({ code: '新版本', title: '写入后' })
  })

  it('announces the failed message and the result note with live callouts', () => {
    const view = memoryChangeView(baseInput({ status: 'failed', failedMessage: '磁盘写入失败', note: '已重试', noteFailed: false }))
    const children = bodyChildren(view)
    const callouts = children.filter((child) => child.type === 'callout')
    expect(callouts[0]).toMatchObject({ tone: 'bad', text: '磁盘写入失败', live: 'assertive' })
    expect(callouts[1]).toMatchObject({ tone: 'info', text: '已重试', live: 'polite' })
    expect(children.some((child) => child.type === 'text' && child.text === '已重试')).toBe(false)
  })

  it('announces a rejected action note as an assertive bad callout', () => {
    const view = memoryChangeView(baseInput({ status: 'pending', note: '写入被拒绝', noteFailed: true }))
    expect(bodyChildren(view).find((child) => child.type === 'callout')).toMatchObject({ tone: 'bad', text: '写入被拒绝', live: 'assertive' })
  })

  it('keys the chat disclosure by status so a status change remounts it', () => {
    const keys = (['pending', 'applied', 'stale', 'failed', 'undone'] as const).map(memoryCardKey)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('renders confirm, undo, and back submits in one row with busy/disabled states', () => {
    const pendingRow = bodyChildren(memoryChangeView(baseInput({ canConfirm: true, canBack: true }))).find((child) => child.type === 'submit-row')
    expect(pendingRow).toBeTruthy()
    expect((pendingRow?.children ?? []).map((child) => child.type)).toEqual(['submit', 'submit'])
    const pending = (pendingRow?.children ?? []) as Node[]
    expect(pending[0]).toMatchObject({ id: MEMORY_ACTION.confirm, label: '确认写入', tone: 'primary', busy: false, disabled: false })
    expect(pending[1]).toMatchObject({ id: MEMORY_ACTION.back, label: '返回列表', disabled: false })

    const applyingRow = bodyChildren(memoryChangeView(baseInput({ busy: 'apply', canConfirm: true, canBack: true }))).find((child) => child.type === 'submit-row')
    const applying = (applyingRow?.children ?? []) as Node[]
    expect(applying.find((child) => child.id === MEMORY_ACTION.confirm)).toMatchObject({ label: '正在写入…', busy: true, disabled: true })
    expect(applying.find((child) => child.id === MEMORY_ACTION.back)).toMatchObject({ disabled: true })

    const appliedRow = bodyChildren(memoryChangeView(baseInput({ status: 'applied', canConfirm: false, canUndo: true, busy: 'undo' }))).find((child) => child.type === 'submit-row')
    const applied = (appliedRow?.children ?? []) as Node[]
    expect(applied.find((child) => child.id === MEMORY_ACTION.undo)).toMatchObject({ label: '正在撤销…', tone: 'neutral', busy: true, disabled: true })
    expect(applied.some((child) => child.id === MEMORY_ACTION.confirm)).toBe(false)

    const settled = bodyChildren(memoryChangeView(baseInput({ status: 'applied', canConfirm: false, canUndo: false })))
    expect(settled.some((child) => child.type === 'submit-row')).toBe(false)
    expect(settled.some((child) => child.type === 'submit')).toBe(false)
  })

  it('omits empty meta and evidence sections', () => {
    const children = bodyChildren(memoryChangeView(baseInput({ meta: [], evidence: [] })))
    expect(children.filter((child) => child.type === 'text')).toEqual([])
  })
})
