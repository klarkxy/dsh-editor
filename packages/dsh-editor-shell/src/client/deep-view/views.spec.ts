import { describe, expect, it } from 'vitest'
import type { ViewNode } from '@klarkxy/dsh-deep-view/contracts'
import { uiEn, uiZh } from '@klarkxy/dsh-deep-view/copy'
import type { AuthorProposal } from '../../adapter.ts'
import { t } from '../../i18n/index.ts'
import { deepViewCopy, literalText } from './copy.ts'
import {
  APPROVAL_ACTION,
  PROPOSAL_ACTION,
  QUESTIONS_ACTION,
  WRITING_CHANGE_ACTION,
  approvalView,
  contextReceiptView,
  isQuestionAnswered,
  legacyProposalView,
  proposalView,
  questionCustomInputId,
  questionTabAction,
  questionsView,
  writingChangeView,
  type ProposalCardState,
  type ProposalViewInput,
} from './views.ts'

type Node = ViewNode & { children?: Node[] }

function kids(node: ViewNode | undefined): Node[] {
  return (node?.children ?? []) as Node[]
}

function types(node: ViewNode): string[] {
  return kids(node).map((child) => child.type)
}

function submitNodes(node: ViewNode): Node[] {
  const out: Node[] = []
  for (const child of kids(node)) {
    if (child.type === 'submit') out.push(child)
    else if (child.type === 'submit-row' || child.type === 'stack') out.push(...submitNodes(child))
  }
  return out
}

function submitIds(node: ViewNode): string[] {
  return submitNodes(node).map((node) => String(node.id))
}

function submitById(node: ViewNode, id: string): Node | undefined {
  return submitNodes(node).find((child) => child.id === id)
}

const writingLabels = {
  applied: '已写入',
  undone: '已撤销',
  locate: '定位',
  undo: '撤销',
  undoing: '正在撤销…',
  viewDiff: '查看改动',
  hideDiff: '隐藏改动',
}

const proposalBase = {
  marker: 'dsh-editor.proposal' as const,
  version: 1 as const,
  summary: '润色开头',
  path: '正文/第一章.md',
  oldText: '旧句子\n共同行',
  newText: '新句子\n共同行',
}

function editProposal(overrides: Partial<typeof proposalBase> = {}): AuthorProposal {
  return { ...proposalBase, kind: 'edit', ...overrides }
}

function proposalInput(proposal: AuthorProposal, overrides: Partial<ProposalViewInput> = {}): ProposalViewInput {
  return {
    proposal,
    prepared: null,
    state: 'ready',
    note: '可以应用',
    canRecheck: false,
    canUndo: false,
    t,
    ...overrides,
  }
}

describe('writingChangeView', () => {
  it('shows applied badge, summary, locate, undo, and view-diff actions', () => {
    const view = writingChangeView({
      status: 'applied',
      summary: '改写了开头',
      note: '',
      noteTone: 'info',
      busy: false,
      diffOpen: false,
      labels: writingLabels,
    })
    expect(view.type).toBe('stack')
    const [badge, summary, ...rest] = kids(view)
    expect(badge).toMatchObject({ type: 'badge', text: '已写入', tone: 'accent' })
    expect(summary).toMatchObject({ type: 'text', tone: 'muted', text: '改写了开头' })
    expect(rest.map((child) => child.type)).toEqual(['submit-row', 'submit'])
    const row = kids(rest[0])
    expect(row.map((child) => child.id)).toEqual([
      WRITING_CHANGE_ACTION.locate,
      WRITING_CHANGE_ACTION.undo,
    ])
    expect(row[1]).toMatchObject({ label: '撤销', tone: 'neutral', busy: false, disabled: false })
    expect(rest[1]).toMatchObject({ id: WRITING_CHANGE_ACTION.toggleDiff, label: '查看改动', tone: 'neutral' })
    expect(submitIds(view)).toEqual([
      WRITING_CHANGE_ACTION.locate,
      WRITING_CHANGE_ACTION.undo,
      WRITING_CHANGE_ACTION.toggleDiff,
    ])
  })

  it('hides undo when undone and keeps the note tone', () => {
    const view = writingChangeView({
      status: 'undone',
      summary: '',
      note: '文件已被其它修改',
      noteTone: 'bad',
      busy: false,
      diffOpen: false,
      labels: writingLabels,
    })
    const children = kids(view)
    expect(children[0]).toMatchObject({ type: 'badge', text: '已撤销', tone: 'neutral' })
    expect(children.some((child) => child.type === 'text')).toBe(false)
    expect(children[1]).toMatchObject({ type: 'callout', tone: 'bad', text: '文件已被其它修改', live: 'polite' })
    expect(submitIds(view)).toEqual([WRITING_CHANGE_ACTION.locate, WRITING_CHANGE_ACTION.toggleDiff])
  })

  it('locks the undo submit while busy', () => {
    const view = writingChangeView({
      status: 'applied',
      summary: '',
      note: '',
      noteTone: 'info',
      busy: true,
      diffOpen: false,
      labels: writingLabels,
    })
    const undo = submitById(view, WRITING_CHANGE_ACTION.undo)
    expect(undo).toMatchObject({ label: '正在撤销…', busy: true, disabled: true })
  })

  it('switches the diff toggle label with the open state', () => {
    const base = {
      status: 'applied' as const,
      summary: '',
      note: '',
      noteTone: 'info' as const,
      busy: false,
      labels: writingLabels,
    }
    expect(submitById(writingChangeView({ ...base, diffOpen: false }), WRITING_CHANGE_ACTION.toggleDiff))
      .toMatchObject({ label: '查看改动' })
    expect(submitById(writingChangeView({ ...base, diffOpen: true }), WRITING_CHANGE_ACTION.toggleDiff))
      .toMatchObject({ label: '隐藏改动' })
  })

  it('escapes markdown metacharacters in dynamic text', () => {
    const view = writingChangeView({
      status: 'applied',
      summary: '# *标题* [链接](x)',
      note: '',
      noteTone: 'info',
      busy: false,
      diffOpen: false,
      labels: writingLabels,
    })
    expect(kids(view)[1]?.text).toBe(literalText('# *标题* [链接](x)'))
    expect(String(kids(view)[1]?.text)).toContain('\\#')
  })
})

describe('proposalView', () => {
  it('renders an active edit proposal with title, path, and ready actions', () => {
    const { title, view } = proposalView(proposalInput(editProposal()))
    expect(title).toBe('润色开头')
    expect(view.type).toBe('stack')
    const children = kids(view)
    expect(children.find((child) => child.type === 'badge')).toBeUndefined()
    expect(children.find((child) => child.type === 'text' && child.tone === 'muted')).toBeTruthy()
    expect(children.some((child) => child.type === 'code' || child.type === 'diff')).toBe(false)
    expect(submitIds(view)).toEqual([PROPOSAL_ACTION.apply, PROPOSAL_ACTION.dismiss, PROPOSAL_ACTION.defer])
    const row = children.find((child) => child.type === 'submit-row')
    expect(row).toBeTruthy()
    expect(kids(row).map((child) => child.id)).toEqual([PROPOSAL_ACTION.apply, PROPOSAL_ACTION.dismiss, PROPOSAL_ACTION.defer])
    expect(submitById(view, PROPOSAL_ACTION.apply)).toMatchObject({ tone: 'primary' })
    expect(children.find((child) => child.type === 'callout')).toBeUndefined()
  })

  it('adds the outline badge and missing-directory note for create proposals', () => {
    const create: AuthorProposal = {
      marker: 'dsh-editor.proposal',
      version: 1,
      kind: 'create',
      summary: '新建人物卡',
      path: '大纲/林舟.md',
      text: '# 林舟',
    }
    const { view } = proposalView(proposalInput(create, {
      prepared: { kind: 'create', text: '# 林舟', missingDirectories: ['大纲/人物'] },
    }))
    expect(kids(view)[0]).toMatchObject({ type: 'badge', tone: 'neutral', text: t('chat.outlineProposal') })
    expect(kids(view).some((child) => child.type === 'text' && String(child.text).includes('大纲/人物'))).toBe(true)
    expect(kids(view).find((child) => child.type === 'code')).toMatchObject({ code: '# 林舟', title: t('chat.newFileContent') })
  })

  it('offers recheck on expired failures only when recoverable', () => {
    const recoverable = proposalView(proposalInput(editProposal(), { state: 'expired', canRecheck: true, note: '文件已变化' }))
    expect(kids(recoverable.view).find((child) => child.type === 'callout')).toMatchObject({ tone: 'bad', text: '文件已变化', live: 'assertive' })
    expect(submitIds(recoverable.view)).toEqual([PROPOSAL_ACTION.recheck])
    const stale = proposalView(proposalInput(editProposal(), { state: 'expired', canRecheck: false, note: '文件已变化' }))
    expect(submitIds(stale.view)).toEqual([])
  })

  it('uses an info callout while applying and locks nothing beyond note', () => {
    const { view } = proposalView(proposalInput(editProposal(), { state: 'applying', note: '正在应用…' }))
    expect(kids(view).find((child) => child.type === 'callout')).toMatchObject({ tone: 'info', text: '正在应用…', live: 'polite' })
    expect(submitIds(view)).toEqual([])
  })

  it('renders settled proposals as a closed disclosure without a card title', () => {
    const { title, view } = proposalView(proposalInput(editProposal(), {
      state: 'deferred',
      note: '已推迟',
    }))
    expect(title).toBeUndefined()
    expect(view).toMatchObject({ type: 'disclosure', tone: 'neutral', defaultOpen: false })
    expect(String(view.summary)).toContain('润色开头')
    expect(String(view.summary)).toContain('已推迟')
    expect(String(view.summary)).toContain('第一章')
    const body = kids(view)[0] as Node
    expect(body.type).toBe('stack')
    expect(submitIds(body)).toEqual([PROPOSAL_ACTION.recheck])
  })

  it('leaves the settled edit diff to the host ProposalDiffView and keeps undo when undoable', () => {
    const withUndo = proposalView(proposalInput(editProposal(), {
      state: 'applied',
      note: '已应用',
      canUndo: true,
    }))
    const body = kids(withUndo.view)[0] as Node
    /* 已结算编辑提案与进行中一致：hunk 视图（含「展开未改动的 N 行」）在卡片旁渲染，
       deep-view 视图不再携带原生 diff。 */
    expect(kids(body).some((child) => child.type === 'diff' || child.type === 'code')).toBe(false)
    expect(submitIds(body)).toEqual([PROPOSAL_ACTION.undo])
    const noUndo = proposalView(proposalInput(editProposal(), { state: 'applied', note: '已应用', canUndo: false }))
    expect(submitIds(kids(noUndo.view)[0] as Node)).toEqual([])
  })

  it('keeps ignored proposals reference-free and action-free', () => {
    const { view } = proposalView(proposalInput(editProposal(), { state: 'ignored', note: '已忽略' }))
    const body = kids(view)[0] as Node
    expect(submitIds(body)).toEqual([])
    expect(view).toMatchObject({ type: 'disclosure', defaultOpen: false })
  })

  it('renders chapter plan beats and chapter summary state in before/after code nodes', () => {
    const plan: AuthorProposal = {
      marker: 'dsh-editor.proposal',
      version: 1,
      kind: 'chapter_plan',
      summary: '第一章章纲',
      path: '大纲/第一章.md',
      sourceVersion: 'v1',
      beats: ['开场', '冲突'],
    }
    const planView = proposalView(proposalInput(plan))
    const planCodes = kids(planView.view).filter((child) => child.type === 'code')
    expect(planCodes).toHaveLength(2)
    expect(planCodes[0]).toMatchObject({ code: '', title: t('chat.metaBefore') })
    expect(planCodes[1]?.code).toBe('1. 开场\n2. 冲突')
    expect(kids(planView.view).find((child) => child.type === 'badge')).toMatchObject({ text: t('chat.chapterPlanBadge') })

    const summary: AuthorProposal = {
      marker: 'dsh-editor.proposal',
      version: 1,
      kind: 'chapter_summary',
      summary: '第一章小结',
      path: '大纲/第一章.md',
      sourceVersion: 'v1',
      state: { now: '写完了', where: '书房', open: '还有悬念' },
    }
    const summaryView = proposalView(proposalInput(summary))
    const summaryCodes = kids(summaryView.view).filter((child) => child.type === 'code')
    expect(summaryCodes[1]?.code).toBe(`${t('chapterMeta.stateNow')}：写完了\n${t('chapterMeta.stateWhere')}：书房\n${t('chapterMeta.stateOpen')}：还有悬念`)
  })

  it('renders split, merge, and renames metadata', () => {
    const split: AuthorProposal = {
      marker: 'dsh-editor.proposal',
      version: 1,
      kind: 'split',
      summary: '拆章',
      path: '正文/第一章.md',
      anchor: '## 第二节',
      newPath: '正文/第二章.md',
    }
    const splitView = proposalView(proposalInput(split))
    expect(kids(splitView.view).filter((child) => child.type === 'code')).toHaveLength(2)
    expect(kids(splitView.view).some((child) => child.type === 'text' && String(child.text).includes('第二章'))).toBe(true)

    const merge: AuthorProposal = {
      marker: 'dsh-editor.proposal',
      version: 1,
      kind: 'merge',
      summary: '合并',
      path: '正文/第一章.md',
      sourcePath: '正文/草稿.md',
    }
    const mergeView = proposalView(proposalInput(merge))
    expect(kids(mergeView.view).some((child) => child.type === 'text' && String(child.text).includes('草稿'))).toBe(true)
    expect(kids(mergeView.view).some((child) => child.type === 'text' && String(child.text).includes(literalText(t('chat.mergeArchiveHint'))))).toBe(true)

    const renames: AuthorProposal = {
      marker: 'dsh-editor.proposal',
      version: 1,
      kind: 'renames',
      summary: '改名',
      renames: [{ from: '正文/一.md', to: '正文/甲.md' }],
    }
    const renameView = proposalView(proposalInput(renames))
    expect(kids(renameView.view).some((child) => child.type === 'text' && String(child.text).includes('甲'))).toBe(true)
    const renamedSettled = proposalView(proposalInput(renames, { state: 'applied', note: '已应用' }))
    expect(String(renamedSettled.view.summary)).toContain(t('chat.fileCount', { count: 1 }))
  })

  it('lists target baselines and basis references for V2 proposals', () => {
    const v2: AuthorProposal = {
      marker: 'dsh-editor.proposal',
      version: 2,
      kind: 'edit',
      summary: '补写',
      path: '正文/第一章.md',
      oldText: 'a',
      newText: 'b',
      targetVersion: 'tv1',
      basis: [{ path: '大纲/第一章.md', version: 'bv1', label: '章纲' }],
    }
    const { view } = proposalView(proposalInput(v2))
    expect(kids(view).some((child) => child.type === 'text' && String(child.text).includes(t('chat.proposalTarget')))).toBe(true)
    const basisLine = kids(view).find((child) => child.type === 'text' && String(child.text).includes('章纲'))
    expect(String(basisLine?.text)).toContain('大纲/第一章')
  })

  it('exposes only the expected action ids for every state', () => {
    const states: ProposalCardState[] = ['checking', 'ready', 'applying', 'applied', 'undoing', 'undone', 'expired', 'ignored', 'deferred']
    for (const state of states) {
      const { view } = proposalView(proposalInput(editProposal(), { state, canRecheck: true, canUndo: true, note: '' }))
      const ids = view.type === 'disclosure' ? submitIds(kids(view)[0] as Node) : submitIds(view)
      const allowed = new Set<string>(Object.values(PROPOSAL_ACTION))
      expect(ids.every((id) => allowed.has(id))).toBe(true)
    }
  })
})

describe('legacyProposalView', () => {
  it('renders muted escaped detail text', () => {
    const view = legacyProposalView({ detail: '已应用 *旧* 提案' })
    expect(view.type).toBe('stack')
    expect(kids(view)[0]).toMatchObject({ type: 'text', tone: 'muted' })
    expect(String(kids(view)[0]?.text)).toContain('\\*旧\\*')
  })
})

describe('approvalView', () => {
  it('renders the message, both submits in one row, and an assertive bad note', () => {
    const view = approvalView({ message: '运行 command', note: '已过期', busy: false, labels: { allowOnce: '允许一次', refuse: '拒绝' } })
    expect(types(view)).toEqual(['text', 'submit-row', 'callout'])
    const row = kids(view)[1] as Node
    const buttons = kids(row)
    expect(buttons[0]).toMatchObject({ type: 'submit', id: APPROVAL_ACTION.allowOnce, tone: 'primary', label: '允许一次', disabled: false })
    expect(buttons[1]).toMatchObject({ type: 'submit', id: APPROVAL_ACTION.refuse, tone: 'neutral', label: '拒绝' })
    expect(view.children?.[2]).toMatchObject({ type: 'callout', tone: 'bad', text: '已过期', live: 'assertive' })
    expect(submitIds(view)).toEqual([APPROVAL_ACTION.allowOnce, APPROVAL_ACTION.refuse])
  })

  it('locks both submits while busy', () => {
    const view = approvalView({ message: 'm', note: '', busy: true, labels: { allowOnce: '允许', refuse: '拒绝' } })
    expect(submitNodes(view).every((child) => child.busy === true && child.disabled === true)).toBe(true)
  })
})

describe('questionsView', () => {
  const question = {
    id: 'q1',
    header: '第 1 节',
    question: '主角的选择？',
    detail: '正面回答即可',
    options: [{ label: '坚持', description: '继续推进' }, { label: '放弃' }],
  }

  it('renders a single question with choice and custom input nodes', () => {
    const view = questionsView({ questions: [question], liveValues: {}, note: '', busy: false, t })
    const panel = kids(view)[0] as Node
    const children = kids(panel)
    expect(children.find((child) => child.type === 'text' && child.text === '主角的选择？')).toBeTruthy()
    const choice = children.find((child) => child.type === 'choice')
    expect(choice).toMatchObject({ id: 'q1', value: '', label: '' })
    expect(choice?.options).toEqual([{ label: '坚持', description: '继续推进' }, { label: '放弃' }])
    const input = children.find((child) => child.type === 'input' && child.id === questionCustomInputId('q1'))
    expect(input).toMatchObject({
      type: 'input',
      label: t('chat.customAnswerFor', { question: '主角的选择？' }),
      placeholder: t('chat.customAnswer'),
    })
    expect(submitIds(view)).toEqual([QUESTIONS_ACTION.submit])
    expect(view.children?.[1]).toMatchObject({ id: QUESTIONS_ACTION.submit, tone: 'primary' })
  })

  it('renders a free-text question as a single input keyed by question id', () => {
    const freeText = { id: 'q2', question: '补充要求？' }
    const view = questionsView({ questions: [freeText], liveValues: {}, note: '还有未答', busy: true, t })
    const panel = kids(view)[0] as Node
    expect(kids(panel).find((child) => child.type === 'input')).toMatchObject({
      id: 'q2',
      label: t('chat.customAnswerFor', { question: '补充要求？' }),
      placeholder: t('chat.customAnswer'),
    })
    expect(view.children?.[1]).toMatchObject({ id: QUESTIONS_ACTION.submit, busy: true, disabled: true, label: t('chat.submitting') })
    expect(view.children?.[2]).toMatchObject({ type: 'callout', tone: 'bad', text: '还有未答', live: 'assertive' })
  })

  it('uses an editor-driven submit-row switcher for multiple questions and marks answered tabs from live values', () => {
    const questions = [
      question,
      { id: 'q2', question: '标题？' },
    ]
    const view = questionsView({
      questions,
      activeQuestionId: 'q1',
      liveValues: { q2: '第一章' },
      note: '',
      busy: false,
      t,
    })
    const [switcher, first, second, submit] = kids(view)
    expect(switcher).toMatchObject({ type: 'submit-row' })
    const tabs = kids(switcher)
    expect(tabs.map((tab) => tab.id)).toEqual([questionTabAction('q1'), questionTabAction('q2')])
    expect(tabs[0]).toMatchObject({ type: 'submit', tone: 'primary', label: t('chat.questionTab', { index: 1 }) })
    expect(tabs[1]).toMatchObject({ type: 'submit', tone: 'neutral', label: `${t('chat.questionTab', { index: 2 })} ✓` })
    expect(first).toMatchObject({ type: 'stack', when: true })
    expect(second).toMatchObject({ type: 'stack', when: false })
    /* 隐藏题仍留在视图里：只有 when 为 false，输入节点照旧在 viewInputs 中，
       切换标签不会丢掉这一题的答案。 */
    expect(kids(first).find((child) => child.type === 'choice')).toMatchObject({ id: 'q1' })
    expect(kids(second).find((child) => child.type === 'input')).toMatchObject({ id: 'q2' })
    expect(submitIds(view)).toEqual([questionTabAction('q1'), questionTabAction('q2'), QUESTIONS_ACTION.submit])
    expect(submit).toMatchObject({ id: QUESTIONS_ACTION.submit, tone: 'primary' })
  })

  it('moves the visible panel and primary tone to the active question and falls back to the first', () => {
    const questions = [
      question,
      { id: 'q2', question: '标题？' },
    ]
    const switched = questionsView({ questions, activeQuestionId: 'q2', liveValues: {}, note: '', busy: false, t })
    const tabs = kids(kids(switched)[0] as Node)
    expect(tabs.map((tab) => tab.tone)).toEqual(['neutral', 'primary'])
    expect(kids(switched).slice(1, 3).map((panel) => panel.when)).toEqual([false, true])

    const fallback = questionsView({ questions, activeQuestionId: 'missing', liveValues: {}, note: '', busy: false, t })
    expect(kids(kids(fallback)[0] as Node).map((tab) => tab.tone)).toEqual(['primary', 'neutral'])
    expect(kids(fallback).slice(1, 3).map((panel) => panel.when)).toEqual([true, false])
  })

  it('treats option choices and custom answers as answered questions', () => {
    expect(isQuestionAnswered(question, {})).toBe(false)
    expect(isQuestionAnswered(question, { q1: '坚持' })).toBe(true)
    expect(isQuestionAnswered(question, { [questionCustomInputId('q1')]: '另写一句' })).toBe(true)
    expect(isQuestionAnswered({ id: 'q9', question: '自由作答' }, { q9: '写了' })).toBe(true)
  })
})

describe('contextReceiptView', () => {
  it('renders a closed neutral disclosure with bulleted lines and scan text', () => {
    const view = contextReceiptView({ summary: '已注入 2 份作品资料', lines: ['第一章.md · 120 字', '人物*林舟*'], scan: '已扫描 3 份' })
    expect(view).toMatchObject({ type: 'disclosure', tone: 'neutral', defaultOpen: false, summary: '已注入 2 份作品资料' })
    const children = kids(view)
    expect(children[0]).toMatchObject({ type: 'text', tone: 'muted' })
    expect(String(children[0]?.text)).toContain(`- ${literalText('第一章.md')}`)
    expect(String(children[0]?.text)).toContain(literalText('人物*林舟*'))
    expect(children[1]).toMatchObject({ type: 'text', tone: 'muted', text: literalText('已扫描 3 份') })
  })

  it('omits empty line lists and optional scan', () => {
    const view = contextReceiptView({ summary: '空', lines: [], scan: undefined })
    expect(kids(view)).toEqual([])
  })
})

describe('deepViewCopy', () => {
  it('maps widget keys through the deep-view copy tables', () => {
    expect(deepViewCopy('zh').t('Copy')).toBe(uiZh.copy)
    expect(deepViewCopy('en').t('Copy')).toBe(uiEn.copy)
    expect(deepViewCopy('zh').t('View')).toBe(uiZh.view)
    expect(deepViewCopy('en').t('Expand')).toBe(uiEn.expand)
    expect(deepViewCopy('zh').labels.code.copyLabel).toBe(uiZh.copy)
    expect(deepViewCopy('en').labels.footnotes).toBe(uiEn.footnotes)
  })

  it('falls back to the key for unknown entries and interpolates params', () => {
    expect(deepViewCopy('zh').t('Unknown key')).toBe('Unknown key')
    expect(deepViewCopy('en').t('{n} selected: {values}', { n: 2, values: 'A, B' })).toBe('2 selected: A, B')
    expect(deepViewCopy('zh').t('{n} selected: {values}', { n: 2 })).toContain('{values}')
  })

  it('escapes markdown syntax in literalText', () => {
    expect(literalText('# 标题 [x](y) *z*')).toBe('\\# 标题 \\[x\\]\\(y\\) \\*z\\*')
    expect(literalText('plain text')).toBe('plain text')
  })
})
