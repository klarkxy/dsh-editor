import type { DiffHunk, ViewNode } from '@klarkxy/dsh-deep-view/contracts'
import type { AuthorProposal } from '../../adapter.ts'
import type { MessageKey } from '../../i18n/index.ts'
import { displayTreeFileName } from '../../project-files.ts'
import { proposalDiffRows } from '../../model/proposal-diff.ts'
import {
  proposalBasisItems,
  proposalTargetBaselines,
  CHAPTER_STATE_LABEL_KEYS,
  CHAPTER_STATE_LABEL_ORDER,
  type ProposalPrepared,
} from '../../model/chat-proposal.ts'
import { literalText } from './copy.ts'

/*
 * 纯视图构建器：把编辑器卡片的状态翻译成 deep-view ViewNode。
 * 不读全局状态、不发 RPC；文案由调用方传入，动作 id 见下方常量表。
 */

export const WRITING_CHANGE_ACTION = {
  locate: 'writing-change:locate',
  undo: 'writing-change:undo',
  toggleDiff: 'writing-change:toggle-diff',
} as const

export const PROPOSAL_ACTION = {
  apply: 'proposal:apply',
  dismiss: 'proposal:dismiss',
  defer: 'proposal:defer',
  recheck: 'proposal:recheck',
  undo: 'proposal:undo',
} as const

export const APPROVAL_ACTION = {
  allowOnce: 'approval:allow-once',
  refuse: 'approval:refuse',
} as const

export const QUESTIONS_ACTION = {
  submit: 'questions:submit',
} as const

/** 多题切换器按钮的动作前缀：click 后由编辑器切到对应题目。 */
export const QUESTION_TAB_PREFIX = 'question-tab:'

export function questionTabAction(questionId: string): string {
  return `${QUESTION_TAB_PREFIX}${questionId}`
}

export type ViewTranslate = (key: MessageKey, params?: Record<string, string | number>) => string

const CALLOUT_TONES = new Set(['info', 'good', 'warn', 'bad'] as const)
export type CalloutTone = 'info' | 'good' | 'warn' | 'bad'

export function isCalloutTone(value: string): value is CalloutTone {
  return (CALLOUT_TONES as ReadonlySet<string>).has(value)
}

/** 多行动态文本按硬换行拼进一个 Markdown 段落，避免每个条目独占一个 stack 间距。 */
function linesText(lines: readonly string[]): string {
  return lines.map((line) => literalText(line)).join('  \n')
}

function mutedLines(lines: readonly string[]): ViewNode {
  return { type: 'text', tone: 'muted', text: linesText(lines) }
}

// ---- writing_change 写入回执卡 --------------------------------------------

export type WritingChangeViewInput = {
  status: 'applied' | 'undone'
  summary: string
  note: string
  noteTone: CalloutTone
  busy: boolean
  labels: {
    applied: string
    undone: string
    locate: string
    undo: string
    undoing: string
    viewDiff: string
  }
}

export function writingChangeView(input: WritingChangeViewInput): ViewNode {
  const children: ViewNode[] = [
    {
      type: 'badge',
      text: input.status === 'undone' ? input.labels.undone : input.labels.applied,
      tone: input.status === 'undone' ? 'neutral' : 'accent',
    },
  ]
  if (input.summary) children.push({ type: 'text', tone: 'muted', text: literalText(input.summary) })
  if (input.note) children.push({ type: 'callout', tone: input.noteTone, text: literalText(input.note), live: 'polite' })
  const actions: ViewNode[] = [
    { type: 'submit', id: WRITING_CHANGE_ACTION.locate, label: input.labels.locate, tone: 'neutral' },
  ]
  if (input.status === 'applied') {
    actions.push({
      type: 'submit',
      id: WRITING_CHANGE_ACTION.undo,
      label: input.busy ? input.labels.undoing : input.labels.undo,
      tone: 'neutral',
      busy: input.busy,
      disabled: input.busy,
    })
  }
  children.push({ type: 'submit-row', children: actions })
  children.push({ type: 'submit', id: WRITING_CHANGE_ACTION.toggleDiff, label: input.labels.viewDiff, tone: 'neutral' })
  return { type: 'stack', children }
}

// ---- proposal 文件修改建议卡 ----------------------------------------------

export type ProposalCardState = 'checking' | 'ready' | 'applying' | 'applied' | 'undoing' | 'undone' | 'expired' | 'ignored' | 'deferred'

export type ProposalViewInput = {
  proposal: AuthorProposal
  prepared: ProposalPrepared | null
  state: ProposalCardState
  note: string
  canRecheck: boolean
  canUndo: boolean
  t: ViewTranslate
}

function proposalKindBadge(proposal: AuthorProposal, t: ViewTranslate): string {
  if (proposal.kind === 'chapter_plan') return t('chat.chapterPlanBadge')
  if (proposal.kind === 'chapter_summary') return t('chat.chapterSummaryBadge')
  if ((proposal.kind === 'create' || proposal.kind === 'edit') && proposal.path.startsWith('大纲/')) return t('chat.outlineProposal')
  if (proposal.kind === 'create') return t('chat.createBadge')
  return ''
}

function proposalKindBody(proposal: AuthorProposal, prepared: ProposalPrepared | null, settled: boolean, t: ViewTranslate): ViewNode[] {
  if (proposal.kind === 'edit') {
    /* 进行中的编辑提案把可展开未改动段的编辑器 hunk 视图放在卡片下方；
       已结算的折叠卡在 deep-view disclosure 里用原生 diff 显示 hunk。 */
    if (!settled) return []
    const editPrepared = prepared?.kind === 'edit' ? prepared : null
    const before = editPrepared?.before ?? proposal.oldText
    const after = editPrepared?.after ?? proposal.newText
    return nativeDiffNodes(before, after)
  }
  if (proposal.kind === 'create') {
    const createPrepared = prepared?.kind === 'create' ? prepared : null
    const nodes: ViewNode[] = []
    if (createPrepared && createPrepared.missingDirectories.length) {
      nodes.push({ type: 'text', tone: 'muted', text: literalText(t('chat.missingDirs', { paths: createPrepared.missingDirectories.join('、') })) })
    }
    nodes.push({ type: 'code', code: proposal.text, title: t('chat.newFileContent'), wrap: true, maxLines: 22 })
    return nodes
  }
  if (proposal.kind === 'chapter_plan' || proposal.kind === 'chapter_summary') {
    const metaPrepared = prepared && (prepared.kind === 'chapter_plan' || prepared.kind === 'chapter_summary') ? prepared : null
    const fallback = proposal.kind === 'chapter_plan'
      ? proposal.beats.map((beat, index) => `${index + 1}. ${beat}`).join('\n')
      : CHAPTER_STATE_LABEL_ORDER.filter((key) => proposal.state[key]?.trim())
          .map((key) => `${t(CHAPTER_STATE_LABEL_KEYS[key])}：${proposal.state[key]}`).join('\n')
    return [
      { type: 'code', code: metaPrepared?.before ?? '', title: t('chat.metaBefore'), wrap: true, maxLines: 22 },
      { type: 'code', code: metaPrepared?.after ?? fallback, title: t('chat.metaAfter'), wrap: true, maxLines: 22 },
    ]
  }
  if (proposal.kind === 'split') {
    const splitPrepared = prepared?.kind === 'split' ? prepared : null
    return [
      { type: 'code', code: splitPrepared?.before ?? '', title: t('chat.splitBefore'), wrap: true, maxLines: 22 },
      { type: 'code', code: splitPrepared?.after ?? '', title: t('chat.splitAfter'), wrap: true, maxLines: 22 },
      mutedLines([
        `${t('chat.toNewFile')}${displayTreeFileName(proposal.newPath)}`,
        ...(splitPrepared ? [t('chat.splitChars', { head: splitPrepared.headChars, tail: splitPrepared.tailChars })] : []),
      ]),
    ]
  }
  if (proposal.kind === 'merge') {
    const mergePrepared = prepared?.kind === 'merge' ? prepared : null
    const nodes: ViewNode[] = [
      { type: 'text', text: literalText(`${displayTreeFileName(proposal.sourcePath)} → ${displayTreeFileName(proposal.path)}`) },
    ]
    if (mergePrepared) nodes.push({ type: 'text', text: literalText(t('chat.mergeChars', { pathChars: mergePrepared.pathChars, sourceChars: mergePrepared.sourceChars })) })
    nodes.push({ type: 'text', tone: 'muted', text: literalText(t('chat.mergeArchiveHint')) })
    return nodes
  }
  return [mutedLines(proposal.renames.map((rename) => `${displayTreeFileName(rename.from)} → ${displayTreeFileName(rename.to)}`))]
}

function nativeDiffNodes(before: string, after: string): ViewNode[] {
  const rows = proposalDiffRows(before, after)
  const hunks: DiffHunk[] = []
  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.kind !== 'hunk') continue
    const lines = row.hunk.lines.map((line) => {
      if (line.kind === 'add') added += 1
      if (line.kind === 'del') removed += 1
      return { type: line.kind, text: line.text }
    })
    hunks.push({
      header: `@@ -${row.hunk.oldStart},${row.hunk.oldLines} +${row.hunk.newStart},${row.hunk.newLines} @@`,
      lines,
    })
  }
  if (!hunks.length) return []
  return [{ type: 'diff', hunks, stat: { added, removed }, maxLines: 24 }]
}

function proposalReferenceNodes(proposal: AuthorProposal, t: ViewTranslate): ViewNode[] {
  const nodes: ViewNode[] = []
  const targets = proposalTargetBaselines(proposal)
  if (targets.length) {
    nodes.push(mutedLines([t('chat.proposalTarget'), ...targets.map((item) => displayTreeFileName(item.path))]))
  }
  const basis = proposalBasisItems(proposal)
  if (basis.length) {
    nodes.push(mutedLines([
      t('chat.proposalBasis'),
      ...basis.map((item) => {
        const label = item.label?.trim()
        return label ? `${label} · ${displayTreeFileName(item.path)}` : displayTreeFileName(item.path)
      }),
    ]))
  }
  return nodes
}

function proposalStatusNode(state: ProposalCardState, note: string): ViewNode | null {
  if (!note) return null
  if (state === 'expired') return { type: 'callout', tone: 'bad', text: literalText(note), live: 'assertive' }
  if (state === 'applied' || state === 'undone') return { type: 'callout', tone: 'good', text: literalText(note), live: 'polite' }
  if (state === 'checking' || state === 'applying' || state === 'undoing') return { type: 'callout', tone: 'info', text: literalText(note), live: 'polite' }
  return { type: 'text', tone: 'muted', text: literalText(note) }
}

function proposalActionNodes(input: ProposalViewInput): ViewNode[] {
  const { state, proposal, canRecheck, canUndo, t } = input
  const actions: ViewNode[] = []
  if (state === 'ready') {
    actions.push({
      type: 'submit-row',
      children: [
        { type: 'submit', id: PROPOSAL_ACTION.apply, label: t('chat.applyChanges'), tone: 'primary' },
        { type: 'submit', id: PROPOSAL_ACTION.dismiss, label: t('chat.discardProposal'), tone: 'neutral' },
        { type: 'submit', id: PROPOSAL_ACTION.defer, label: t('chat.defer'), tone: 'neutral' },
      ],
    })
  }
  const canRecheckNow = state === 'deferred' || (state === 'expired' && canRecheck)
  if (canRecheckNow) {
    actions.push({ type: 'submit', id: PROPOSAL_ACTION.recheck, label: t('chat.recheck'), tone: 'primary' })
  }
  const canUndoNow = state === 'applied' && proposal.kind === 'edit' && canUndo
  if (canUndoNow) {
    actions.push({ type: 'submit', id: PROPOSAL_ACTION.undo, label: t('chat.undoThis'), tone: 'neutral' })
  }
  return actions
}

export function proposalView(input: ProposalViewInput): { title?: string; view: ViewNode } {
  const { proposal, prepared, state, note, t } = input
  const settled = state === 'applied' || state === 'ignored' || state === 'deferred' || state === 'undone'
  const kindBadge = proposalKindBadge(proposal, t)
  const pathLabel = proposal.kind === 'renames'
    ? t('chat.fileCount', { count: proposal.renames.length })
    : displayTreeFileName(proposal.path)
  const body = proposalKindBody(proposal, prepared, settled, t)
  const references = proposalReferenceNodes(proposal, t)
  const actions = proposalActionNodes(input)

  if (settled) {
    const summary = [kindBadge, pathLabel, proposal.summary, note].filter(Boolean).join(' · ')
    const children: ViewNode[] = [...body, ...actions, ...references]
    return {
      view: {
        type: 'disclosure',
        summary,
        tone: 'neutral',
        defaultOpen: false,
        children: [{ type: 'stack', children }],
      },
    }
  }

  const children: ViewNode[] = []
  if (kindBadge) children.push({ type: 'badge', text: kindBadge, tone: 'neutral' })
  children.push({ type: 'text', tone: 'muted', text: literalText(pathLabel) })
  children.push(...body)
  children.push(...actions)
  const status = proposalStatusNode(state, note)
  if (status) children.push(status)
  children.push(...references)
  return { title: proposal.summary, view: { type: 'stack', children } }
}

// ---- 旧版只读提案卡 --------------------------------------------------------

export function legacyProposalView(input: { detail: string }): ViewNode {
  return { type: 'stack', children: [{ type: 'text', tone: 'muted', text: literalText(input.detail) }] }
}

// ---- 工具审批 / 回答问题 ---------------------------------------------------

export type ApprovalViewInput = {
  message: string
  note: string
  busy: boolean
  labels: { allowOnce: string; refuse: string }
}

export function approvalView(input: ApprovalViewInput): ViewNode {
  const children: ViewNode[] = [
    { type: 'text', text: literalText(input.message) },
    {
      type: 'submit-row',
      children: [
        { type: 'submit', id: APPROVAL_ACTION.allowOnce, label: input.labels.allowOnce, tone: 'primary', busy: input.busy, disabled: input.busy },
        { type: 'submit', id: APPROVAL_ACTION.refuse, label: input.labels.refuse, tone: 'neutral', busy: input.busy, disabled: input.busy },
      ],
    },
  ]
  if (input.note) children.push({ type: 'callout', tone: 'bad', text: literalText(input.note), live: 'assertive' })
  return { type: 'stack', children }
}

export type QuestionViewItem = {
  id: string
  header?: string
  question: string
  detail?: string
  options?: ReadonlyArray<{ label: string; description?: string }>
}

export type QuestionsViewInput = {
  questions: readonly QuestionViewItem[]
  /** 当前显示的问题 id；缺省用第一题。 */
  activeQuestionId?: string
  liveValues: Record<string, unknown>
  note: string
  busy: boolean
  t: ViewTranslate
}

/** 每个问题在 values.inputs 里的字段 id：选项题带一个自定义回答输入。 */
export function questionCustomInputId(questionId: string): string {
  return `${questionId}:custom`
}

/** 依据平面 answers / liveValues 判断某题是否已作答。 */
export function isQuestionAnswered(question: QuestionViewItem, values: Record<string, unknown>): boolean {
  const asText = (value: unknown) => typeof value === 'string' ? value.trim() : ''
  if (question.options?.length) {
    return asText(values[questionCustomInputId(question.id)]) !== '' || asText(values[question.id]) !== ''
  }
  return asText(values[question.id]) !== ''
}

function questionPanelNodes(question: QuestionViewItem, t: ViewTranslate): ViewNode[] {
  const children: ViewNode[] = []
  if (question.header) children.push({ type: 'text', tone: 'muted', text: literalText(question.header) })
  children.push({ type: 'text', text: literalText(question.question) })
  if (question.detail) children.push({ type: 'text', tone: 'muted', text: literalText(question.detail) })
  if (question.options?.length) {
    children.push({
      type: 'choice',
      id: question.id,
      label: '',
      value: '',
      options: question.options.map((option) => ({
        label: option.label,
        ...(option.description ? { description: option.description } : {}),
      })),
    })
    children.push({
      type: 'input',
      id: questionCustomInputId(question.id),
      label: t('chat.customAnswer'),
      value: '',
    })
  } else {
    children.push({
      type: 'input',
      id: question.id,
      label: t('chat.customAnswer'),
      value: '',
    })
  }
  return children
}

export function questionsView(input: QuestionsViewInput): ViewNode {
  const { questions, liveValues, t } = input
  const children: ViewNode[] = []
  if (questions.length > 1) {
    const activeId = input.activeQuestionId && questions.some((question) => question.id === input.activeQuestionId)
      ? input.activeQuestionId
      : questions[0]!.id
    /* 切换器由编辑器驱动（deep-view tabs 自己保存活动序号）；活动题切换只改
       when 可见性，隐藏题的输入仍留在 viewInputs 里，提交时答案不丢。 */
    children.push({
      type: 'submit-row',
      children: questions.map((question, index) => {
        const base = t('chat.questionTab', { index: index + 1 })
        const answered = isQuestionAnswered(question, liveValues)
        return {
          type: 'submit',
          id: questionTabAction(question.id),
          label: answered ? `${base} ✓` : base,
          tone: question.id === activeId ? 'primary' : 'neutral',
        }
      }),
    })
    for (const question of questions) {
      children.push({
        type: 'stack',
        when: question.id === activeId,
        children: questionPanelNodes(question, t),
      })
    }
  } else if (questions.length === 1) {
    children.push({ type: 'stack', children: questionPanelNodes(questions[0]!, t) })
  }
  children.push({
    type: 'submit',
    id: QUESTIONS_ACTION.submit,
    label: input.busy ? t('chat.submitting') : t('chat.submitAllAnswers'),
    tone: 'primary',
    busy: input.busy,
    disabled: input.busy,
  })
  if (input.note) children.push({ type: 'callout', tone: 'bad', text: literalText(input.note), live: 'assertive' })
  return { type: 'stack', children }
}

// ---- 作品上下文回执 --------------------------------------------------------

export type ContextReceiptViewInput = {
  summary: string
  lines: readonly string[]
  scan?: string
}

export function contextReceiptView(input: ContextReceiptViewInput): ViewNode {
  const children: ViewNode[] = []
  if (input.lines.length) {
    children.push({ type: 'text', tone: 'muted', text: input.lines.map((line) => `- ${literalText(line)}`).join('\n') })
  }
  if (input.scan) children.push({ type: 'text', tone: 'muted', text: literalText(input.scan) })
  return { type: 'disclosure', summary: input.summary, tone: 'neutral', defaultOpen: false, children }
}
