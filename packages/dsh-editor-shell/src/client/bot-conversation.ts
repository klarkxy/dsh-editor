import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { WORKBENCH_RPC_CHANNEL, type BotCheckResult, type BotHistoryRow, type BotRecap, type BotRolloverReason, type BotStateView } from 'dsh-editor-workbench/contracts'
import { safeRpcCall } from './shared.ts'
import { readModels, selectModel, send } from '../adapter.ts'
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
  rows?: BotHistoryRow[]
  failed?: boolean
  /** The segment's session log is gone — skip rendering it entirely. */
  missing?: boolean
  markerAt?: number
  recapText?: string
}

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
  /** Segments hidden by the load-earlier cap, oldest first. */
  hiddenSegments: number
  showEarlier(count: number): void
  refresh(targetSessionId?: SessionId): Promise<void>
  rollover(reason: BotRolloverReason, targetModel?: TargetModelSelection): Promise<boolean>
  onSubmit(): Promise<{ rolled: boolean; sessionId?: SessionId; blocked?: boolean }>
  onTurnEnded(): void
  markActivity(): void
}

const EARLIER_CHUNK = 2
const IDLE_REFRESH_THROTTLE_MS = 1000

export function useBotConversation({
  ctx,
  workspaceId,
  session,
  workspaceIdFor: _workspaceIdFor,
  running,
  pendingCount,
  botSettings,
  hidden = false,
}: {
  ctx: ShellContext
  workspaceId?: string
  session?: SessionFace
  workspaceIdFor(sessionId: SessionId): string | undefined
  running: boolean
  pendingCount: number
  botSettings: { idleRecapMinutes: number; cacheTtlMinutes: number }
  hidden?: boolean
}): BotConversationState {
  const sessionId = session?.sessionId as SessionId | undefined
  const [state, setState] = useState<BotStateView>()
  const [history, setHistory] = useState<SegmentTimeline[]>([])
  const [earlier, setEarlier] = useState(0)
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
  const loadedSegments = useRef(new Set<string>())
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
    if (result.ok && ticket === refreshTicket.current) {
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
    loadedSegments.current.clear()
    setEarlier(0)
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

  /* Previous segments stitched newest-last, capped by the load-earlier chunk.
     Compute each segment's next-segment start time from the full segments list
     before filtering out state.current and the currently displayed sessionId,
     so an unopened new segment never skews the prior segment's marker time. */
  useEffect(() => {
    const allSegments = state?.segments ?? []
    const nextStartedAtBySessionId = new Map<string, number>()
    for (let index = 0; index < allSegments.length - 1; index++) {
      nextStartedAtBySessionId.set(allSegments[index]!.sessionId, allSegments[index + 1]!.startedAt)
    }
    const segments = allSegments.filter(
      (segment) => segment.sessionId !== state?.current && segment.sessionId !== sessionId,
    )
    if (!segments.length) { setHistory((current) => current.length ? [] : current); return }
    const wanted = segments.slice(-Math.max(1, EARLIER_CHUNK + earlier))
    setHistory((current) => {
      const next = wanted.map((segment) => {
        const recap = [...(state?.recaps ?? [])].reverse().find((item) => item.sessionId === segment.sessionId)
        const markerAt = nextStartedAtBySessionId.get(segment.sessionId)
        const existing = current.find((item) => item.sessionId === segment.sessionId)
        return existing
          ? { ...existing, recapText: recap?.text, markerAt }
          : { sessionId: segment.sessionId, markerAt, recapText: recap?.text }
      })
      const same = next.length === current.length && next.every((item, i) => item === current[i]
        || (item.sessionId === current[i]?.sessionId && item.rows === current[i]?.rows && item.failed === current[i]?.failed && item.recapText === current[i]?.recapText && item.markerAt === current[i]?.markerAt))
      return same ? current : next
    })
    const snapshotHistory = historyRef.current
    const missing = wanted.filter((segment) =>
      !snapshotHistory.find((item) => item.sessionId === segment.sessionId && (item.rows || item.failed))
      && !loadedSegments.current.has(segment.sessionId))
    for (const segment of missing) {
      loadedSegments.current.add(segment.sessionId)
      const requestSessionId = sessionId
      void botRpc<{ rows: BotHistoryRow[]; missing?: boolean }>(ctx, 'bot.history', { sessionId: requestSessionId, segmentSessionId: segment.sessionId }).then((result) => {
        if (activeSessionRef.current !== requestSessionId) return
        setHistory((current) => current.map((item) => item.sessionId === segment.sessionId
          ? result.ok ? { ...item, rows: result.value.rows, missing: result.value.missing } : { ...item, failed: true }
          : item))
      })
    }
  }, [state, earlier, ctx, sessionId])

  const guard = (): BotGuard => {
    const inputs = guardRef.current
    return { running: inputs.running, rolling: rollingRef.current, pendingInteractions: inputs.pendingCount > 0 }
  }

  const checkNow = useCallback(async (): Promise<BotCheckResult | undefined> => {
    if (!sessionId) return undefined
    const result = await botRpc<BotCheckResult>(ctx, 'bot.check', { sessionId })
    return result.ok ? result.value : undefined
  }, [ctx, sessionId])

  const rollover = useCallback(async (reason: BotRolloverReason, targetModel?: TargetModelSelection): Promise<boolean> => {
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
      await ctx.uiWorkspace.openSession(newId)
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
  }, [ctx, session, sessionId, workspaceId, refresh])

  const onSubmit = useCallback(async (): Promise<{ rolled: boolean; sessionId?: SessionId; blocked?: boolean }> => {
    if (pendingOpenRef.current) {
      const pending = pendingOpenRef.current
      if (rolloverGuardBlocked(guard())) return { rolled: false, blocked: true }
      rollingRef.current = true
      rolledTo.current = undefined
      setRolling(true)
      setRollingFailed(false)
      try {
        await ctx.uiWorkspace.openSession(pending.sessionId)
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
  }, [ctx, refresh, checkNow, syncRecapFromCheck, botSettings.cacheTtlMinutes, rollover])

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
  const showEarlier = useCallback((count: number) => setEarlier((value) => value + count), [])

  return {
    state,
    history,
    rolling,
    rollingFailed,
    hiddenSegments: Math.max(
      0,
      (state?.segments ?? []).filter((s) => s.sessionId !== state?.current && s.sessionId !== sessionId).length - history.length,
    ),
    showEarlier,
    refresh,
    rollover,
    onSubmit,
    onTurnEnded,
    markActivity,
  }
}

export { decodeBotSettings, send }
