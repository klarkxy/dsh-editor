import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { WORKBENCH_RPC_CHANNEL, type BotCheckResult, type BotHistoryRow, type BotRolloverReason, type BotStateView } from 'dsh-editor-workbench/contracts'
import { safeRpcCall } from './shared.ts'
import { readModels, selectModel, send, type ChatRow } from '../adapter.ts'
import type { SessionFace, SessionId } from '../dsh-compat.ts'
import type { ShellContext } from './shared.ts'
import { BOT_SETTINGS_DEFAULTS, BOT_SETTINGS_NAMESPACE, decodeBotSettings, type BotSettings } from '../bot-settings.ts'
import { rolloverGuardBlocked, rolloverReasonAfterTurn, rolloverReasonOnSubmit, type BotGuard } from '../model/bot-conversation.ts'

/** ui-bot namespace values via the client settings scope; defaults when unavailable. */
export function useBotSettings(ctx: ShellContext): BotSettings {
  const scope = ctx.configForms?.get<BotSettings>(BOT_SETTINGS_NAMESPACE)
  const cacheTtlMinutes = useSyncExternalStore(
    scope ? scope.subscribe.bind(scope) : () => () => {},
    () => decodeBotSettings(scope?.getSnapshot().value).cacheTtlMinutes,
    () => BOT_SETTINGS_DEFAULTS.cacheTtlMinutes,
  )
  return { cacheTtlMinutes }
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
}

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
  botSettings: BotSettings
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

  const refresh = useCallback(async (targetSessionId?: SessionId) => {
    const id = targetSessionId ?? sessionId
    if (!id) return
    const ticket = ++refreshTicket.current
    const result = await botRpc<BotStateView>(ctx, 'bot.state', { sessionId: id })
    if (ticket !== refreshTicket.current) return
    setStateFailed(!result.ok)
    if (result.ok) setState(result.value)
  }, [ctx, sessionId])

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
      // Only the first segment can be paged. Reload earlier segments after filling this gap.
      const history = view.partial ? [tail] : [...historyRef.current, tail]
      transitions.set(ctx, { workspaceId, target, history, viewport: view.viewport })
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
  }, [openSegment, refresh, checkNow, botSettings.cacheTtlMinutes, rollover])

  const onTurnEnded = useCallback(() => {
    void (async () => {
      const check = await checkNow()
      const reason = check ? rolloverReasonAfterTurn(check) : undefined
      if (!reason) return
      if (rolloverGuardBlocked(guard())) {
        deferredReason.current = reason
        return
      }
      deferredReason.current = undefined
      const rolled = await rollover(reason)
      if (!rolled) await refresh()
    })()
  }, [checkNow, rollover, refresh])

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
  }
}

export { decodeBotSettings, send }
