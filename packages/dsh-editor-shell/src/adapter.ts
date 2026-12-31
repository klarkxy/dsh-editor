import type {
  ApprovalResponsePayload,
  AssistantBlock,
  ChatTranscript,
  ConversationNode,
  EditorRemote,
  ModelCatalog,
  QueueAction,
  QuestionResponsePayload,
  RpcResult,
  RunningToolCall,
  SessionFace,
  SessionId,
  SessionModels,
} from './dsh-compat.ts'
import { catalogToSessionModels, modelSelectionOf } from './dsh-compat.ts'
import { parseProposalMarker, type ProposalMarker } from 'dsh-editor-novel-kernel/contracts'
import { AUTHOR_OBSERVE_TOOL_NAME } from 'dsh-editor-workbench/contracts'
import { parseWritingProposalMarker, WRITING_PROPOSE_TOOL_NAME, type WritingProposalV2 } from 'dsh-manuscript/client/editor-core'
import { parseProjectContextEnvelope, projectContextReceipt, type ProjectContextReceiptBundle } from 'dsh-editor-workbench/contracts'
import { parseMemoryUpdateReceipt } from 'dsh-editor-workbench/contracts'
import { parseWritingChangeReceipt, WRITING_CHANGE_MARKER, WRITING_CHANGE_TOOL_NAME, type WritingChangeReceipt } from 'dsh-editor-workbench/contracts'
import { t, type MessageKey } from './i18n/index.ts'
import { scanSecretSegments } from './model/secret-mask.ts'

import { isNovelIndexJobPrompt } from './novel-index.ts'
import { BOT_INIT_SENTINEL } from 'dsh-editor-workbench/contracts'

export { parseProposalMarker } from 'dsh-editor-novel-kernel/contracts'
export { parseWritingProposalMarker, WRITING_PROPOSE_TOOL_NAME } from 'dsh-manuscript/client/editor-core'

export type AuthorProposal = ProposalMarker | WritingProposalV2

export function parseAuthorProposal(text: string): AuthorProposal | undefined {
  return parseWritingProposalMarker(text) ?? parseProposalMarker(text)
}

export type LegacyProposalResult = { proposal: AuthorProposal; receiptId: string }

export function isLegacyProposalResult(value: unknown): value is LegacyProposalResult {
  if (!value || typeof value !== 'object') return false
  const entry = value as { proposal?: { marker?: unknown }; receiptId?: unknown }
  return typeof entry.receiptId === 'string' && entry.proposal?.marker === 'dsh-editor.proposal'
}

const HIDDEN_TOOL_NAMES = new Set(['novel_knowledge', 'novel_index_write', 'novel_scratch_write', 'novel_scratch_read', 'novel_scratch_list', 'conversation_wrap_up', AUTHOR_OBSERVE_TOOL_NAME])
const HIDDEN_REASONING_BLOCKS = new Set(['reasoning', 'thinking', 'thought', 'analysis'])

export function visibleRunningCalls<T extends { name: string }>(calls: readonly T[]): T[] {
  return calls.filter((call) => !HIDDEN_TOOL_NAMES.has(call.name))
}

/* 工具行的状态词按工具分一句；未列出的工具用通用词。 */
const TOOL_OUTCOME_KEYS: Record<string, MessageKey> = {
  read: 'adapter.readNotes',
  glob: 'adapter.searchedNotes',
  grep: 'adapter.searchedNotes',
  web_search: 'adapter.searchedWeb',
  web_fetch: 'adapter.fetchedWeb',
}

const TOOL_RUNNING_KEYS: Record<string, MessageKey> = {
  read: 'chat.readingNotes',
  glob: 'chat.searchingNotes',
  grep: 'chat.searchingNotes',
  web_search: 'chat.searchingWeb',
  web_fetch: 'chat.fetchingWeb',
  novel_propose: 'chat.preparingProposal',
  [WRITING_PROPOSE_TOOL_NAME]: 'chat.preparingProposal',
  [WRITING_CHANGE_TOOL_NAME]: 'chat.changingFile',
}

export function toolOutcomeKey(name: string): MessageKey {
  return TOOL_OUTCOME_KEYS[name] ?? 'adapter.done'
}

export function toolRunningKey(name: string): MessageKey {
  return TOOL_RUNNING_KEYS[name] ?? 'chat.processing'
}

/* 每种工具取哪个参数当操作对象。URL 只留主机名，查询串里的凭据不进折叠行。 */
const TOOL_OBJECT_FIELDS: Record<string, readonly string[]> = {
  read: ['path'],
  glob: ['pattern'],
  grep: ['pattern'],
  web_search: ['query'],
  web_fetch: ['url'],
}

const TOOL_OBJECT_LIMIT = 48

function urlHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** Short, credential-masked target of one tool call for the compact row; undefined when there is nothing safe to show. */
export function toolCallObject(name: string, argsRaw: string | undefined): string | undefined {
  const fields = TOOL_OBJECT_FIELDS[name]
  if (!fields || !argsRaw) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(argsRaw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const args = parsed as Record<string, unknown>
  const raw = fields.map((field) => args[field]).find((value): value is string => typeof value === 'string' && value.trim() !== '')
  if (raw === undefined) return undefined
  const value = name === 'web_fetch' ? urlHost(raw) : raw.replace(/\s+/gu, ' ').trim()
  if (!value) return undefined
  const masked = scanSecretSegments(value).map((segment) => segment.kind === 'secret' ? segment.masked : segment.text).join('')
  return masked.length > TOOL_OBJECT_LIMIT ? `${masked.slice(0, TOOL_OBJECT_LIMIT - 1)}…` : masked
}

export type ChatRow = {
  id: string
  /** Underlying event sequence number when known, used to anchor turn outlines. */
  seq?: number
  role: 'user' | 'assistant' | 'tool' | 'thinking' | 'notice' | 'unknown'
  text: string
  detail?: string
  /** Short target of the tool call (path, pattern, query, host) shown beside the status label. */
  object?: string
  /** Expandable verbatim body (tool result content); absent when there is nothing worth unfolding. */
  content?: string
  /** Tool call failed or was rejected; the row stays collapsed unless the author opens it. */
  error?: boolean
  /** Same-turn retry of this tool later succeeded; keep the failure folded and quiet. */
  recovered?: boolean
  /** Author-readable cause of a failed tool call, shown above the verbatim body. */
  reason?: string
  /** `writing_change` 直接写入回执；渲染为可撤销的写入卡。 */
  writingChange?: WritingChangeReceipt
  /** `node.call.name` when present; Chat looks up plugin message cards by this key. */
  toolName?: string
  /** Payload for a registered message card. Today: the parsed `novel_memory_update` receipt. */
  result?: unknown
  projectContextReceipt?: ProjectContextReceiptBundle
  /** DSH tool-result or running call id; presentation cards address the call by it. */
  callId?: string
  /** DSH tool-result `meta` (`output.presentationMeta`) for registered presentation cards. */
  meta?: unknown
  /** Raw arguments of a running call before its tool result exists. */
  argsRaw?: string
  /** DSH flagged the settled tool result as an error. */
  isError?: boolean
  /** Committed card answer: `meta.answer`, or the following user message's `source.deepView.answer`. */
  answer?: unknown
  /** DSH user/steering message provenance (e.g. `source.deepView`). */
  source?: unknown
}

const DEEP_VIEW_OWNER = 'dsh-deep-view'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Row for a running tool call; `argsRaw` feeds a live card while the tool result does not exist yet. */
export function runningCallRow(call: RunningToolCall): ChatRow {
  return {
    id: `running:${call.callId}`,
    role: 'tool',
    text: '',
    toolName: call.name,
    callId: call.callId,
    ...(call.argsRaw !== undefined ? { argsRaw: call.argsRaw } : {}),
  }
}

/* 上游 TurnErrorNode 的 LlmError code → 面向作者的动作指引;没有归类的 code
   保留通用文案,细节附上 sanitized message(截断)或 code 本身。 */
const TURN_FAILURE_KEYS: Record<string, MessageKey> = {
  MISSING_CREDENTIAL: 'chat.failure.credential',
  INVALID_CREDENTIAL: 'chat.failure.credential',
  AUTH: 'chat.failure.credential',
  ACCOUNT_TOKEN_INVALID: 'chat.failure.signIn',
  ACCOUNT_SIGN_IN_REQUIRED: 'chat.failure.signIn',
  ACCOUNT_SIGNED_OUT: 'chat.failure.signIn',
  QUOTA: 'chat.failure.quota',
  ACCOUNT_QUOTA: 'chat.failure.quota',
  RATE_LIMIT: 'chat.failure.rateLimit',
  TRANSPORT: 'chat.failure.transport',
  TIMEOUT: 'chat.failure.transport',
  STREAM_CLOSED: 'chat.failure.transport',
  SERVER: 'chat.failure.server',
  UNKNOWN_MODEL: 'chat.failure.model',
  MODEL_UNSUPPORTED: 'chat.failure.model',
  HTTP_404: 'chat.failure.model',
  CONTEXT_WINDOW_EXCEEDED: 'chat.failure.context',
  CONTENT_REFUSED: 'chat.failure.refused',
  INTERRUPTED: 'chat.failure.interrupted',
}

export function turnFailureCopy(code: string | undefined, message: string | undefined): { text: string; detail?: string } {
  const key: MessageKey | undefined = code === undefined ? undefined
    : TURN_FAILURE_KEYS[code] ?? (/^HTTP_5\d\d$/.test(code) ? 'chat.failure.server' : undefined)
  if (key !== undefined) return { text: t(key) }
  const trimmed = (message ?? '').trim()
  return {
    text: t('chat.requestFailed'),
    ...(trimmed !== ''
      ? { detail: trimmed.length > 300 ? `${trimmed.slice(0, 299)}…` : trimmed }
      : code !== undefined ? { detail: code } : {}),
  }
}

export type QuestionAnswerItem = { id: string; selected: string[]; custom?: string }

export type PermissionProjection = {
  currentValue: string
  options: Array<{ value: string; name: string; description?: string }>
}

export type { ChatTranscript }

type PromptContentPart = { type: 'text'; text: string }
type RpcReceipt = { accepted?: boolean }

export type PendingApproval = {
  kind: 'approval'
  key: string
  sessionId: SessionId
  payload: { approvalId: string; toolName?: string; reason?: string }
  respond: (value: { ok: true; value: ApprovalResponsePayload }) => Promise<RpcReceipt>
}

export type PendingQuestion = {
  kind: 'question'
  key: string
  sessionId: SessionId
  payload: {
    questions: Array<{
      id: string
      header?: string
      question: string
      detail?: string
      options?: Array<{ label: string; description?: string }>
    }>
  }
  respond: (value: { ok: true; value: QuestionResponsePayload }) => Promise<RpcReceipt>
}

export type PendingInteraction = PendingApproval | PendingQuestion

export type SessionRemote = EditorRemote['session']
export type ModelsRemote = EditorRemote['models']
export type ModelCatalogRemote =
  | Pick<EditorRemote, 'models'>
  | ModelsRemote
  | (SessionRemote & { readonly modelCatalog?: () => Promise<RpcResult<ModelCatalog>> })

export function stripReasoningText(text: string): string {
  return text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/giu, '')
    .replace(/<think\b[^>]*>[\s\S]*$/giu, '')
    .replace(/<\/?think\b[^>]*>/giu, '')
    .trim()
}

export function blocksText(blocks: readonly AssistantBlock[] | readonly unknown[], depth = 0): string {
  const text = blocks.map((block) => {
    if (!block || typeof block !== 'object') return String(block ?? '')
    const value = block as { kind?: string; type?: string; text?: string; name?: string; argsRaw?: string; content?: unknown[] }
    const blockKind = (value.kind ?? value.type ?? '').toLocaleLowerCase()
    if (HIDDEN_REASONING_BLOCKS.has(blockKind)) return ''
    if (value.kind === 'text' || value.type === 'text') return value.text ?? ''
    if (value.type === 'tool-result' && Array.isArray(value.content) && depth < 2) return blocksText(value.content, depth + 1)
    if (value.kind === 'tool-call') return ''
    return value.text ?? ''
  }).filter(Boolean).join('\n')
  return stripReasoningText(text)
}

/** Split one text chunk into think-island content and visible prose. */
function splitThinkIslands(text: string): { thinking: string; text: string } {
  const islands: string[] = []
  const rest = text
    .replace(/<think\b[^>]*>([\s\S]*?)<\/think\s*>/giu, (_match, inner: string) => { islands.push(inner); return '' })
    .replace(/<think\b[^>]*>([\s\S]*)$/giu, (_match, inner: string) => { islands.push(inner); return '' })
    .replace(/<\/?think\b[^>]*>/giu, '')
  return { thinking: islands.map((island) => island.trim()).filter(Boolean).join('\n'), text: rest.trim() }
}

/**
 * Split assistant blocks into collapsible reasoning and visible reply text.
 * Reasoning-kind blocks and inline `<think>` islands go to `thinking`;
 * tool-call blocks carry no prose and surface through their tool-result rows.
 */
export function splitAssistantContent(blocks: readonly AssistantBlock[] | readonly unknown[]): { thinking: string; text: string } {
  const thinkingParts: string[] = []
  const textParts: string[] = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') {
      const fallback = String(block ?? '').trim()
      if (fallback) textParts.push(fallback)
      continue
    }
    const value = block as { kind?: string; type?: string; text?: string }
    const blockKind = (value.kind ?? value.type ?? '').toLocaleLowerCase()
    if (HIDDEN_REASONING_BLOCKS.has(blockKind)) {
      const reasoning = value.text?.trim()
      if (reasoning) thinkingParts.push(reasoning)
      continue
    }
    if (value.kind === 'tool-call') continue
    const raw = value.text ?? ''
    if (!raw.trim()) continue
    const split = splitThinkIslands(raw)
    if (split.thinking) thinkingParts.push(split.thinking)
    if (split.text) textParts.push(split.text)
  }
  return { thinking: thinkingParts.join('\n'), text: textParts.join('\n') }
}

export function toolResultRow(node: Extract<ConversationNode, { kind: 'tool-result' }>): ChatRow {
  const body = blocksText(node.content)
  const name = node.call?.name ?? t('adapter.toolFallback', { id: node.callId })
  const toolName = node.call?.name
  const writingChange = name === WRITING_CHANGE_TOOL_NAME ? parseWritingChangeReceipt(body) : undefined
  if (writingChange) {
    return { id: `tool-result:${node.seq}`, seq: node.seq, role: 'tool', text: writingChange.summary, toolName, result: writingChange, writingChange }
  }
  if (name === WRITING_CHANGE_TOOL_NAME && node.isError) {
    const recovered = body.match(/记录 ([a-f0-9]{32})/)
    if (recovered) {
      const stub: WritingChangeReceipt = {
        marker: WRITING_CHANGE_MARKER, version: 1, id: recovered[1]!,
        kind: 'edit', summary: t('adapter.changeRecover'), status: 'applied',
        paths: [], count: 0, message: body.split('\n').map((line) => line.trim()).find(Boolean),
      }
      return { id: `tool-result:${node.seq}`, seq: node.seq, role: 'tool', text: stub.summary, toolName, result: stub, writingChange: stub }
    }
  }
  /* 旧版提案行只读展示：不再调用任何 prepare/apply 端点。回执查询区分当时已写入与从未写入。 */
  const proposal = name === 'novel_propose' || name === WRITING_PROPOSE_TOOL_NAME ? parseAuthorProposal(body) : undefined
  if (proposal) {
    return {
      id: `tool-result:${node.seq}`, seq: node.seq, role: 'tool', text: proposal.summary,
      detail: t('adapter.legacyProposal'), toolName,
      result: { proposal, receiptId: `tool-result:${node.seq}` },
    }
  }
  const memoryUpdate = name === 'novel_memory_update' ? parseMemoryUpdateReceipt(body) : undefined
  if (memoryUpdate) {
    return { id: `tool-result:${node.seq}`, seq: node.seq, role: 'tool', text: memoryUpdate.summary, detail: t('adapter.memoryUpdate'), toolName, result: memoryUpdate }
  }
  const object = toolCallObject(toolName ?? '', node.call?.argsRaw)
  const presentation = {
    callId: node.callId,
    isError: node.isError === true,
    ...(node.meta !== undefined ? { meta: node.meta } : {}),
  }
  if (node.isError) {
    return { id: `tool-result:${node.seq}`, seq: node.seq, role: 'tool', text: t('adapter.notExecuted'), detail: name, object, content: truncateToolContent(body) || undefined, error: true, reason: toolErrorReason(name, body), toolName, ...presentation }
  }
  return { id: `tool-result:${node.seq}`, seq: node.seq, role: 'tool', text: t(toolOutcomeKey(toolName ?? '')), detail: name, object, content: truncateToolContent(body) || undefined, toolName, ...presentation }
}

const TOOL_CONTENT_LIMIT = 4000

/** editorToolGuard 兜底分支的整体拒绝文案；翻成作者能看懂的原因，不照搬英文原文。 */
const GUARD_REJECTION = 'only allows project search, read, and previewable proposals'

function toolErrorReason(name: string, body: string): string {
  const firstLine = body.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
  if (firstLine.includes(GUARD_REJECTION)) {
    return t('adapter.guardRejected', { name })
  }
  if (/project-relative/i.test(firstLine) || /absolute and device paths/i.test(firstLine)) {
    return t('adapter.pathRejected')
  }
  if (firstLine) return firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine
  return t('adapter.rejected')
}

function truncateToolContent(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > TOOL_CONTENT_LIMIT ? `${trimmed.slice(0, TOOL_CONTENT_LIMIT)}…` : trimmed
}

function isHiddenToolResult(node: Extract<ConversationNode, { kind: 'tool-result' }>): boolean {
  if (node.call && HIDDEN_TOOL_NAMES.has(node.call.name)) return true
  return blocksText(node.content).includes('<novel_knowledge ')
}

function nodeContent(node: ConversationNode): readonly unknown[] {
  return 'content' in node && Array.isArray(node.content) ? node.content : []
}

function nodeBlocks(node: ConversationNode): readonly unknown[] {
  return 'blocks' in node && Array.isArray(node.blocks) ? node.blocks : []
}

function asToolResult(node: ConversationNode): Extract<ConversationNode, { kind: 'tool-result' }> | undefined {
  if (node.kind !== 'tool-result' || !('callId' in node) || !('content' in node)) return undefined
  return node as Extract<ConversationNode, { kind: 'tool-result' }>
}

/** DSH projects non-human user/message events as context. Legacy snapshots may omit source. */
function isAuthorInput(node: ConversationNode): boolean {
  if (node.kind !== 'user' && node.kind !== 'steering') return false
  const source = 'source' in node ? node.source : undefined
  return !source || typeof source !== 'object' || !('kind' in source) || source.kind === 'user'
}

export function chatRows(snapshot: ChatTranscript): ChatRow[] {
  const rows: ChatRow[] = []
  for (const node of snapshot.nodes) {
    const common = { id: `${node.kind}:${node.seq}`, seq: node.seq }
    if (isAuthorInput(node)) {
      const text = blocksText(nodeContent(node))
      /* 初始化（建索引）指令本身不展示,但它之后的思考、查找与总结照常可见,
         让作者能看到初始化正在进行的过程。 */
      if (isNovelIndexJobPrompt(text)) continue
      if (text.startsWith(BOT_INIT_SENTINEL)) continue
      const envelope = parseProjectContextEnvelope(text)
      const source = 'source' in node ? node.source : undefined
      rows.push({
        ...common,
        role: 'user',
        text: envelope?.user_request ?? text,
        /* V3/V4 请求不带注入清单，不挂空回执；V1/V2 历史消息仍展示旧回执。 */
        projectContextReceipt: envelope && 'project_context' in envelope ? projectContextReceipt(envelope) : undefined,
        ...(source !== undefined ? { source } : {}),
      })
      continue
    }
    if (node.kind === 'assistant') {
      const { thinking, text: assistantText } = splitAssistantContent(nodeBlocks(node))
      if (isNovelIndexJobPrompt(assistantText)) continue
      if (thinking) rows.push({ id: `${node.kind}:${node.seq}:thinking`, seq: node.seq, role: 'thinking', text: thinking })
      if (!assistantText) continue
      rows.push({
        ...common,
        role: 'assistant',
        text: assistantText,
        detail: 'interrupted' in node && node.interrupted ? t('adapter.stopped') : undefined,
      })
      continue
    }
    if (node.kind === 'tool-result') {
      const tool = asToolResult(node)
      if (!tool || isHiddenToolResult(tool)) continue
      rows.push(toolResultRow(tool))
    }
    else if (node.kind === 'turn-error') {
      const copy = turnFailureCopy(
        typeof node.code === 'string' ? node.code : undefined,
        typeof node.message === 'string' ? node.message : undefined,
      )
      rows.push({ ...common, role: 'notice', text: copy.text, detail: copy.detail })
    }
    else if (node.kind === 'model-retry') rows.push({ ...common, role: 'notice', text: t('chat.retrying') })
  }
  return attachCardAnswers(markRecoveredToolErrors(rows))
}

/**
 * A deep-view reply is a durable user message whose `source.deepView` carries
 * the committed answer; attach it to the awaiting card it answered so the
 * settled card renders the same answer as the official chat. Only cards seen
 * since the previous user message can be answered.
 */
function attachCardAnswers(rows: ChatRow[]): ChatRow[] {
  let cards: ChatRow[] = []
  const answers = new Map<string, unknown>()
  for (const row of rows) {
    if (row.role === 'user') {
      const deepView = asRecord(asRecord(row.source)?.deepView)
      const answer = asRecord(deepView?.answer)
      if (deepView?.owner === DEEP_VIEW_OWNER && deepView.version === 1 && typeof answer?.id === 'string') {
        const card = cards.find((candidate) => asRecord(candidate.meta)?.viewId === answer.id)
        if (card && asRecord(card.meta)?.answer === undefined) answers.set(card.id, answer)
      }
      cards = []
      continue
    }
    if (row.role !== 'tool') continue
    const meta = asRecord(row.meta)
    if (meta?.owner === DEEP_VIEW_OWNER && meta.awaitReply === true) cards.push(row)
  }
  if (answers.size === 0) return rows
  return rows.map((row) => answers.has(row.id) ? { ...row, answer: answers.get(row.id) } : row)
}

/** 同一轮里同名工具后来成功了，就不要把先前的失败条一直当警报摊开。 */
export function markRecoveredToolErrors(rows: ChatRow[]): ChatRow[] {
  const recoveredIds = new Set<string>()
  let turnStart = 0
  const scanTurn = (end: number) => {
    const succeeded = new Set<string>()
    for (let index = end - 1; index >= turnStart; index--) {
      const row = rows[index]
      if (row.role !== 'tool' || !row.toolName) continue
      if (!row.error) succeeded.add(row.toolName)
      else if (succeeded.has(row.toolName)) recoveredIds.add(row.id)
    }
  }
  rows.forEach((row, index) => {
    if (row.role === 'user') {
      scanTurn(index)
      turnStart = index
    }
  })
  scanTurn(rows.length)
  if (!recoveredIds.size) return rows
  return rows.map((row) => recoveredIds.has(row.id)
    ? { ...row, recovered: true, text: t('adapter.retried') }
    : row)
}

export function internalIndexTurnActive(snapshot: ChatTranscript): boolean {
  let active = false
  for (const node of snapshot.nodes) {
    if (isAuthorInput(node)) active = isNovelIndexJobPrompt(blocksText(nodeContent(node)))
  }
  return active
}

export function partialView(snapshot: ChatTranscript): { thinking: string; text: string } {
  if (!snapshot.partial) return { thinking: '', text: '' }
  const { thinking, text } = splitAssistantContent(snapshot.partial.blocks)
  return {
    thinking,
    text: text.replace(/<t(?:h(?:i(?:n(?:k(?:\s[^>]*)?)?)?)?)?$/iu, '').trim(),
  }
}

export function pendingRows(pending: readonly PendingInteraction[]): ChatRow[] {
  return pending.map((item) => ({
    id: item.key,
    role: 'notice',
    text: item.kind === 'approval' ? t('adapter.waitingApproval') : t('adapter.waitingAnswer'),
    detail: undefined,
  }))
}

/** Thin behavior adapter: delegates to the existing runtime session, never a second stream. */
export async function send(
  session: SessionFace,
  text: string,
  mode: 'queue' | 'steer' = 'queue',
): Promise<RpcResult<{ accepted: true }> | undefined> {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  return session.prompt([{ type: 'text', text: trimmed } satisfies PromptContentPart], mode)
}

export async function updateQueue(
  remote: SessionRemote,
  sessionId: SessionId,
  itemId: string,
  action: QueueAction,
): Promise<RpcResult<{ accepted: true }>> {
  if (typeof remote.updateQueue !== 'function') {
    return { ok: false, error: { code: 'unavailable', message: 'Queue updates are unavailable.' } }
  }
  return remote.updateQueue({ sessionId, itemId, action })
}

export async function resumeQueue(
  remote: SessionRemote,
  sessionId: SessionId,
): Promise<RpcResult<{ accepted: true }>> {
  if (typeof remote.resumeQueue !== 'function') {
    return { ok: false, error: { code: 'unavailable', message: 'Queue resume is unavailable.' } }
  }
  return remote.resumeQueue({ sessionId })
}


export async function stop(session: SessionFace): Promise<RpcResult<{ accepted: true }>> {
  return session.cancel()
}

export async function loadOlder(session: SessionFace): Promise<void> {
  await session.loadOlder()
}

export function select(open: (id: SessionId) => void, id: SessionId): void {
  open(id)
}

export async function answerApproval(
  wait: Extract<PendingInteraction, { kind: 'approval' }>,
  outcome: ApprovalResponsePayload['outcome'],
): Promise<RpcReceipt> {
  const value: ApprovalResponsePayload = {
    sessionId: wait.sessionId,
    approvalId: wait.payload.approvalId,
    outcome,
  }
  return wait.respond({ ok: true, value })
}

export async function answerQuestions(
  wait: Extract<PendingInteraction, { kind: 'question' }>,
  answers: QuestionAnswerItem[],
): Promise<RpcReceipt> {
  const value: QuestionResponsePayload = {
    sessionId: wait.sessionId,
    answer: { answers },
  }
  return wait.respond({ ok: true, value })
}

/**
 * Read the runtime model catalog via `remote.models.catalog()` (or `remote.catalog()`),
 * combined with the live session's `modelSelection` projection.
 * Preferred call shape: `readModels(ctx.remote, session)` or `readModels(ctx.remote.models, session)`.
 */
export async function readModels(remote: ModelCatalogRemote, session: SessionFace): Promise<RpcResult<SessionModels>> {
  /* Avoid the `in` operator: Cordis `Service` proxies resolve child services
     such as `remote:models` through their `get` trap, not `has`. */
  const target = remote as {
    models?: { catalog?: () => Promise<RpcResult<ModelCatalog>> }
    catalog?: () => Promise<RpcResult<ModelCatalog>>
    modelCatalog?: () => Promise<RpcResult<ModelCatalog>>
  } | null | undefined
  const models = target?.models
  const catalog = typeof models?.catalog === 'function'
    ? await models.catalog()
    : typeof target?.catalog === 'function'
      ? await target.catalog()
      : typeof target?.modelCatalog === 'function'
        ? await target.modelCatalog()
        : { ok: false as const, error: { code: 'unavailable', message: 'Model catalog unavailable.' } }
  if (!catalog.ok) return catalog
  const current = modelSelectionOf(session.projections?.faceOf('modelSelection')?.getSnapshot())
  return { ok: true, value: catalogToSessionModels(catalog.value, current) }
}

export async function selectModel(
  remote: SessionRemote,
  sessionId: SessionId,
  provider: string,
  model: string,
  reasoningEffort?: string,
): Promise<RpcResult<{ selected: { provider: string; model: string; reasoningEffort?: string } }>> {
  return remote.selectModel({ sessionId, provider, model, reasoningEffort })
}

export function permissionProjection(session: SessionFace): PermissionProjection | undefined {
  const value = session.projections.faceOf('permissions').getSnapshot()
  if (!value || typeof value !== 'object') return undefined
  const projection = value as Partial<PermissionProjection>
  if (typeof projection.currentValue !== 'string' || !Array.isArray(projection.options)) return undefined
  return projection as PermissionProjection
}

export async function selectPermission(session: SessionFace, preset: string): Promise<void> {
  const result = await session.command(`/permission ${preset}`)
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  if (!result.value.matched) throw new Error(t('error.permissionUnsupported'))
}
