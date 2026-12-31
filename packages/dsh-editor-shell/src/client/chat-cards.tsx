import {
  Fragment,
  memo,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Box,
  Flex,
  IconButton,
  Text,
} from '../ui/index.ts'
import {
  answerApproval,
  answerQuestions,
  isLegacyProposalResult,
  type ChatRow,
  type PendingInteraction,
  type QuestionAnswerItem,
} from '../adapter.ts'
import type { ProjectContextReceiptBundle } from 'dsh-editor-workbench/contracts'
import type { ShellMessageCardContext, ShellMessageCardRegistry } from '../seats.ts'
import { Markdown } from './markdown.tsx'
import { CrossIcon } from './icons.tsx'
import { ActivityDots } from './ui/index.ts'
import { Disclosure } from '../ui/disclosure.tsx'
import { DeepViewCard, DeepViewRoot } from './deep-view/host.tsx'
import {
  APPROVAL_ACTION,
  QUESTIONS_ACTION,
  QUESTION_TAB_PREFIX,
  approvalView,
  contextReceiptView,
  isQuestionAnswered,
  questionCustomInputId,
  questionsView,
} from './deep-view/views.ts'
import { t, type Locale } from '../i18n/index.ts'
import { WritingChangeCard } from './chat-writing-change.tsx'
import { LegacyProposalCard } from './chat-proposal.tsx'
import { ChatSecretText } from './chat-secret-text.tsx'
import { displayTreeFileName } from '../project-files.ts'
import type { ShellContext } from './shared.ts'

import {
  clusterChatRows,
  isChatStepRow,
  messageCardFor,
  processDetailRows,
  stepPreview,
  toolStepTitle,
  turnProcessLabel,
} from '../model/chat-cards.ts'
import type { SettingsRenderSlot } from './settings-plugins.tsx'
import type { EditorSessionReference } from '../dsh-compat.ts'
import { parseQuotedUserSlices } from '../model/chat-quotes.ts'
import { projectSecretSegments, scanSecretSegments } from '../model/secret-mask.ts'

/** DSH DisclosureRow：14px 标记 + 标题 + · + 摘要；作为 Disclosure summary 的行内容，箭头由 Disclosure 提供（样式里移到行尾）。 */
export function ChatStepHead(props: {
  label: ReactNode
  preview?: string
  tone?: 'muted' | 'ok' | 'error' | 'recovered'
  busy?: boolean
}) {
  const color = props.tone === 'error' ? 'red' : 'gray'
  const status = props.tone === 'error' ? 'error' : props.tone === 'ok' || props.tone === 'recovered' ? 'ok' : 'muted'
  return (
    <Flex align="center" gap="2" className="chat-step-head" minWidth="0" width="100%">
      <span className="chat-step-mark" aria-hidden="true">
        {props.busy
          ? <ActivityDots variant="typing" />
          : <span className={`chat-step-status is-${status}${status === 'error' ? ' chat-step-error-dot' : ''}`} />}
      </span>
      <Text size="2" color={color} className="chat-step-label" wrap="nowrap">
        {props.label}
      </Text>
      {props.preview ? <Fragment>
        <span className="chat-step-dot" aria-hidden="true" />
        <Text size="1" color={color} className="chat-step-preview" wrap="nowrap">
          {props.preview}
        </Text>
      </Fragment> : null}
    </Flex>
  )
}

export function ChatEntry(props: {
  as?: 'article' | 'details'
  className: string
  children?: ReactNode
  open?: boolean
  role?: string
  enter?: boolean
  'aria-live'?: 'polite' | 'off'
  'data-turn-seq'?: number
}) {
  /* 入场判定只在挂载时冻结一次(与原 Motion 变体行为一致):历史行完全不动画,
     之后 enter prop 翻转也不会重播;动画本体是纯 CSS 的 .chat-row-enter,
     reduced-motion 由全局媒体查询接管。 */
  const animate = useRef(props.enter !== false)
  const className = animate.current ? `${props.className} chat-row-enter` : props.className
  const Tag = props.as === 'details' ? 'details' : 'article'
  return (
    <Tag
      className={className}
      {...(props.as === 'details' ? { open: props.open } : {})}
      role={props.role}
      aria-live={props['aria-live']}
      data-turn-seq={props['data-turn-seq']}>
      {props.children}
    </Tag>
  );
}

export function ChatStepItem(props: {
  className: string
  label: ReactNode
  preview?: string
  tone?: 'muted' | 'ok' | 'error' | 'recovered'
  expandable?: boolean
  busy?: boolean
  live?: boolean
  /** §5：失败的执行记录默认展开。 */
  defaultOpen?: boolean
  role?: string
  children?: ReactNode
}) {
  const className = `chat-row chat-step ${props.className}`
  if (!props.expandable) {
    return (
      <div className={className}>
        <ChatStepHead busy={props.busy} tone={props.tone} label={props.label} preview={props.preview} />
      </div>
    )
  }
  return (
    <div className={className} role={props.role} aria-live={props.live ? 'polite' : undefined}>
      <Disclosure
        className="chat-step-disclosure"
        defaultOpen={props.defaultOpen}
        summary={<ChatStepHead busy={props.busy} tone={props.tone} label={props.label} preview={props.preview} />}>
        {props.children ? <div className="chat-step-body">{props.children}</div> : null}
      </Disclosure>
    </div>
  )
}


export function ChatStepFromRow({ row }: { row: ChatRow; running?: boolean }) {
  if (row.role === 'thinking') {
    return (
      <ChatStepItem
        className="thinking"
        expandable={Boolean(row.text)}
        tone="muted"
        label={t('chat.think')}>
        {row.text}
      </ChatStepItem>
    )
  }
  const failed = Boolean(row.error && !row.recovered)
  const body = Boolean(row.reason || row.content)
  return (
    <ChatStepItem
      className={row.error ? (row.recovered ? 'tool recovered' : 'tool error') : 'tool'}
      expandable={body}
      defaultOpen={failed}
      tone={failed ? 'error' : 'ok'}
      role={failed ? 'status' : undefined}
      label={toolStepTitle(row)}
      preview={row.object}>
      {row.reason ? <Text as="p" size="1" color={failed ? 'red' : 'gray'} className="tool-error-reason">
        {row.reason}
      </Text> : null}
      {row.content ? <pre className="chat-step-code">
        {row.content}
      </pre> : null}
    </ChatStepItem>
  )
}

/** Live turn: 单行 Disclosure 标着「运行中」，步骤保持展开直到回合结束。 */
export function ChatProcessStack(props: { children?: ReactNode; enter?: boolean; 'data-turn-seq'?: number }) {
  return (
    <ChatEntry className="chat-row chat-process-stack" enter={props.enter} data-turn-seq={props['data-turn-seq']}>
      <Disclosure
        defaultOpen
        summary={<span className="chat-process-label">
          {t('chat.stepRunning')}
        </span>}>
        {props.children}
      </Disclosure>
    </ChatEntry>
  )
}

/** Settled DSH compact turn-process：单行 Disclosure，显示真实完成/失败状态，失败默认展开（§5）。 */
export function ChatProcessBlock(props: {
  rows: ChatRow[]
  enter?: boolean
  'data-turn-seq'?: number
}) {
  const failed = props.rows.some((row) => row.error && !row.recovered)
  const tools = props.rows.filter((row) => row.role === 'tool').length
  const label = turnProcessLabel({ tools })
  return (
    <ChatEntry className="chat-row chat-process" enter={props.enter} data-turn-seq={props['data-turn-seq']}>
      <Disclosure
        defaultOpen={failed}
        summary={<span className="chat-process-label">
          {label}
          <span className={`chat-process-state${failed ? ' is-error' : ''}`}>
            {' · '}
            {failed ? t('chat.stepFailed') : t('chat.stepDone')}
          </span>
        </span>}>
        <div className="chat-process-body">
          {processDetailRows(props.rows).map((row) => <ChatStepFromRow key={row.id} row={row} />)}
        </div>
      </Disclosure>
    </ChatEntry>
  )
}

export function PendingCard({ item }: { item: PendingInteraction }) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [liveValues, setLiveValues] = useState<Record<string, unknown>>({})
  const [activeQuestionId, setActiveQuestionId] = useState('')
  const valuesRef = useRef<Record<string, unknown>>({})
  if (item.kind === 'approval') {
    const decide = (outcome: 'allowed-once' | 'rejected') => {
      if (busy) return
      setBusy(true)
      void answerApproval(item, outcome).then((receipt) => {
        if (!receipt.accepted) setNote(t('note.proposalStale'))
      }).catch(() => setNote(t('note.submitFailed'))).finally(() => setBusy(false))
    }
    const handleAction = (action: string) => {
      if (action === APPROVAL_ACTION.allowOnce) decide('allowed-once')
      else if (action === APPROVAL_ACTION.refuse) decide('rejected')
    }
    const view = approvalView({
      message: `${item.payload.reason || t('chat.allowStep')}${item.payload.toolName ? ` ${item.payload.toolName}` : ''}`,
      note,
      busy,
      labels: { allowOnce: t('chat.allowOnce'), refuse: t('chat.refuse') },
    })
    return (
      <article className="pending-card dsh-deep-view-card" aria-label={t('chat.approvalTitle')}>
        <DeepViewRoot>
          <DeepViewCard title={t('chat.needsAuth')} view={view} busy={busy} onSubmit={handleAction} />
        </DeepViewRoot>
      </article>
    );
  }
  const questions = item.payload.questions
  const activeId = questions.some((question) => question.id === activeQuestionId)
    ? activeQuestionId
    : questions[0]?.id ?? ''
  const submit = (values: Record<string, unknown>) => {
    if (busy) return
    const rawInputs = values.inputs
    const inputs = rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs)
      ? rawInputs as Record<string, unknown>
      : {}
    const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
    const encoded: QuestionAnswerItem[] = questions.map((question) => {
      const labels = question.options?.map((option) => option.label) ?? []
      if (labels.length) {
        const custom = text(inputs[questionCustomInputId(question.id)])
        if (custom) return { id: question.id, selected: [], custom }
        const chosen = text(inputs[question.id])
        return labels.includes(chosen)
          ? { id: question.id, selected: [chosen] }
          : { id: question.id, selected: [] }
      }
      const value = text(inputs[question.id])
      return { id: question.id, selected: [], ...(value ? { custom: value } : {}) }
    })
    if (encoded.some((answer) => answer.selected.length === 0 && !answer.custom)) { setNote(t('chat.answerAll')); return }
    setBusy(true)
    void answerQuestions(item, encoded).then((receipt) => {
      if (!receipt.accepted) setNote(t('chat.questionsStale'))
    }).catch(() => setNote(t('note.submitFailed'))).finally(() => setBusy(false))
  }
  /* 原版在选题后跳到下一道未答题；deep-view tabs 自己保存活动序号，
     这里改由编辑器状态驱动切换，依据选项值的变化前进。 */
  const advanceAfterChoice = (previous: Record<string, unknown>, next: Record<string, unknown>) => {
    if (questions.length < 2) return
    const current = questions.find((question) => question.id === activeId)
    if (!current?.options?.length) return
    const pick = (value: unknown) => typeof value === 'string' ? value.trim() : ''
    const nextChoice = pick(next[current.id])
    if (!nextChoice || nextChoice === pick(previous[current.id])) return
    const start = questions.findIndex((question) => question.id === current.id)
    for (let step = 1; step < questions.length; step += 1) {
      const candidate = questions[(start + step) % questions.length]!
      if (!isQuestionAnswered(candidate, next)) { setActiveQuestionId(candidate.id); return }
    }
  }
  const handleValuesChange = (values: Record<string, unknown>) => {
    const previous = valuesRef.current
    valuesRef.current = values
    setLiveValues(values)
    setNote('')
    advanceAfterChoice(previous, values)
  }
  const handleAction = (action: string, values: Record<string, unknown>) => {
    if (action === QUESTIONS_ACTION.submit) { submit(values); return }
    if (!action.startsWith(QUESTION_TAB_PREFIX)) return
    const id = action.slice(QUESTION_TAB_PREFIX.length)
    if (questions.some((question) => question.id === id)) setActiveQuestionId(id)
  }
  const view = questionsView({ questions, activeQuestionId: activeId, liveValues, note, busy, t })
  return (
    <article className="pending-card dsh-deep-view-card" aria-label={t('chat.answerQuestions')}>
      <DeepViewRoot>
        <DeepViewCard
          title={t('chat.needsAnswers')}
          view={view}
          busy={busy}
          onSubmit={handleAction}
          onValuesChange={handleValuesChange}
        />
      </DeepViewRoot>
    </article>
  );
}

/**
 * workbench /dsh-editor-workbench 通道的 proposal.prepare/apply 在不同 kind 下的响应体。
 * 与内核 ProposalMarker 保持对齐：edit 走 /manuscript 通道；create、章纲/章末小结与
 * split/merge/renames 走 workbench，prepare 响应按 kind 包裹。
 */



export function ProjectContextReceiptView({ receipt }: { receipt: ProjectContextReceiptBundle }) {
  /* V3 轻量请求的回执是 {sources:[]}：不展示空注入回执；V1/V2 历史消息照常渲染。 */
  if (!receipt.sources.length) return null
  const fixed = receipt.sources.filter((item) => item.kind !== 'worldbook')
  const includedFixed = fixed.filter((item) => item.status === 'included' && item.includedChars > 0).length
  const worldbook = receipt.sources.filter((item) => item.kind === 'worldbook')
  const matchedByText = (value: string | undefined) => value === 'both' ? t('chat.requestAndDoc') : value === 'saved-document' ? t('chat.currentDoc') : t('chat.thisRequest')
  const summary = `${t('chat.contextSummary', { included: includedFixed, total: fixed.length, worldbook: worldbook.length })}${receipt.authorPreferencesChars ? t('chat.contextAuthorPref', { count: receipt.authorPreferencesChars }) : ''}${receipt.authorMemoryChars ? t('chat.contextAuthorMemory', { count: receipt.authorMemoryChars }) : ''}`
  const lines = receipt.sources.map((item) => `${displayTreeFileName(item.path)} · ${item.status === 'included'
    ? item.includedChars > 0 ? t('chat.includedChars', { count: item.includedChars }) : item.truncated ? t('chat.notIncludedCap') : t('chat.emptyFile')
    : item.status === 'missing' ? t('chat.missingFile') : t('chat.readFailed')}${item.truncated ? t('chat.truncated') : ''}${item.kind === 'worldbook' ? t('chat.worldbookMatch', { priority: item.priority ?? 0, matched: `${matchedByText(item.matchedBy)}${item.matchedTriggers?.length ? ` (${item.matchedTriggers.join('、')})` : ''}` }) : ''}${item.version ? ` · ${item.version}` : ''}`)
  const scan = receipt.scan
    ? t('chat.worldbookScan', { scanned: receipt.scan.scanned, unmatched: receipt.scan.unmatched, disabled: receipt.scan.disabled, invalid: receipt.scan.invalid, limits: receipt.scan.limits, errors: receipt.scan.readErrors })
    : undefined
  return (
    <div className="project-context-receipt dsh-deep-view-card" data-chat-quote-exclude="">
      <DeepViewRoot>
        <DeepViewCard view={contextReceiptView({ summary, lines, scan })} />
      </DeepViewRoot>
    </div>
  );
}

type ChatRowViewProps = {
  row: ChatRow
  ctx: ShellContext
  sessionId: string
  locale: Locale
  /* 注册表内容变化用 tick 破坏 memo(对象本身原地可变)。 */
  cardTick: number
  enter: boolean
  turnSeq?: number
  messageCards?: ShellMessageCardRegistry
  messageCardContext: ShellMessageCardContext
  renderSlot?: SettingsRenderSlot
  sessionRef?: EditorSessionReference | null
  onApplied(path: string): void
}

export function UserBubbleText({ text }: { text: string }) {
  const slices = useMemo(() => parseQuotedUserSlices(text), [text])
  const quoted = slices.some((slice) => slice.kind === 'quote')
  const sourceSecrets = useMemo(() => quoted ? scanSecretSegments(text) : [], [quoted, text])
  if (!quoted) {
    return (
      <Text size="2" as="p" className="chat-user-text">
        <ChatSecretText text={text} />
      </Text>
    )
  }
  return (
    <div className="chat-user-segments">
      {slices.map((slice, index) => {
        const secrets = projectSecretSegments(
          sourceSecrets,
          slice.text,
          (displayIndex) => slice.sourceIndices[displayIndex] ?? -1,
        )
        return slice.kind === 'quote'
          ? (
            <blockquote
              key={`quote:${index}`}
              className="chat-user-quote"
              data-testid="dsh-chat-user-quote"
              aria-label={t('chat.quotedExcerpt')}>
              <Text as="p" className="chat-user-quote__text">
                <ChatSecretText text={slice.text} segments={secrets} />
              </Text>
            </blockquote>
          )
          : (
            <Text key={`text:${index}`} size="2" as="p" className="chat-user-text">
              <ChatSecretText text={slice.text} segments={secrets} />
            </Text>
          )
      })}
    </div>
  )
}

/* 单行 memo:流式期间 transcript 每个令牌都换新引用,但 rows 按 nodes 引用缓存,
   未变化的行凭稳定的 row/props 引用跳过重渲染(Markdown 也随之跳过解析);
   locale/cardTick 变化会破坏 memo,保证 t() 文案与插件卡及时更新。 */
export const ChatRowView = memo(function ChatRowView(props: ChatRowViewProps) {
  const { row } = props
  if (row.writingChange) {
    const card = (
      <WritingChangeCard
        ctx={props.ctx}
        sessionId={props.sessionId}
        receipt={row.writingChange}
        live={props.enter}
        messageCardContext={props.messageCardContext} />
    )
    return props.turnSeq !== undefined
      ? <div className="chat-turn-anchor" data-turn-seq={props.turnSeq}>{card}</div>
      : card
  }
  if (isLegacyProposalResult(row.result)) {
    const card = (
      <LegacyProposalCard
        ctx={props.ctx}
        sessionId={props.sessionId}
        proposal={row.result.proposal}
        receiptId={row.result.receiptId} />
    )
    return props.turnSeq !== undefined
      ? <div className="chat-turn-anchor" data-turn-seq={props.turnSeq}>{card}</div>
      : card
  }
  const registered = messageCardFor(row, props.messageCards)
  const pluginCard = registered?.render({
    result: row.result ?? row.content ?? row.text,
    context: props.messageCardContext,
    ...(row.callId !== undefined ? { callId: row.callId } : {}),
    ...(row.meta !== undefined ? { meta: row.meta } : {}),
    ...(row.answer !== undefined ? { answer: row.answer } : {}),
    ...(row.argsRaw !== undefined ? { argsRaw: row.argsRaw } : {}),
    ...(row.isError !== undefined ? { isError: row.isError } : {}),
  })
  if (pluginCard != null) {
    return props.turnSeq !== undefined
      ? <div className="chat-turn-anchor" data-turn-seq={props.turnSeq}>{pluginCard}</div>
      : <Fragment>{pluginCard}</Fragment>
  }
  if (isChatStepRow(row, props.messageCards) || row.role === 'thinking' || (row.role === 'tool' && (row.error || row.content))) {
    const step = <ChatStepFromRow row={row} />
    return props.turnSeq !== undefined
      ? <div className="chat-turn-anchor" data-turn-seq={props.turnSeq}>{step}</div>
      : step
  }
  return (
    <ChatEntry className={`chat-row ${row.role}`} enter={props.enter} data-turn-seq={props.turnSeq}>
      {row.role === 'user'
        ? <div className="dsh-partner__bubble">
          <UserBubbleText text={row.text || t('chat.noText')} />
          {row.detail ? <Text as="p" size="1" color="gray" mt="1">
            {row.detail}
          </Text> : null}
          {row.projectContextReceipt ? <ProjectContextReceiptView receipt={row.projectContextReceipt} /> : null}
        </div>
        : row.role === 'assistant' && row.text
          ? <Box>
            <div className="chat-assistant-body" data-chat-quote-source="" data-testid="dsh-chat-assistant-body">
              <Text size="2" as="div">
                <Markdown text={row.text} renderSlot={props.renderSlot} session={props.sessionRef} />
              </Text>
            </div>
            {row.detail ? <Text as="p" size="1" color="gray" mt="1">
              {row.detail}
            </Text> : null}
            {row.projectContextReceipt ? <ProjectContextReceiptView receipt={row.projectContextReceipt} /> : null}
          </Box>
          : <Box>
            <Text size="2" as="p">
              {row.text || t('chat.noText')}
            </Text>
            {row.detail ? <Text as="p" size="1" color="gray" mt="1">
              {row.detail}
            </Text> : null}
            {row.projectContextReceipt ? <ProjectContextReceiptView receipt={row.projectContextReceipt} /> : null}
          </Box>}
    </ChatEntry>
  );
})

/* 停止必须在 cancel 结算后松开 outgoing；拒绝或 RPC 失败也不能把发送闸门永久锁在 accepted。
   与 rows 对齐后的清场仍由 outgoingIsCanonical 负责，这里只覆盖显式停止。 */
