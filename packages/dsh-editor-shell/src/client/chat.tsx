import { createPortal } from 'react-dom'
import { OfficialInputActivity } from './official-surfaces.tsx'
import type { OfficialInputActions } from '../model/official-surfaces.ts'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  chatRows,
  loadOlder,
  partialView,
  send,
  stop,
  visibleRunningCalls,
  readModels,
  selectModel } from '../adapter.ts'
import type {
  EditorSessionReference,
  ObservableSource,
  SessionFace,
  SessionId,
  WorkspaceId,
} from '../dsh-compat.ts'
import { MESSAGE_CARDS_SERVICE, type ShellMessageCardContext, type ShellMessageCardRegistry } from '../seats.ts'
import { useObservable } from './components.tsx'
import { isObservableSource } from '../model/components.ts'
import { ActivityDots } from './ui/index.ts'
import { Box, Button as UiButton, Flex, IconButton as UiIconButton, Notice, TextArea } from '../ui/index.ts'
import { takeCreatedChatModelError } from './ui-workspace.ts'
import { t, useLocale } from '../i18n/index.ts'
import {
  canSubmitComposer,
  composerSubmitBlock,
  safeRpcCall,
  type ShellContext,
} from './shared.ts'
import {
  composerSubmitGesture,
  CONVERSATION_SETTINGS_NAMESPACE,
  decodeBusyEnterBehavior,
  DEFAULT_BUSY_ENTER_BEHAVIOR,
  parseInboxQueue,
  resolveSubmitMode,
  type BusyEnterBehavior,
  type ComposerSubmitGesture,
  type SubmitMode,
} from '../model/submission-policy.ts'
import { isImeEvent } from '../ui/ime.ts'
import { CrossIcon, SendIcon, StopIcon } from '../ui/icons.tsx'
import './chat.styles.ts'
import {
  bindOfficialConversation,
  conversationChatSource,
  conversationFace,
  pendingForSession,
  resolveConversationChatTarget,
  DISCONNECTED,
  EMPTY_PENDING,
  EMPTY_TRANSCRIPT,
  type ChatLifecycle,
} from './chat-conversation.ts'
import { chatEmptyPrompt, partnerSuggestionKind, partnerSuggestionTitle } from './chat-empty.ts'
import { PartnerHeader } from '../app/assistant/partner-header.tsx'
import { BOT_INIT_SENTINEL } from 'dsh-editor-workbench/contracts'
import { blocksText } from '../adapter.ts'
import { earlierHistorySource } from '../model/bot-conversation.ts'
import { ChatSearch } from './chat-search.tsx'
import { PartnerEmptyState, PartnerSetupState } from '../app/assistant/partner-empty.tsx'
import { useAuxRailActionsHost } from '../app/shell/aux-rail.tsx'
import { ChatHistory } from './chat-history.tsx'
import { ChatOutlineTrigger, projectionSource } from './chat-outline.tsx'
import {
  countVisibleToolRows,
  earliestLoadedSeq,
  formatOutlineState,
  formatStatsState,
  parseTurnOutline,
  resolveRowTurnSeqs,
  type OutlineItemView,
} from '../model/chat-outline-stats.ts'
import { decideOutlineJump, historyWindowFingerprint } from '../model/chat-outline-jump.ts'
import type { ChatOutgoing } from '../model/chat-history.ts'
import { ModelPicker, type ModelPickerDiagnostics, type ModelPickerState } from './chat-model-picker.tsx'
import { useBotConversation, useBotSettings, type ComposerHandoff } from './bot-conversation.ts'
import type { SettingsRenderSlot } from './settings-plugins.tsx'
import { ProposalCard } from './chat-proposal.tsx'
import {
  buildExpectedVersions,
  proposalBasisItems,
  proposalBasisLine,
  proposalFingerprint,
  proposalTargetBaselines,
  unwrapWorkbenchPrepared,
} from '../model/chat-proposal.ts'
import {
  ChatEntry,
  ChatProcessBlock,
  ChatProcessStack,
  ChatRowView,
  ChatStepFromRow,
  ChatStepHead,
  ChatStepItem,
  PendingCard,
  ProjectContextReceiptView,
  UserBubbleText,
} from './chat-cards.tsx'
import { clusterChatRows } from '../model/chat-cards.ts'
import {
  computeQuoteTriggerPosition,
  prependQuoteToDraft,
  readAssistantSelection,
} from '../model/chat-quotes.ts'
import { sendTurnWithContext, type ActiveDocumentSnapshot } from '../model/turn-context.ts'
const NOOP_SUBSCRIBE = () => () => {}
const UNDEFINED_SNAPSHOT = () => undefined
const EMPTY_INBOX_SOURCE: ObservableSource<unknown> = {
  getSnapshot: UNDEFINED_SNAPSHOT,
  subscribe: NOOP_SUBSCRIBE,
}

export function inboxProjectionSource(session: Pick<SessionFace, 'projections'> | undefined): ObservableSource<unknown> {
  try {
    const face = session?.projections?.faceOf?.('inbox')
    if (face && typeof face.getSnapshot === 'function' && typeof face.subscribe === 'function') {
      return face
    }
  } catch {
    /* Hosts or test doubles without inbox projection degrade cleanly. */
  }
  return EMPTY_INBOX_SOURCE
}

export function useBusyEnterPreference(ctx: ShellContext): BusyEnterBehavior {
  const scope = useMemo(
    () => ctx.configForms?.get<{ busyEnter?: unknown }>(CONVERSATION_SETTINGS_NAMESPACE),
    [ctx],
  )
  const snapshot = useSyncExternalStore(
    scope ? scope.subscribe.bind(scope) : NOOP_SUBSCRIBE,
    scope ? scope.getSnapshot.bind(scope) : UNDEFINED_SNAPSHOT,
    UNDEFINED_SNAPSHOT,
  )
  if (!snapshot || (snapshot.status !== undefined && snapshot.status !== 'ready')) {
    return DEFAULT_BUSY_ENTER_BEHAVIOR
  }
  return decodeBusyEnterBehavior(snapshot.value)
}

export async function settleConversationStop(input: {
  cancel(): Promise<unknown>
  releaseOutgoing(): void
}): Promise<void> {
  try {
    await input.cancel()
  } finally {
    input.releaseOutgoing()
  }
}

export function snapshotQueueKeys(input: {
  durableQueued: readonly { id?: string; rpcId?: string }[]
  durableSteering: readonly { id?: string; rpcId?: string }[]
  queuedSubmissions: readonly { requestId?: string }[]
  pendingSubmissions?: readonly { requestId?: string }[]
}): Set<string> {
  const keys = new Set<string>()
  for (const item of input.durableQueued) {
    if (item.id) keys.add(`id:${item.id}`)
    if (item.rpcId) keys.add(`rpc:${item.rpcId}`)
  }
  for (const item of input.durableSteering) {
    if (item.id) keys.add(`id:${item.id}`)
    if (item.rpcId) keys.add(`rpc:${item.rpcId}`)
  }
  for (const item of input.queuedSubmissions) {
    if (item.requestId) keys.add(`rpc:${item.requestId}`)
  }
  for (const item of input.pendingSubmissions ?? []) {
    if (item.requestId) keys.add(`rpc:${item.requestId}`)
  }
  return keys
}

function isExistingDurableItem(
  item: { id?: string; rpcId?: string },
  existing: ReadonlySet<string> | undefined,
): boolean {
  if (!existing || existing.size === 0) return false
  return (item.id !== undefined && existing.has(`id:${item.id}`))
    || (item.rpcId !== undefined && existing.has(`rpc:${item.rpcId}`))
}

function isExistingPendingItem(
  item: { requestId?: string },
  existing: ReadonlySet<string> | undefined,
): boolean {
  if (!existing || existing.size === 0) return false
  return item.requestId !== undefined && existing.has(`rpc:${item.requestId}`)
}

export function isOutgoingRepresentedInQueue(
  outgoing: ChatOutgoing | null,
  input: {
    durableQueued: readonly { id?: string; rpcId?: string; text: string }[]
    durableSteering: readonly { id?: string; rpcId?: string; text: string }[]
    queuedSubmissions: readonly { requestId?: string; text: string }[]
  },
): boolean {
  if (!outgoing || outgoing.state !== 'accepted') return false
  const existing = outgoing.existingQueueKeys
  return input.durableQueued.some((item) => !isExistingDurableItem(item, existing) && item.text.trim() === outgoing.text)
    || input.durableSteering.some((item) => !isExistingDurableItem(item, existing) && item.text.trim() === outgoing.text)
    || input.queuedSubmissions.some((item) => !isExistingPendingItem(item, existing) && item.text.trim() === outgoing.text)
}

export function bindComposerHandoff(
  previous: ComposerHandoff,
  draft: { current: string },
  restore: boolean,
  setDraft: (text: string) => void,
  notify: () => void,
) {
  // Keep the transferred text available until the native input echoes it.
  const restoring = restore && previous.draft && !draft.current
  if (restoring) draft.current = previous.draft
  previous.onFailure = (value) => {
    const current = draft.current
    setDraft(current && current !== value ? `${value}\n\n${current}` : value)
    notify()
    previous.failed = undefined
  }
  if (previous.failed) previous.onFailure(previous.failed)
  else if (restoring) setDraft(draft.current)
  return () => { previous.onFailure = undefined }
}

export async function submitConversationMessage(input: {
  session: SessionFace
  value: string
  wasRunning: boolean
  busyEnter: BusyEnterBehavior
  gesture: ComposerSubmitGesture
  onBotSubmit(): Promise<{ rolled: boolean; sessionId?: SessionId; blocked?: boolean }>
  retainSession(sessionId: SessionId): { ready: Promise<{ session: SessionFace }>; release(): void }
  sendMessage(face: SessionFace, text: string, mode: SubmitMode, options: { running: boolean }): Promise<{ ok: boolean } | undefined>
}): Promise<{ ok: boolean; targetRunning: boolean; rolled: boolean; blocked?: boolean }> {
  const readLiveRunning = (face: SessionFace): boolean => {
    try {
      return face.getSnapshot?.().running === true
    } catch {
      return false
    }
  }
  if (!input.wasRunning) {
    const { rolled, sessionId: rolledId, blocked } = await input.onBotSubmit()
    if (blocked) {
      return { ok: false, targetRunning: false, rolled: false, blocked: true }
    }
    if (rolled && rolledId) {
      const ref = input.retainSession(rolledId)
      try {
        const { session: face } = await ref.ready
        const targetRunning = readLiveRunning(face)
        const mode = resolveSubmitMode(input.busyEnter, targetRunning, input.gesture, false) ?? 'queue'
        const result = await input.sendMessage(face, input.value, mode, { running: targetRunning })
        return { ok: Boolean(result?.ok), targetRunning, rolled: true }
      } finally {
        ref.release()
      }
    }
  }
  const targetRunning = readLiveRunning(input.session)
  const mode = resolveSubmitMode(input.busyEnter, targetRunning, input.gesture, false) ?? 'queue'
  const result = await input.sendMessage(input.session, input.value, mode, { running: targetRunning })
  return { ok: Boolean(result?.ok), targetRunning, rolled: false }
}


export function Chat({ ctx, session, workspaceId, activePath, getActiveDocTitle, getActiveDocument, renderSlot, sessionRef, hidden, overlay, onConfigure, onApplied, onWritten, onMoved, onLocate, onDraftDirtyChange, onHide, rewriteRequest, onRewriteConsumed }: { ctx: ShellContext; session: SessionFace; workspaceId?: WorkspaceId; activePath?: string; getActiveDocTitle?(): string | undefined; getActiveDocument?(): ActiveDocumentSnapshot | undefined; renderSlot?: SettingsRenderSlot; sessionRef?: EditorSessionReference | null; hidden: boolean; overlay?: boolean; onConfigure(): void; onApplied(path: string): void; onWritten?(path: string): void; onMoved?(from: string, to: string): void; onLocate?(path: string, excerpt: string, start?: number): void; onDraftDirtyChange(dirty: boolean): void; onHide?(): void; rewriteRequest?: { id: number; text: string; workspaceId: WorkspaceId }; onRewriteConsumed?(id: number): void }) {
  const locale = useLocale()
  /* 搭档页头并入辅助栏页签行右端动作位；非栏内挂载（overlay/隐藏）退回内联页头。 */
  const actionsHost = useAuxRailActionsHost()
  const messageCards = (ctx as ShellContext & { [MESSAGE_CARDS_SERVICE]?: ShellMessageCardRegistry })[MESSAGE_CARDS_SERVICE]
  const [messageCardTick, setMessageCardTick] = useState(0)
  useEffect(() => messageCards?.subscribe(() => setMessageCardTick((value) => value + 1)), [messageCards])
  const sessionSource = useMemo(() => {
    const sessionId = session.sessionId
    if (isObservableSource(session)) return session
    const fallback: ChatLifecycle = {
      sessionId,
      pendingSubmissions: [],
      running: false,
      openState: 'open',
      promptError: null,
    }
    return {
      getSnapshot: (): ChatLifecycle => fallback,
      subscribe: () => () => {},
    }
  }, [session])
  const lifecycle = useObservable(sessionSource) as ChatLifecycle
  const snapshot = lifecycle
  const inboxSource = useMemo(() => inboxProjectionSource(session), [session])
  const rawInbox = useObservable(inboxSource)
  const { durableQueued, durableSteering, pendingEchoes: queuedSubmissions } = useMemo(
    () => parseInboxQueue(rawInbox, snapshot.pendingSubmissions),
    [rawInbox, snapshot.pendingSubmissions],
  )
  const busyEnter = useBusyEnterPreference(ctx)
  const pendingSubmitGestureRef = useRef<ComposerSubmitGesture>('enter')
  const chatSource = useMemo(() => conversationChatSource(ctx, session.sessionId), [ctx, session.sessionId])
  const chat = useObservable(chatSource)
  const transcript = chat?.legacy ?? EMPTY_TRANSCRIPT
  const pendingRaw = useObservable(ctx.uiSession?.sessionStatus ?? EMPTY_PENDING)
  const pendingItems = useMemo(
    () => pendingForSession(pendingRaw, session.sessionId),
    [pendingRaw, session.sessionId],
  )
  const botSettings = useBotSettings(ctx)
  const sessionList = useObservable(ctx.sessions.list)
  const workspaceList = useObservable(ctx.workspaces.list)
  const connectionState = useObservable(isObservableSource(ctx.connection.state) ? ctx.connection.state : DISCONNECTED)
  const connected = connectionState === 'connected'
  const [draft, projectNativeDraft] = useState('')
  const nativeInput = useRef<OfficialInputActions | null>(null)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const handoff = useRef<ComposerHandoff>({ draft: '' })
  handoff.current.draft = draft
  const [nativeInputReady, setNativeInputReady] = useState(false)
  const [voiceActive, setVoiceActive] = useState(false)
  const bindNativeInput = useCallback((actions: OfficialInputActions | null) => {
    nativeInput.current = actions
    setNativeInputReady(actions !== null)
  }, [])
  const readNativeDraft = useCallback((text: string) => { draftRef.current = text; projectNativeDraft(text) }, [])
  const setDraft = useCallback((value: string | ((current: string) => string)) => {
    const next = typeof value === 'function' ? value(draftRef.current) : value
    nativeInput.current?.setDraft(next)
  }, [])
  const [note, setNote] = useState('')
  const [outgoing, setOutgoing] = useState<ChatOutgoing | null>(null)
  const [modelRevision, setModelRevision] = useState(0)
  /* ModelPicker 自报状态与诊断：空/不可用时由空态或 composer 提示条主导，
     工具栏的内联设置行让位（inlineSetup=false）。 */
  const [modelState, setModelState] = useState<ModelPickerState>('loading')
  const [modelDiagnostics, setModelDiagnostics] = useState<ModelPickerDiagnostics>({ state: 'loading', failures: [] })
  const modelBlocked = modelState === 'empty' || modelState === 'unavailable'
  const retryModels = () => setModelRevision((value) => value + 1)
  const chatRef = useRef<HTMLElement | null>(null)
  const historyRef = useRef<HTMLDivElement | null>(null)
  const selectionSurfaceRef = useRef<HTMLDivElement | null>(null)
  const selectingQuoteRef = useRef(false)
  const quoteRangeRef = useRef<Range | null>(null)
  const [selectionQuote, setSelectionQuote] = useState<{ text: string; left: number; top: number } | null>(null)
  const bottomPinnedRef = useRef(true)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    const error = takeCreatedChatModelError(session.sessionId)
    if (error) setNote(error)
  }, [session.sessionId])
  /* 初始化回合的思考/流式正文也照常显示,不再强制清空,避免t('chat.replying')随流式块一闪一闪。 */
  const partial = useMemo(() => partialView(transcript), [transcript.partial])
  /* rows 只依赖 nodes 引用:流式期间 partial 每个令牌都换新对象,但 nodes 引用不变,
     历史行得以凭缓存引用跳过重渲染;t() 文案(停止标记/通知行)随 locale 一起失效。 */
  const rows = useMemo(() => chatRows(transcript), [transcript.nodes, locale])
  const historyBlocks = useMemo(() => clusterChatRows(rows, messageCards), [rows, messageCards, messageCardTick])
  const visibleCalls = useMemo(() => visibleRunningCalls(transcript.runningCalls ?? []), [transcript.runningCalls])
  const turnOutlineSource = useMemo(() => projectionSource(session, 'turnOutline'), [session])
  const sessionStatsSource = useMemo(() => projectionSource(session, 'sessionStats'), [session])
  const rawTurnOutline = useObservable(turnOutlineSource)
  const rawSessionStats = useObservable(sessionStatsSource)
  const parsedTurnOutline = useMemo(() => parseTurnOutline(rawTurnOutline), [rawTurnOutline])
  const turnSeqByRowId = useMemo(
    () => resolveRowTurnSeqs(rows, parsedTurnOutline, {
      earliestSeq: earliestLoadedSeq(transcript.nodes),
      hasMore: snapshot.hasMore === true,
    }),
    [rows, parsedTurnOutline, transcript.nodes, snapshot.hasMore],
  )
  const loadedTurnSeqs = useMemo(() => new Set(turnSeqByRowId.values()), [turnSeqByRowId])
  const outlineState = useMemo(
    () => formatOutlineState(rawTurnOutline, loadedTurnSeqs),
    [rawTurnOutline, loadedTurnSeqs],
  )
  const visibleToolCount = useMemo(() => countVisibleToolRows(rows), [rows])
  const statsState = useMemo(
    () => formatStatsState(rawSessionStats, visibleToolCount),
    [rawSessionStats, visibleToolCount],
  )
  const pendingJumpSeqRef = useRef<number | null>(null)
  const jumpFailedRef = useRef(false)
  const jumpHistoryRef = useRef('')
  const prevLoadingOlderRef = useRef(false)
  const jumpSessionIdRef = useRef(session.sessionId)
  const awaitingHistoryRef = useRef(false)
  const [jumpEpoch, setJumpEpoch] = useState(0)
  const scrollToTurnSeq = useCallback((seq: number): boolean => {
    const container = historyRef.current
    if (!container) return false
    const target = container.querySelector<HTMLElement>(`[data-turn-seq="${seq}"]`)
    if (!target) return false
    bottomPinnedRef.current = false
    const reducedMotion = typeof globalThis.matchMedia === 'function'
      && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches
    const behavior: ScrollBehavior = reducedMotion ? 'auto' : 'smooth'
    if (typeof container.scrollTo === 'function'
      && typeof target.getBoundingClientRect === 'function'
      && typeof container.getBoundingClientRect === 'function') {
      const top = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      container.scrollTo({ top: Math.max(0, top), behavior })
    } else if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior, block: 'start' })
    }
    return true
  }, [])
  const handleSelectOutlineTurn = useCallback((item: OutlineItemView) => {
    if (scrollToTurnSeq(item.seq)) {
      pendingJumpSeqRef.current = null
      return
    }
    pendingJumpSeqRef.current = item.seq
    jumpFailedRef.current = false
    jumpHistoryRef.current = historyWindowFingerprint(transcript.nodes)
    prevLoadingOlderRef.current = snapshot.loadingOlder === true
    setJumpEpoch((value) => value + 1)
  }, [scrollToTurnSeq, snapshot.loadingOlder, transcript.nodes])
  useLayoutEffect(() => {
    if (jumpSessionIdRef.current !== session.sessionId) {
      jumpSessionIdRef.current = session.sessionId
      pendingJumpSeqRef.current = null
      jumpFailedRef.current = false
      prevLoadingOlderRef.current = snapshot.loadingOlder === true
      awaitingHistoryRef.current = false
    }
    const targetSeq = pendingJumpSeqRef.current
    const wasLoading = prevLoadingOlderRef.current
    const nowLoading = snapshot.loadingOlder === true
    prevLoadingOlderRef.current = nowLoading
    if (targetSeq === null) return
    const targetFound = scrollToTurnSeq(targetSeq)
    if (targetFound) {
      pendingJumpSeqRef.current = null
      awaitingHistoryRef.current = false
      return
    }
    const loadCycleEnded = wasLoading && !nowLoading
    const currentFp = historyWindowFingerprint(transcript.nodes)
    const loadFailed = jumpFailedRef.current || (loadCycleEnded && snapshot.historyLoadStatus === 'error')
    let historyUnchangedAfterLoad = false
    if (awaitingHistoryRef.current) {
      awaitingHistoryRef.current = false
      historyUnchangedAfterLoad = !nowLoading && currentFp === jumpHistoryRef.current
    } else if (loadCycleEnded && currentFp === jumpHistoryRef.current && !loadFailed) {
      awaitingHistoryRef.current = true
      queueMicrotask(() => setJumpEpoch((value) => value + 1))
      return
    }
    const phase = decideOutlineJump({
      pendingSeq: targetSeq,
      targetFound: false,
      hasMore: snapshot.hasMore === true,
      loadingOlder: nowLoading,
      loadFailed,
      historyUnchangedAfterLoad,
    })
    if (phase === 'fail') {
      pendingJumpSeqRef.current = null
      jumpFailedRef.current = false
      awaitingHistoryRef.current = false
      setNote(t('chat.outlineJumpFailed'))
      return
    }
    if (phase === 'load') {
      jumpHistoryRef.current = currentFp
      void loadOlder(session).catch(() => {
        jumpFailedRef.current = true
        setJumpEpoch((value) => value + 1)
      })
    }
  }, [jumpEpoch, rows, transcript.nodes, snapshot.hasMore, snapshot.loadingOlder, snapshot.historyLoadStatus, session, scrollToTurnSeq])
  const historyPrimed = useRef(false)
  const primedEmpty = useRef(false)
  const initialMessageIds = useRef(new Set<string>())
  const chatAttached = Boolean(conversationFace(ctx) && resolveConversationChatTarget(ctx, session.sessionId))
  useLayoutEffect(() => {
    if (!historyPrimed.current) {
      if (!chatAttached && rows.length === 0) return
      for (const row of rows) initialMessageIds.current.add(row.id)
      historyPrimed.current = true
      primedEmpty.current = rows.length === 0
      return
    }
    if (primedEmpty.current && rows.length > 0 && !outgoing) {
      for (const row of rows) initialMessageIds.current.add(row.id)
      primedEmpty.current = false
    }
  }, [chatAttached, rows, outgoing])
  const isNewMessage = (id: string): boolean => historyPrimed.current && !initialMessageIds.current.has(id)
  const hasTurnError = rows.some((row) => row.id.startsWith('turn-error:'))
  const workspace = workspaceList.items.find((item) => item.workspaceId === workspaceId)
  const handleApplied = useCallback((path: string) => {
    onApplied(path)
  }, [onApplied])
  /* 记忆化:整份 context 作为 memo 行的 prop,引用稳定行才跳得过重渲染。 */
  const bot = useBotConversation({
    ctx, workspaceId, session,
    workspaceIdFor: () => workspaceId,
    running: snapshot.running,
    pendingCount: pendingItems.length,
    botSettings,
    hidden,
    captureView: () => {
      // Only a send settling after this point needs its failure forwarded.
      handoff.current.failed = undefined
      return {
        rows, partial: Boolean(snapshot.hasMore),
        viewport: { scrollTop: historyRef.current?.scrollTop ?? 0, pinned: bottomPinnedRef.current, composer: handoff.current },
      }
    },
  })
  // Wait for the native input's first projection before restoring a rollover draft.
  // The old submit may settle on either side of that mount.
  const restoredDraft = useRef(false)
  useLayoutEffect(() => {
    const previous = bot.initialViewport?.composer
    if (!previous || !nativeInputReady) return
    // Rebind the same channel across consecutive switches so a late failure
    // reaches the newest composer even after the intermediate one unmounts.
    handoff.current = previous
    const restore = !restoredDraft.current
    restoredDraft.current = true
    return bindComposerHandoff(previous, draftRef, restore, setDraft, () => setNote(t('chat.sendFailedRetry')))
  }, [bot.initialViewport, nativeInputReady, setDraft])
  const restoreViewport = useRef(bot.initialViewport)
  useLayoutEffect(() => {
    const el = historyRef.current
    if (!el || hidden) return
    const viewport = restoreViewport.current
    if (viewport) {
      restoreViewport.current = undefined
      bottomPinnedRef.current = viewport.pinned
      el.scrollTop = viewport.scrollTop
    }
    if (bottomPinnedRef.current) el.scrollTop = el.scrollHeight
  }, [hidden, bot.history, rows, partial, outgoing, visibleCalls, durableQueued, durableSteering, queuedSubmissions, pendingItems, snapshot.running])

  const liveRead = useRef(false)
  const [lastReadWindow, setLastReadWindow] = useState<string>()
  const liveWindow = historyWindowFingerprint(transcript.nodes)
  const historyFailed = snapshot.hasMore
    ? lastReadWindow === 'error' || lastReadWindow === liveWindow || snapshot.historyLoadStatus === 'error'
    : bot.historyFailed
  const readEarlier = useCallback((retry = false) => {
    const el = historyRef.current
    if (!el || hidden || liveRead.current || pendingJumpSeqRef.current !== null || snapshot.openState !== 'open') return
    const source = earlierHistorySource({
      clientHeight: el.clientHeight, scrollTop: el.scrollTop, hasMore: snapshot.hasMore,
      loading: snapshot.loadingOlder || snapshot.historyLoadStatus === 'loading',
      failed: historyFailed, hasEarlier: bot.hasEarlier, retry,
    })
    if (source === 'previous') void bot.loadEarlier()
    if (source !== 'live') return
    liveRead.current = true
    setLastReadWindow(undefined)
    // Recheck short pages even when the subscription rendered before the RPC settled.
    // A resolved read with no progress must also wait for explicit retry.
    void loadOlder(session).then(
      () => setLastReadWindow(liveWindow),
      () => setLastReadWindow('error'),
    ).finally(() => { liveRead.current = false })
  }, [hidden, session, snapshot.openState, snapshot.hasMore, snapshot.loadingOlder, snapshot.historyLoadStatus, historyFailed, liveWindow, bot.hasEarlier, bot.loadEarlier])
  useEffect(() => {
    readEarlier()
  }, [readEarlier, bot.history, lastReadWindow])
  useEffect(() => {
    const el = historyRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => readEarlier())
    observer.observe(el)
    return () => observer.disconnect()
  }, [readEarlier])
  const initTurnActive = snapshot.running
    && transcript.nodes.some((node) => node.kind === 'user' && blocksText(((node as { content?: readonly unknown[] }).content ?? []) as readonly unknown[]).startsWith(BOT_INIT_SENTINEL))
    && !rows.some((row) => row.role === 'assistant')
  const messageCardContext = useMemo<ShellMessageCardContext>(() => ({
    sessionId: session.sessionId,
    locale,
    onApplied: (path) => onWritten?.(path),
    onMoved: (from, to) => onMoved?.(from, to),
    onLocate: (path, excerpt, start) => onLocate?.(path, excerpt, start),
    refresh: (scope) => {
      if (scope === 'overview') return
      if (scope === 'tree') onWritten?.('')
      else onWritten?.(activePath ?? '')
    },
    note: setNote,
  }), [session.sessionId, locale, onWritten, onMoved, onLocate, activePath])
  /* 空白对话:输入框只留占位提示,不贴说明文字。 */
  // Show the earlier segments only once the live window reaches their boundary.
  const visibleHistory = snapshot.hasMore ? undefined : bot.history
  const firstPrevious = visibleHistory?.find((segment) => segment.rows.length)
  const showEmptyHistory = rows.length === 0
    && Boolean(bot.state) && !bot.hasEarlier && !firstPrevious && !historyFailed
    && !snapshot.hasMore && !snapshot.loadingOlder && snapshot.openState === 'open' && chatAttached
    && !outgoing
    && !snapshot.running
    && durableQueued.length === 0
    && durableSteering.length === 0
    && queuedSubmissions.length === 0
    && visibleCalls.length === 0
    && !partial.text
    && !partial.thinking
    && pendingItems.length === 0
  const composerPlaceholder = useMemo(
    () => chatEmptyPrompt(),
    [locale],
  )
  useEffect(() => { onDraftDirtyChange(Boolean(draft.trim())) }, [draft, onDraftDirtyChange])
  const stagedRewrite = useRef<{ text: string; sessionId: SessionId }>()
  useEffect(() => {
    const staged = stagedRewrite.current
    if (staged && staged.sessionId !== session.sessionId) {
      stagedRewrite.current = undefined
      return
    }
    if (hidden || !connected || !nativeInputReady || voiceActive || bot.rolling || snapshot.running || snapshot.removed || outgoing?.state === 'sending' || outgoing?.state === 'accepted') return
    if (staged) {
      if (!draft) return
      // Wait for the native input to echo the draft before submitting it.
      // If the author edits it first, keep their text for manual submission.
      stagedRewrite.current = undefined
      if (draft === staged.text) composerRef.current?.form?.requestSubmit()
      return
    }
    if (!rewriteRequest || rewriteRequest.workspaceId !== workspaceId || draft.trim()) return
    stagedRewrite.current = { text: rewriteRequest.text, sessionId: session.sessionId }
    fillComposerDraft(rewriteRequest.text)
    onRewriteConsumed?.(rewriteRequest.id)
  }, [rewriteRequest, workspaceId, session.sessionId, onRewriteConsumed, hidden, connected, nativeInputReady, voiceActive, bot.rolling, draft, snapshot.running, snapshot.removed, outgoing?.state])
  useEffect(() => {
    setOutgoing(null)
  }, [session.sessionId])
  const outgoingIsCanonical = Boolean(outgoing && rows.slice(outgoing.afterRows)
    .some((row) => row.role === 'user' && row.text.trim() === outgoing.text))
  const outgoingIsQueued = isOutgoingRepresentedInQueue(outgoing, {
    durableQueued,
    durableSteering,
    queuedSubmissions,
  })
  const composerCanSubmit = canSubmitComposer({
    draft,
    connected: Boolean(connected),
    removed: snapshot.removed === true,
    outgoingState: outgoing?.state,
  })
  /* 禁用原因同判禁条件一一对应，禁用态通过 title 暴露给作者。 */
  const sendBlock = composerSubmitBlock({
    draft,
    connected: Boolean(connected),
    removed: snapshot.removed === true,
    outgoingState: outgoing?.state,
    voiceActive,
    nativeInputReady,
  })
  useEffect(() => {
    if (outgoingIsCanonical || outgoingIsQueued) setOutgoing(null)
  }, [outgoingIsCanonical, outgoingIsQueued])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const gesture = pendingSubmitGestureRef.current
    pendingSubmitGestureRef.current = 'enter'
    if (!composerCanSubmit || voiceActive || !nativeInputReady) return
    const wasRunning = snapshot.running
    const value = draft.trim()
    const existingQueueKeys = snapshotQueueKeys({
      durableQueued,
      durableSteering,
      queuedSubmissions,
      pendingSubmissions: snapshot.pendingSubmissions,
    })
    bottomPinnedRef.current = true
    setOutgoing({ text: value, state: 'sending', afterRows: rows.length, existingQueueKeys })
    setDraft('')
    setNote('')
    const transfer = handoff.current
    transfer.draft = ''
    /* 点击发送时就取文档快照：这条消息属于点击时的作品，等换段检查期间切走的文档不跟进。 */
    const document = getActiveDocument?.()
    const sendFailed = (blocked = false) => {
      setOutgoing((current) => current?.text === value ? blocked ? null : { ...current, state: 'failed' } : current)
      if (transfer.onFailure) transfer.onFailure(value)
      else {
        transfer.failed = value
        setDraft((current) => current || value)
        setNote(t('chat.sendFailedRetry'))
      }
    }
    void submitConversationMessage({
      session,
      value,
      wasRunning,
      busyEnter,
      gesture,
      onBotSubmit: () => bot.onSubmit(),
      retainSession: (id) => ctx.sessions.retain(id, { source: 'workspaceOperation' }),
      sendMessage: (face, text, mode, options) => sendTurnWithContext({
        scope: workspaceId ?? `session:${session.sessionId}`,
        userRequest: text,
        document,
        running: options.running,
        send: (wire) => send(face, wire, mode),
      }),
    }).then((result) => {
      if (!result || !result.ok) {
        sendFailed(result?.blocked)
        return
      }
      /* 忙碌期间的排队/插话由宿主 inbox 投影接管，换段发送的目标会话已切换：
         立即解除本地 outgoing 锁，避免阻塞输入或出现重复气泡。 */
      if (result.targetRunning || result.rolled) {
        setOutgoing((current) => current?.text === value ? null : current)
        return
      }
      setOutgoing((current) => current?.text === value ? { ...current, state: 'accepted' } : current)
    }).catch(() => sendFailed())
  }
  /* §5 空状态建议：点击只填入草稿并聚焦输入框，绝不发送。 */
  const fillComposerDraft = (text: string) => {
    draftRef.current = text
    if (nativeInput.current) nativeInput.current.setDraft(text)
    else projectNativeDraft(text)
    composerRef.current?.focus()
  }
  const quoteCanApply = !hidden && !snapshot.removed && !voiceActive
  const dismissSelectionQuote = useCallback(() => {
    quoteRangeRef.current = null
    setSelectionQuote(null)
  }, [])
  const syncSelectionQuote = useCallback(() => {
    if (!quoteCanApply) {
      dismissSelectionQuote()
      return
    }
    const chatEl = chatRef.current
    const historyEl = historyRef.current
    if (!chatEl || !historyEl) {
      dismissSelectionQuote()
      return
    }
    const doc = chatEl.ownerDocument
    if (selectionSurfaceRef.current?.contains(doc.activeElement)) return
    const hit = readAssistantSelection(historyEl, doc.getSelection())
    if (!hit) {
      dismissSelectionQuote()
      return
    }
    const historyRect = historyEl.getBoundingClientRect()
    const chatRect = chatEl.getBoundingClientRect()
    const clientRects = Array.from(hit.range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0)
    const anchorRect = clientRects.find((rect) => rect.bottom > historyRect.top && rect.top < historyRect.bottom)
      ?? hit.range.getBoundingClientRect()
    const position = computeQuoteTriggerPosition({ chatRect, historyRect, anchorRect })
    if (!position) {
      dismissSelectionQuote()
      return
    }
    quoteRangeRef.current = hit.range.cloneRange()
    setSelectionQuote({ text: hit.text, ...position })
  }, [dismissSelectionQuote, quoteCanApply])

  useEffect(() => {
    if (!quoteCanApply) {
      dismissSelectionQuote()
      return
    }
    const historyEl = historyRef.current
    const doc = historyEl?.ownerDocument
    if (!historyEl || !doc) return
    const onPointerDown = () => { selectingQuoteRef.current = true }
    const onPointerUp = () => {
      if (!selectingQuoteRef.current) return
      selectingQuoteRef.current = false
      syncSelectionQuote()
    }
    const onPointerInterrupt = () => {
      selectingQuoteRef.current = false
    }
    const onSelectionChange = () => {
      if (selectingQuoteRef.current) return
      syncSelectionQuote()
    }
    const onScroll = () => {
      if (quoteRangeRef.current !== null) syncSelectionQuote()
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && quoteRangeRef.current !== null) {
        dismissSelectionQuote()
      }
    }
    historyEl.addEventListener('pointerdown', onPointerDown)
    historyEl.addEventListener('scroll', onScroll, { passive: true })
    doc.addEventListener('pointerup', onPointerUp)
    doc.addEventListener('pointercancel', onPointerInterrupt)
    doc.addEventListener('dragend', onPointerInterrupt)
    doc.addEventListener('selectionchange', onSelectionChange)
    doc.addEventListener('keydown', onKeyDown)
    return () => {
      selectingQuoteRef.current = false
      historyEl.removeEventListener('pointerdown', onPointerDown)
      historyEl.removeEventListener('scroll', onScroll)
      doc.removeEventListener('pointerup', onPointerUp)
      doc.removeEventListener('pointercancel', onPointerInterrupt)
      doc.removeEventListener('dragend', onPointerInterrupt)
      doc.removeEventListener('selectionchange', onSelectionChange)
      doc.removeEventListener('keydown', onKeyDown)
    }
  }, [dismissSelectionQuote, quoteCanApply, syncSelectionQuote])

  useEffect(() => {
    dismissSelectionQuote()
  }, [dismissSelectionQuote, session.sessionId])

  const quoteIntoComposer = useCallback((excerpt: string) => {
    if (!quoteCanApply) return
    const next = prependQuoteToDraft(draftRef.current, excerpt)
    if (next === draftRef.current) return
    fillComposerDraft(next)
    requestAnimationFrame(() => {
      const el = composerRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(next.length, next.length)
    })
  }, [quoteCanApply])

  const applySelectionQuote = useCallback(() => {
    const doc = chatRef.current?.ownerDocument
    const live = doc ? readAssistantSelection(historyRef.current, doc.getSelection()) : null
    const excerpt = live?.text ?? selectionQuote?.text ?? ''
    if (!excerpt) {
      dismissSelectionQuote()
      return
    }
    quoteIntoComposer(excerpt)
    doc?.getSelection()?.removeAllRanges()
    dismissSelectionQuote()
  }, [dismissSelectionQuote, quoteIntoComposer, selectionQuote])
  const stitched = useMemo(() => <>
    {visibleHistory?.flatMap((segment) => clusterChatRows(segment.rows, messageCards).map((block) => block.kind === 'steps'
      ? <ChatProcessBlock key={`${segment.sessionId}:${block.rows[0]!.id}`} rows={block.rows} enter={false} />
      : <ChatRowView
          key={`${segment.sessionId}:${block.row.id}`}
          row={block.row}
          ctx={ctx}
          sessionId={session.sessionId}
          locale={locale}
          cardTick={messageCardTick}
          enter={false}
          messageCards={messageCards}
          messageCardContext={messageCardContext}
          renderSlot={renderSlot}
          sessionRef={sessionRef}
          onApplied={handleApplied} />))}
    {initTurnActive ? <div className="chat-bot-init"><ActivityDots /> {t('chat.botInitializing')}</div> : null}
  </>, [visibleHistory, messageCards, ctx, session.sessionId, locale, messageCardTick, messageCardContext, renderSlot, sessionRef, handleApplied, initTurnActive])
  const suggestionKind = partnerSuggestionKind(activePath)
  const partnerHeader = <PartnerHeader
    trailing={<>
      <ChatSearch ctx={ctx} sessionId={session.sessionId} locale={locale} />
      <ChatOutlineTrigger
        key={session.sessionId}
        locale={locale}
        outline={outlineState}
        stats={statsState}
        hasMore={snapshot.hasMore}
        onSelectTurn={handleSelectOutlineTurn} />
      {overlay && onHide ? <UiIconButton
        label={t('chat.closeAssistant')}
        onClick={onHide}>
        <CrossIcon size="sm" />
      </UiIconButton> : null}
    </>} />
  return (
    <aside
      ref={chatRef}
      className={overlay ? 'chat chat-overlay' : 'chat'}
      aria-label={t('chat.assistant')}
      hidden={hidden}
      {...(hidden ? { inert: '' } : {})}
      data-chat-face={conversationFace(ctx) ? 'official' : 'missing'}
      data-chat-nodes={String(transcript.nodes.length)}>
      {actionsHost && !hidden
        ? createPortal(partnerHeader, actionsHost)
        : <header className="chat-header">{partnerHeader}</header>}
      <ChatHistory
        ctx={ctx} session={session} locale={locale} hidden={hidden} renderSlot={renderSlot} sessionRef={sessionRef}
        snapshot={snapshot} historyRef={historyRef} bottomPinnedRef={bottomPinnedRef} stitched={stitched}
        firstRowKey={firstPrevious ? `${firstPrevious.sessionId}:${firstPrevious.rows[0]!.id}` : rows[0]?.id}
        onHistoryScroll={readEarlier} retryHistory={historyFailed ? () => readEarlier(true) : undefined}
        historyBlocks={historyBlocks} messageCards={messageCards} messageCardTick={messageCardTick}
        messageCardContext={messageCardContext} handleApplied={handleApplied} isNewMessage={isNewMessage}
        partial={partial} hasPartial={Boolean(transcript.partial)} visibleCalls={visibleCalls}
        queuedSubmissions={queuedSubmissions} durableQueued={durableQueued} durableSteering={durableSteering} pendingItems={pendingItems} outgoing={outgoing}
        outgoingIsCanonical={outgoingIsCanonical || outgoingIsQueued} hasTurnError={hasTurnError}
        turnSeqByRowId={turnSeqByRowId}
        empty={showEmptyHistory
          ? (modelBlocked
            ? <PartnerSetupState
              unavailable={modelState === 'unavailable'}
              detail={modelState === 'unavailable' ? modelDiagnostics.error : undefined}
              onConfigure={onConfigure}
              onRetry={retryModels} />
            : (bot.state?.projectEmpty
            ? <div className="chat-bot-greeting">{t('chat.botGreeting')}</div>
            : <PartnerEmptyState
              title={partnerSuggestionTitle(activePath, workspace?.title, getActiveDocTitle?.())}
              kind={suggestionKind}
              onPick={fillComposerDraft} />))
          : null}
        />
      {selectionQuote && quoteCanApply ? (
        <div
          ref={selectionSurfaceRef}
          className="chat-quote-selection"
          style={{ left: `${selectionQuote.left}px`, top: `${selectionQuote.top}px` }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              dismissSelectionQuote()
            }
          }}>
          <UiButton
            type="button"
            variant="secondary"
            size="sm"
            className="chat-quote-trigger"
            data-testid="dsh-chat-quote-trigger"
            aria-label={t('chat.quoteReply')}
            onPointerDown={(event) => { event.preventDefault() }}
            onClick={applySelectionQuote}>
            {t('chat.quoteReply')}
          </UiButton>
        </div>
      ) : null}
      <form className="composer" onSubmit={submit}>
        {!connected ? <div className="composer-status" role="status">
          <ActivityDots />
          {t('chat.reconnecting')}
        </div> : null}
        <TextArea
          ref={composerRef}
          minRows={1}
          maxRows={8}
          value={draft}
          disabled={!nativeInputReady || voiceActive}
          onChange={setDraft}
          onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
            const composing = isImeEvent({ isComposing: event.nativeEvent.isComposing, keyCode: event.nativeEvent.keyCode })
            const gesture = composerSubmitGesture({
              key: event.key,
              shiftKey: event.shiftKey,
              altKey: event.altKey,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              repeat: event.repeat,
              isComposing: event.nativeEvent.isComposing,
              keyCode: event.nativeEvent.keyCode,
            })
            if (!gesture || composing) return
            if (resolveSubmitMode(busyEnter, snapshot.running, gesture, composing) === null) return
            event.preventDefault()
            pendingSubmitGestureRef.current = gesture
            event.currentTarget.form?.requestSubmit()
          }}
          placeholder={composerPlaceholder}
          aria-label={t('chat.inputLabel')} />
        {note ? <Notice
          tone="danger"
          className="composer-note"
          title={note}
          action={note === t('chat.defaultModelFailed') ? <UiButton variant="secondary" size="sm" type="button" onClick={onConfigure}>
            {t('chat.fixDefaultModel')}
          </UiButton> : undefined} /> : null}
        {!showEmptyHistory && modelBlocked ? <Notice
          tone="warning"
          className="composer-note"
          title={modelState === 'unavailable' ? (modelDiagnostics.error || t('chat.apiUnavailable')) : t('chat.noModels')}
          action={<Flex gap="2" wrap="nowrap">
            {modelState === 'unavailable' ? <>
              <UiButton variant="secondary" size="sm" type="button" onClick={retryModels}>{t('common.retry')}</UiButton>
              <UiButton variant="secondary" size="sm" type="button" onClick={onConfigure}>{t('chat.setApi')}</UiButton>
            </> : <>
              <UiButton variant="secondary" size="sm" type="button" onClick={onConfigure}>{t('chat.setApi')}</UiButton>
              <UiButton variant="secondary" size="sm" type="button" onClick={retryModels}>{t('common.retry')}</UiButton>
            </>}
          </Flex>} /> : null}
        <Flex className="composer-toolbar" align="center" justify="between" gap="2" wrap="nowrap" minWidth="0">
          <Box className="composer-model" flexGrow="1" minWidth="0">
            <ModelPicker
              key={`${session.sessionId}:${modelRevision}`}
              ctx={ctx}
              session={session}
              onConfigure={onConfigure}
              inlineSetup={false}
              disabled={snapshot.running || bot.rolling}
              onStateChange={setModelState}
              onDiagnosticsChange={setModelDiagnostics}
              onSelectModel={async (provider, model, reasoningEffort) => {
                const read = await readModels(ctx.remote, session)
                const current = read.ok ? read.value.current : undefined
                const differs = !current || current.provider !== provider || current.model !== model
                if (differs && rows.length > 0) {
                  const ok = await bot.rollover('model-switch', { provider, model, reasoningEffort })
                  return { ok }
                }
                const selected = await selectModel(ctx.remote.session, session.sessionId, provider, model, reasoningEffort)
                return { ok: selected.ok }
              }} />
          </Box>
          <OfficialInputActivity ctx={ctx} sessionId={session.sessionId} locked={!connected || hidden}
            expanded={voiceActive}
            getSelection={() => ({ start: composerRef.current?.selectionStart ?? draftRef.current.length, end: composerRef.current?.selectionEnd ?? draftRef.current.length, length: draftRef.current.length })}
            onActiveChange={setVoiceActive} onDraft={readNativeDraft} onBind={bindNativeInput} />
          <Flex className="composer-actions" align="center" gap="2" flexShrink="0">
            {snapshot.running ? <UiIconButton
              className="chat-stop"
              variant="secondary"
              label={t('chat.stop')}
              onClick={() => {
                void settleConversationStop({
                  cancel: () => stop(session),
                  releaseOutgoing: () => setOutgoing(null),
                })
              }}>
              <StopIcon size="sm" />
            </UiIconButton> : null}
            <UiIconButton
              className="send"
              variant="primary"
              type="submit"
              label={t('chat.send')}
              title={sendBlock ? t(`chat.sendBlocked.${sendBlock}`) : undefined}
              disabled={sendBlock !== null}>
              <SendIcon size="sm" />
            </UiIconButton>
          </Flex>
        </Flex>
      </form>
    </aside>
  );
}


/* 拆分后的再导出,保持既有 import 路径不变。 */
export {
  bindOfficialConversation,
  conversationChatSource,
  conversationFace,
  pendingForSession,
  DISCONNECTED,
  ModelPicker,
  ProposalCard,
  buildExpectedVersions,
  proposalBasisItems,
  proposalBasisLine,
  proposalFingerprint,
  proposalTargetBaselines,
  unwrapWorkbenchPrepared,
  ChatEntry,
  ChatProcessBlock,
  ChatProcessStack,
  ChatRowView,
  ChatStepFromRow,
  ChatStepHead,
  ChatStepItem,
  clusterChatRows,
  PendingCard,
  ProjectContextReceiptView,
  UserBubbleText,
}
