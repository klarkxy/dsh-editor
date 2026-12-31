import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { WORKBENCH_RPC_CHANNEL, type BotCheckResult, type BotHistoryRow, type BotRecap, type BotRolloverReason, type BotStateView } from 'dsh-editor-workbench/contracts'
import { safeRpcCall } from './shared.ts'
import { readModels, selectModel, send, type ChatRow } from '../adapter.ts'
import type { SessionFace, SessionId } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'
import { BOT_SETTINGS_DEFAULTS, decodeBotSettings, type BotSettings } from '../bot-settings.ts'
import { rolloverGuardBlocked, rolloverReasonAfterTurn, rolloverReasonOnSubmit, type BotGuard } from '../model/bot-conversation.ts'

/** ui-bot namespace values via the client settings scope; defaults when unavailable. */
export function useBotSettings(ctx: ShellContext): BotSettings {
  const scope = (ctx as { configForms?: { get<T>(ns: string): { getSnapshot(): { value?: T }; subscribe(listener: () => void): () => void } } }).configForms?.get<Record<string, unknown>>('ui-bot')
  /* getSnapshot must return a stable reference — decodeBotSettings allocates a
     fresh object every call, which makes useSyncExternalStore loop forever
     (React #185). Cache the decoded value per input. */
  const cache = useRef<{ raw: unknown; decoded: BotSettings }>({ raw: undefined, decoded: BOT_SETTINGS_DEFAULTS })
  const snapshot = () => {
    const raw = scope?.getSnapshot().value
    if (raw === cache.current.raw) return cache.current.decoded
    const decoded = decodeBotSettings(raw)
    const same = decoded.idleRecapMinutes === cache.current.decoded.idleRecapMinutes && decoded.cacheTtlMinutes === cache.current.decoded.cacheTtlMinutes
    if (!same) cache.current = { raw, decoded }
    else cache.current.raw = raw
    return cache.current.decoded
  }
  return useSyncExternalStore(
    scope ? scope.subscribe.bind(scope) : () => () => {},
    snapshot,
    () => BOT_SETTINGS_DEFAULTS,
  )
}

export function botRpc<T>(ctx: ShellContext, endpoint: string, body: Record<string, unknown>) {
  return safeRpcCall<T>(() => ctx.connection.rpc.call(WORKBENCH_RPC_CHANNEL, endpoint, body))
}

export type SegmentTimeline = {
  sessionId: string
  rows: ChatRow[]
  /** A live window carried across rollover can still lack its oldest rows. */
  partial?: boolean
}

export type ComposerHandoff = { draft: string; failed?: string; onFailure?(value: string): void }
type Viewport = { scrollTop: number; pinned: boolean; composer?: ComposerHandoff }
type Transition = { workspaceId: string; target: SessionId; history: SegmentTimeline[]; viewport: Viewport }
// The shell remounts Chat on openSession. Hand off only this mounted view to its successor.
const transitions = new WeakMap<ShellContext, Transition>()

/**
 * Monotonic merge of two `BotRecap` values comparing `(sessionId, afterSeq, createdAt)`.
 * Never regresses a known recap back to `undefined` or an older entry.
 */
export function mergeRecap(
  prev: BotRecap | undefined,
  next: BotRecap | undefined,
): BotRecap | undefined {
  if (!prev) return next
  if (!next) return prev
  if (prev.sessionId === next.sessionId) {
    if (next.afterSeq !== prev.afterSeq) return next.afterSeq > prev.afterSeq ? next : prev
    if (next.createdAt !== prev.createdAt) return next.createdAt > prev.createdAt ? next : prev
    return prev.text === next.text ? prev : next
  }
  if (next.createdAt !== prev.createdAt) return next.createdAt > prev.createdAt ? next : prev
  if (next.afterSeq !== prev.afterSeq) return next.afterSeq > prev.afterSeq ? next : prev
  return next
}

type TargetModelSelection = { provider: string; model: string; reasoningEffort?: string }
type PendingOpenSegment = { sessionId: SessionId; targetModel?: TargetModelSelection }

export type BotConversationState = {
  state?: BotStateView
  history: SegmentTimeline[]
  rolling: boolean
  rollingFailed: boolean
  initialViewport?: Viewport
  hasEarlier: boolean
  historyFailed: boolean
  loadEarlier(): Promise<void>
  refresh(targetSessionId?: SessionId): Promise<void>
  rollover(reason: BotRolloverReason, targetModel?: TargetModelSelection): Promise<boolean>
  onSubmit(): Promise<{ rolled: boolean; sessionId?: SessionId; blocked?: boolean }>
  onTurnEnded(): void
  markActivity(): void
}

const IDLE_REFRESH_THROTTLE_MS = 1000

export function useBotConversation({
  ctx,
  workspaceId,
  session,
  workspaceIdFor: _workspaceIdFor,
  running,
  pendingCount,
  botSettings,
  captureView,
  hidden = false,
}: {
  ctx: ShellContext
  workspaceId?: string
  session?: SessionFace
  workspaceIdFor(sessionId: SessionId): string | undefined
  running: boolean
  pendingCount: number
  botSettings: { idleRecapMinutes: number; cacheTtlMinutes: number }
  captureView?(): { rows: ChatRow[]; partial: boolean; viewport: Viewport }
  hidden?: boolean
}): BotConversationState {
  const sessionId = session?.sessionId as SessionId | undefined
  const [state, setState] = useState<BotStateView>()
  const [transition] = useState(() => {
    const next = transitions.get(ctx)
    return next && next.workspaceId === workspaceId && next.target === sessionId ? next : undefined
  })
  useEffect(() => {
    if (transition && transitions.get(ctx) === transition) transitions.delete(ctx)
  }, [ctx, transition])
  const [history, setHistory] = useState<SegmentTimeline[]>(transition?.history ?? [])
  const [stateFailed, setStateFailed] = useState(false)
  const [segmentFailed, setSegmentFailed] = useState(false)
  const reading = useRef<string>()
  const captureRef = useRef(captureView)
  captureRef.current = captureView
  const [rolling, setRolling] = useState(false)
  const [rollingFailed, setRollingFailed] = useState(false)
  const rollingRef = useRef(false)
  const rolledTo = useRef<SessionId | undefined>()
  const pendingOpenRef = useRef<PendingOpenSegment | undefined>()
  const deferredReason = useRef<BotRolloverReason | undefined>()
  const wasRunning = useRef(false)
  const wasHiddenRef = useRef(hidden)
  const guardRef = useRef({ running, pendingCount })
  guardRef.current = { running, pendingCount }
  const historyRef = useRef<SegmentTimeline[]>(history)
  historyRef.current = history
  const refreshTicket = useRef(0)
  const activeSessionRef = useRef<SessionId | undefined>(sessionId)
  activeSessionRef.current = sessionId
  const lastUserActivityAtRef = useRef(Date.now())
  const lastIdleRefreshAtRef = useRef(0)
  const idleRecapMinutesRef = useRef(botSettings.idleRecapMinutes)
  idleRecapMinutesRef.current = botSettings.idleRecapMinutes

  const refresh = useCallback(async (targetSessionId?: SessionId) => {
    const id = targetSessionId ?? sessionId
    if (!id) return
    const ticket = ++refreshTicket.current
    const result = await botRpc<BotStateView>(ctx, 'bot.state', { sessionId: id })
    if (ticket !== refreshTicket.current) return
    setStateFailed(!result.ok)
    if (result.ok) {
      setState((prev) => {
        const next = result.value
        const prevLatest = prev?.latestRecap
        const targetSegment = next.current ?? id
        const mergedLatest = prevLatest && prevLatest.sessionId === targetSegment
          ? mergeRecap(prevLatest, next.latestRecap)
          : next.latestRecap
        if (!mergedLatest) return next
        const sameAsNext = mergedLatest === next.latestRecap
        const hasRecap = next.recaps.some(
          (item) => item.sessionId === mergedLatest.sessionId
            && item.afterSeq === mergedLatest.afterSeq
            && item.createdAt === mergedLatest.createdAt,
        )
        if (sameAsNext && hasRecap) return next
        return {
          ...next,
          latestRecap: mergedLatest,
          recaps: hasRecap ? next.recaps : [...next.recaps, mergedLatest],
        }
      })
    }
  }, [ctx, sessionId])

  const syncRecapFromCheck = useCallback((check: BotCheckResult | undefined) => {
    const latestRecap = check?.latestRecap
    if (!latestRecap) return
    setState((current) => {
      if (!current) return current
      const merged = mergeRecap(current.latestRecap, latestRecap)
      if (!merged) return current
      const prev = current.latestRecap
      const latestUnchanged = prev !== undefined
        && prev.sessionId === merged.sessionId
        && prev.afterSeq === merged.afterSeq
        && prev.createdAt === merged.createdAt
        && prev.text === merged.text
      const exists = current.recaps.some(
        (item) => item.sessionId === merged.sessionId
          && item.afterSeq === merged.afterSeq
          && item.createdAt === merged.createdAt,
      )
      if (latestUnchanged && exists) return current
      return {
        ...current,
        latestRecap: merged,
        recaps: exists ? current.recaps : [...current.recaps, merged],
      }
    })
  }, [])

  useEffect(() => {
    void refresh()
    deferredReason.current = undefined
    pendingOpenRef.current = undefined
    wasRunning.current = false
    reading.current = undefined
  }, [refresh])

  /* Refresh persisted bot.state when the partner panel becomes visible again. */
  useEffect(() => {
    const becameVisible = wasHiddenRef.current && !hidden
    wasHiddenRef.current = hidden
    if (becameVisible && sessionId) void refresh()
  }, [hidden, sessionId, refresh])

  /* Refresh persisted bot.state (including host-computed latestRecap) on
     window focus, tab visibility, and foreground return after an idle gap,
     without client polling or cold LLM calls. */
  useEffect(() => {
    if (!sessionId) return
    const onFocus = () => { void refresh() }
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refresh()
      }
    }
    const onUserActivity = () => {
      const now = Date.now()
      const prev = lastUserActivityAtRef.current
      lastUserActivityAtRef.current = now
      const thresholdMs = idleRecapMinutesRef.current * 60_000
      if (
        thresholdMs > 0
        && now - prev >= thresholdMs
        && now - lastIdleRefreshAtRef.current >= IDLE_REFRESH_THROTTLE_MS
      ) {
        lastIdleRefreshAtRef.current = now
        void refresh()
      }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onFocus)
      window.addEventListener('pointerdown', onUserActivity, { passive: true })
      window.addEventListener('keydown', onUserActivity, { passive: true })
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onFocus)
        window.removeEventListener('pointerdown', onUserActivity)
        window.removeEventListener('keydown', onUserActivity)
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [sessionId, refresh])

  // Stop at the displayed session even if attach succeeded but openSession failed.
  const oldest = history[0]
  const boundary = state?.segments.findIndex((item) => item.sessionId === (oldest?.sessionId ?? sessionId)) ?? -1
  const previous = oldest?.partial ? oldest.sessionId : state?.segments[boundary - 1]?.sessionId
  const loadEarlier = useCallback(async () => {
    if (!sessionId || reading.current) return
    if (stateFailed) return refresh()
    if (!previous || previous === sessionId || previous === state?.current) return
    reading.current = previous
    setSegmentFailed(false)
    const result = await botRpc<{ rows: BotHistoryRow[]; missing?: boolean }>(ctx, 'bot.history', {
      sessionId, segmentSessionId: previous,
    })
    if (activeSessionRef.current !== sessionId) return
    reading.current = undefined
    if (!result.ok) {
      setSegmentFailed(true)
      return
    }
    const prefix = result.value.missing ? [] : result.value.rows.map((row) => ({
      id: `bot-segment:${previous}:${row.seq}`, seq: row.seq, role: row.role, text: row.text, writingChange: row.writingChange,
    }))
    setHistory((current) => {
      if (current[0]?.sessionId !== previous) return [{ sessionId: previous, rows: prefix }, ...current]
      const tail = current[0]
      if (!tail.partial) return current
      const start = tail.rows[0]?.seq ?? Infinity
      return [{ sessionId: previous, rows: [...prefix.filter((row) => row.seq < start), ...tail.rows] }, ...current.slice(1)]
    })
  }, [ctx, sessionId, previous, state?.current, stateFailed, refresh])

  const openSegment = useCallback(async (target: SessionId) => {
    const view = captureRef.current?.()
    if (view && sessionId && workspaceId) {
      const tail = { sessionId, rows: view.rows, partial: view.partial }
      transitions.set(ctx, { workspaceId, target, history: [...historyRef.current, tail], viewport: view.viewport })
    }
    try {
      await ctx.uiWorkspace.openSession(target)
    } catch (error) {
      if (transitions.get(ctx)?.target === target) transitions.delete(ctx)
      throw error
    }
  }, [ctx, sessionId, workspaceId])

  const guard = (): BotGuard => {
    const inputs = guardRef.current
    return { running: inputs.running, rolling: rollingRef.current, pendingInteractions: inputs.pendingCount > 0 }
  }

  const checkNow = useCallback(async (): Promise<BotCheckResult | undefined> => {
    if (!sessionId) return undefined
    const result = await botRpc<BotCheckResult>(ctx, 'bot.check', { sessionId })
    return result.ok ? result.value : undefined
  }, [ctx, sessionId])

  const inFlight = useRef<Promise<boolean>>()
  const performRollover = useCallback(async (reason: BotRolloverReason, targetModel?: TargetModelSelection): Promise<boolean> => {
    if (!sessionId || !workspaceId || rollingRef.current) return false
    rollingRef.current = true
    rolledTo.current = undefined
    setRolling(true)
    setRollingFailed(false)
    let newId: SessionId | undefined = pendingOpenRef.current?.sessionId
    let attachedTargetModel: TargetModelSelection | undefined = pendingOpenRef.current?.targetModel
    let attached = Boolean(newId)
    try {
      if (newId) {
        if (targetModel) {
          const modelChanged = !attachedTargetModel
            || attachedTargetModel.provider !== targetModel.provider
            || attachedTargetModel.model !== targetModel.model
          const effortChanged = attachedTargetModel?.reasoningEffort !== targetModel.reasoningEffort
          if (modelChanged || effortChanged) {
            const result = await selectModel(ctx.remote.session, newId, targetModel.provider as string, targetModel.model as string, targetModel.reasoningEffort)
            if (!result.ok) throw new Error('model selection failed')
            const confirmed = result.value?.selected
            const resolvedProvider = confirmed?.provider ?? targetModel.provider
            const resolvedModel = confirmed?.model ?? targetModel.model
            const resolvedEffort = confirmed?.reasoningEffort ?? targetModel.reasoningEffort
            const nextTargetModel: TargetModelSelection = {
              provider: resolvedProvider,
              model: resolvedModel,
              ...(resolvedEffort !== undefined ? { reasoningEffort: resolvedEffort } : {}),
            }
            if (modelChanged) {
              const attach = await botRpc<{ handoffMode?: string }>(ctx, 'bot.attach', {
                sessionId: newId,
                fromSessionId: sessionId,
                reason,
                targetModel: { provider: resolvedProvider, model: resolvedModel },
              })
              if (!attach.ok) throw new Error('attach failed')
            }
            attachedTargetModel = nextTargetModel
          }
        }
      } else {
        newId = await ctx.uiWorkspace.createSession(workspaceId as never)
        let resolvedTargetModel: { provider: string; model: string } | undefined
        let nextAttachedTargetModel: TargetModelSelection | undefined
        if (targetModel) {
          const result = await selectModel(ctx.remote.session, newId, targetModel.provider as string, targetModel.model as string, targetModel.reasoningEffort)
          if (!result.ok) throw new Error('model selection failed')
          const confirmed = result.value?.selected
          const resolvedProvider = confirmed?.provider ?? targetModel.provider
          const resolvedModel = confirmed?.model ?? targetModel.model
          const resolvedEffort = confirmed?.reasoningEffort ?? targetModel.reasoningEffort
          resolvedTargetModel = { provider: resolvedProvider, model: resolvedModel }
          nextAttachedTargetModel = {
            provider: resolvedProvider,
            model: resolvedModel,
            ...(resolvedEffort !== undefined ? { reasoningEffort: resolvedEffort } : {}),
          }
        } else {
          /* Copy the current selection from the live session when available; keep defaults otherwise. */
          const liveSession = (session?.sessionId === sessionId ? session : undefined) ?? ctx.sessions?.binding?.(sessionId)?.session
          if (liveSession) {
            const models = await readModels(ctx.remote, liveSession)
            const current = models.ok ? models.value.current : undefined
            if (current?.provider && current.model) {
              const selected = await selectModel(ctx.remote.session, newId, current.provider as string, current.model as string, current.reasoningEffort ?? undefined)
              if (!selected.ok) throw new Error('model selection failed')
              const confirmed = selected.value?.selected
              const resolvedProvider = confirmed?.provider ?? current.provider
              const resolvedModel = confirmed?.model ?? current.model
              const resolvedEffort = confirmed?.reasoningEffort ?? (current.reasoningEffort ?? undefined)
              resolvedTargetModel = { provider: resolvedProvider, model: resolvedModel }
              nextAttachedTargetModel = {
                provider: resolvedProvider,
                model: resolvedModel,
                ...(resolvedEffort !== undefined ? { reasoningEffort: resolvedEffort } : {}),
              }
            }
          }
        }
        const attach = await botRpc<{ handoffMode?: string }>(ctx, 'bot.attach', {
          sessionId: newId,
          fromSessionId: sessionId,
          reason,
          ...(resolvedTargetModel ? { targetModel: resolvedTargetModel } : {}),
        })
        if (!attach.ok) throw new Error('attach failed')
        attached = true
        attachedTargetModel = nextAttachedTargetModel
      }
      await openSegment(newId)
      pendingOpenRef.current = undefined
      rolledTo.current = newId
      await refresh(newId)
      return true
    } catch {
      setRollingFailed(true)
      if (newId && attached) {
        /* Host current segment already moved to newId; keep it unarchived for retry/recovery. */
        pendingOpenRef.current = {
          sessionId: newId,
          ...(attachedTargetModel ? { targetModel: attachedTargetModel } : {}),
        }
      } else if (newId) {
        try { await ctx.workspaces.archiveSession(newId) } catch { /* best effort */ }
      }
      return false
    } finally {
      rollingRef.current = false
      setRolling(false)
    }
  }, [ctx, session, sessionId, workspaceId, refresh, openSegment])

  const rollover = useCallback((reason: BotRolloverReason, targetModel?: TargetModelSelection) => {
    if (inFlight.current) return Promise.resolve(false)
    const task = performRollover(reason, targetModel).finally(() => { inFlight.current = undefined })
    inFlight.current = task
    return task
  }, [performRollover])

  const onSubmit = useCallback(async (): Promise<{ rolled: boolean; sessionId?: SessionId; blocked?: boolean }> => {
    // A background attach may already be running, or start while bot.check awaits RPC.
    const joinRollover = async () => {
      await inFlight.current
      return rolledTo.current ? { rolled: true, sessionId: rolledTo.current } : { rolled: false, blocked: true }
    }
    if (inFlight.current || rolledTo.current || rollingRef.current) return joinRollover()
    if (pendingOpenRef.current) {
      const pending = pendingOpenRef.current
      if (rolloverGuardBlocked(guard())) return { rolled: false, blocked: true }
      rollingRef.current = true
      rolledTo.current = undefined
      setRolling(true)
      setRollingFailed(false)
      try {
        await openSegment(pending.sessionId)
        pendingOpenRef.current = undefined
        rolledTo.current = pending.sessionId
        await refresh(pending.sessionId)
        return { rolled: true, sessionId: pending.sessionId }
      } catch {
        setRollingFailed(true)
        return { rolled: false, blocked: true }
      } finally {
        rollingRef.current = false
        setRolling(false)
      }
    }
    const check = await checkNow()
    if (inFlight.current || rolledTo.current || rollingRef.current || pendingOpenRef.current) return joinRollover()
    syncRecapFromCheck(check)
    const reason = check ? rolloverReasonOnSubmit(check, botSettings.cacheTtlMinutes, Date.now()) : undefined
    /* The guard reads live inputs through the ref: the check above may have
       taken seconds, and pending items can appear while it is in flight. */
    if (reason && !rolloverGuardBlocked(guard())) {
      if (await rollover(reason)) {
        return { rolled: true, sessionId: rolledTo.current }
      }
      if (pendingOpenRef.current) {
        return { rolled: false, blocked: true }
      }
    }
    return { rolled: false }
  }, [openSegment, refresh, checkNow, syncRecapFromCheck, botSettings.cacheTtlMinutes, rollover])

  const onTurnEnded = useCallback(() => {
    void (async () => {
      const check = await checkNow()
      syncRecapFromCheck(check)
      const reason = check ? rolloverReasonAfterTurn(check) : undefined
      if (!reason) {
        await refresh()
        return
      }
      if (rolloverGuardBlocked(guard())) {
        deferredReason.current = reason
        await refresh()
        return
      }
      deferredReason.current = undefined
      const rolled = await rollover(reason)
      if (!rolled) await refresh()
    })()
  }, [checkNow, syncRecapFromCheck, rollover, refresh])

  useEffect(() => {
    if (wasRunning.current && !running) onTurnEnded()
    /* Pending items can clear without a running change; re-evaluate the
       deferred rollover whenever the guard inputs settle. */
    if (!running && deferredReason.current && !rolloverGuardBlocked(guard())) {
      const reason = deferredReason.current
      deferredReason.current = undefined
      void rollover(reason)
    }
    wasRunning.current = running
  }, [running, pendingCount, onTurnEnded, rollover])

  const markActivity = useCallback(() => {
    lastUserActivityAtRef.current = Date.now()
  }, [])
  return {
    state,
    history,
    rolling,
    rollingFailed,
    initialViewport: transition?.viewport,
    hasEarlier: Boolean(previous && previous !== sessionId && previous !== state?.current),
    historyFailed: segmentFailed || stateFailed,
    loadEarlier,
    refresh,
    rollover,
    onSubmit,
    onTurnEnded,
    markActivity,
  }
}

export { decodeBotSettings, send }
