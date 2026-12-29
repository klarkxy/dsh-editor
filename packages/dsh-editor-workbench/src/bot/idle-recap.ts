import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { isWritingAgentPreset } from '../host-guard.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import { BOT_SETTINGS_NAMESPACE, readBotSettings, shouldScheduleIdleRecap, type BotSettings } from './prefs.ts'
import { loadBotState, updateBotState } from './state.ts'
import { summarizeSession, type BotSummaryResult, type SummarizeSessionOptions } from './summary.ts'
import type { SessionEventLike } from './transcript.ts'

const MAX_PREPARED_ENTRIES = 200

export interface SubagentSessionLike {
  readonly header?: {
    readonly parentSession?: unknown
    readonly origin?: unknown
    readonly delegationDepth?: unknown
    readonly isSeeded?: unknown
    readonly classification?: unknown
    readonly agentPreset?: unknown
  }
}

/**
 * True when `session` is a delegated child thread rather than a human-driven
 * top-level conversation (mirrors `@klarkxy/dsh-plugin-kit/contracts`).
 * Human forks (`isSeeded === true` without delegation origin/depth) return false.
 */
export function isSubagentSession(session: unknown): boolean {
  const header = (session as SubagentSessionLike | null | undefined)?.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent' || Number(header.delegationDepth ?? 0) > 0) return true
  const humanFork = header.isSeeded === true
    && (header.delegationDepth === undefined || header.delegationDepth === 0)
    && header.origin === undefined
    && (header.classification === undefined || header.classification === 'ordinary' || header.classification === 'free')
  return Boolean(header.parentSession) && !humanFork
}

export function isEligibleWritingSession(session: unknown): boolean {
  if (isSubagentSession(session)) return false
  const preset = (session as SubagentSessionLike | null | undefined)?.header?.agentPreset
  return typeof preset === 'string' && isWritingAgentPreset(preset)
}

function isInitSentinelUserMessage(event: SessionEventLike): boolean {
  if (event.type !== 'user/message') return false
  const content = (event.data as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return false
  const text = content
    .filter((block) => block && typeof block === 'object' && (block as { type?: string }).type === 'text')
    .map((block) => String((block as { text?: unknown }).text ?? ''))
    .join('')
  return text.startsWith(BOT_INIT_SENTINEL)
}

function setBounded(map: Map<string, number>, key: string, value: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_PREPARED_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export interface IdleRecapRunnerDeps {
  readSettings(): BotSettings
  sessionRunning(sessionId: string): Promise<boolean> | boolean
  hasPendingInteractions?(sessionId: string): boolean
  workRoot(sessionId: string): Promise<string | undefined>
  readEvents(sessionId: string): Promise<SessionEventLike[]>
  loadedSession(sessionId: string): Session | undefined
  summarize(
    session: Session,
    signal: AbortSignal,
    options?: SummarizeSessionOptions,
  ): Promise<BotSummaryResult | undefined>
  coordinator?: HandoffCoordinator
  now?: () => number
}

interface ArmedTimer {
  readonly seq: number
  readonly turnEndedAt: number
  readonly handle: ReturnType<typeof setTimeout>
}

interface InflightRecap {
  readonly seq: number
  readonly controller: AbortController
  readonly done: Promise<void>
}

/**
 * Host-side debounced `turn/end` warm-KV-cache idle recap runner.
 *
 * - Listens to `session/event` for top-level human writing sessions (`isEligibleWritingSession`).
 * - On `turn/end` (`completed` or `max-tokens`), arms ONE debounced timer for
 *   `ui-bot.idleRecapMinutes` (when valid within `cacheTtlMinutes`) and tracks `turnEndedAt`.
 * - On `settings/document-updated` for `ui-bot`, reschedules pending timers from `turnEndedAt`.
 * - On `turn/start`, `user/message`, `agent/disposed`, `session/disposed`, or
 *   plugin dispose, cancels the timer and aborts any in-flight recap immediately.
 * - On fire, re-checks idle window / cache TTL expiry, idle state, pending
 *   interactions, unanswered tool calls, and shares the unified `HandoffCoordinator`
 *   with `bot.prepareHandoff` so overlapping calls never double-invoke the model.
 */
export class IdleRecapRunner {
  private readonly deps: IdleRecapRunnerDeps
  private readonly coordinator: HandoffCoordinator
  private readonly timers = new Map<string, ArmedTimer>()
  private readonly inflight = new Map<string, InflightRecap>()
  private readonly lastPreparedTurnEndSeq = new Map<string, number>()
  private readonly lastPreparedMessageSeq = new Map<string, number>()
  private readonly pausedBySession = new Map<string, Set<string>>()
  private disposed = false

  constructor(deps: IdleRecapRunnerDeps) {
    this.deps = deps
    this.coordinator = deps.coordinator ?? new HandoffCoordinator()
  }

  hasPausedWait(sessionId: string): boolean {
    return (this.pausedBySession.get(sessionId)?.size ?? 0) > 0
  }

  hasArmedTimer(sessionId: string): boolean {
    return this.timers.has(sessionId)
  }

  isInflight(sessionId: string): boolean {
    return this.inflight.has(sessionId)
  }

  /**
   * Record coverage already persisted to `.dsh-editor/bot.json`.
   * Keeps transcript `messageSeq` (`coversThroughSeq`) distinct from `turnEndSeq`.
   */
  recordPrepared(sessionId: string, messageSeq: number, turnEndSeq?: number): void {
    const prevMsg = this.lastPreparedMessageSeq.get(sessionId)
    if (prevMsg === undefined || messageSeq > prevMsg) {
      setBounded(this.lastPreparedMessageSeq, sessionId, messageSeq)
    }
    if (turnEndSeq !== undefined) {
      const prevTurnEnd = this.lastPreparedTurnEndSeq.get(sessionId)
      if (prevTurnEnd === undefined || turnEndSeq > prevTurnEnd) {
        setBounded(this.lastPreparedTurnEndSeq, sessionId, turnEndSeq)
      }
      const armed = this.timers.get(sessionId)
      if (armed && armed.seq <= turnEndSeq) {
        clearTimeout(armed.handle)
        this.timers.delete(sessionId)
      }
    }
  }

  /**
   * Record that `bot.prepareHandoff` committed `coversThroughSeq` (observed at `lastEventSeq`).
   * Updates `lastPreparedMessageSeq` without polluting `lastPreparedTurnEndSeq`, and
   * disarms any pending timer whose `turn/end` seq was already covered by that observation.
   */
  recordRpcPrepared(sessionId: string, coversThroughSeq: number, lastEventSeq?: number): void {
    const prevMsg = this.lastPreparedMessageSeq.get(sessionId)
    if (prevMsg === undefined || coversThroughSeq > prevMsg) {
      setBounded(this.lastPreparedMessageSeq, sessionId, coversThroughSeq)
    }
    const armed = this.timers.get(sessionId)
    if (armed && lastEventSeq !== undefined && armed.seq <= lastEventSeq) {
      clearTimeout(armed.handle)
      this.timers.delete(sessionId)
    }
  }

  /** Cancel any armed timer and abort any in-flight recap for `sessionId`. */
  cancel(sessionId: string): void {
    const armed = this.timers.get(sessionId)
    if (armed) {
      clearTimeout(armed.handle)
      this.timers.delete(sessionId)
    }
    const running = this.inflight.get(sessionId)
    if (running) {
      this.inflight.delete(sessionId)
      running.controller.abort()
    }
    this.coordinator.cancel(sessionId)
  }

  /** Reschedule or cancel pending idle timers when `ui-bot` settings change. */
  readonly onSettingsUpdated = (ns?: string): void => {
    if (this.disposed) return
    if (ns !== undefined && ns !== BOT_SETTINGS_NAMESPACE) return
    const settings = this.deps.readSettings()
    if (!shouldScheduleIdleRecap(settings)) {
      for (const armed of this.timers.values()) clearTimeout(armed.handle)
      this.timers.clear()
      return
    }
    const now = (this.deps.now ?? Date.now)()
    const targetDelayMs = settings.idleRecapMinutes * 60_000
    const ttlMs = settings.cacheTtlMinutes > 0 ? settings.cacheTtlMinutes * 60_000 : undefined
    for (const [sessionId, armed] of [...this.timers.entries()]) {
      clearTimeout(armed.handle)
      this.timers.delete(sessionId)
      const elapsed = Math.max(0, now - armed.turnEndedAt)
      if (ttlMs !== undefined && elapsed >= ttlMs) {
        continue
      }
      const remainingMs = Math.max(0, targetDelayMs - elapsed)
      this.armTimerOnly(sessionId, armed.seq, remainingMs, armed.turnEndedAt)
    }
  }

  readonly onSessionEvent = (session: { id: string; header?: unknown }, event: SessionEventLike): void => {
    if (this.disposed) return
    if (!isEligibleWritingSession(session)) return
    const sessionId = String(session.id)
    if (event.type === 'turn/start') {
      this.cancel(sessionId)
      return
    }
    if (event.type === 'user/message') {
      this.cancel(sessionId)
      if (isInitSentinelUserMessage(event)) {
        void this.markInitializedOnSentinel(sessionId)
      }
      return
    }
    if (event.type !== 'turn/end') return

    const kind = (event.data as { reason?: { kind?: unknown } } | undefined)?.reason?.kind
    if (kind !== 'completed' && kind !== 'max-tokens') {
      this.cancel(sessionId)
      return
    }
    const settings = this.deps.readSettings()
    if (!shouldScheduleIdleRecap(settings)) {
      this.cancel(sessionId)
      return
    }
    const prevTurnEnd = this.lastPreparedTurnEndSeq.get(sessionId)
    if (prevTurnEnd !== undefined && event.seq <= prevTurnEnd) return

    const turnEndedAt = (this.deps.now ?? Date.now)()
    this.arm(sessionId, event.seq, settings.idleRecapMinutes * 60_000, turnEndedAt)
  }

  readonly onAgentPaused = (payload: { agent?: { id?: string; session?: { id?: unknown } }; id?: unknown }): void => {
    const sessionId = String(payload?.agent?.session?.id ?? payload?.agent?.id ?? '')
    const pauseId = payload?.id !== undefined ? String(payload.id) : ''
    if (!sessionId || !pauseId) return
    let set = this.pausedBySession.get(sessionId)
    if (!set) {
      set = new Set<string>()
      this.pausedBySession.set(sessionId, set)
    }
    set.add(pauseId)
  }

  readonly onAgentResumed = (payload: { agent?: { id?: string; session?: { id?: unknown } }; id?: unknown }): void => {
    const sessionId = String(payload?.agent?.session?.id ?? payload?.agent?.id ?? '')
    const pauseId = payload?.id !== undefined ? String(payload.id) : ''
    if (!sessionId || !pauseId) return
    const set = this.pausedBySession.get(sessionId)
    if (!set) return
    set.delete(pauseId)
    if (set.size === 0) this.pausedBySession.delete(sessionId)
  }

  readonly onAgentDisposed = (payload: { agent?: { id?: string; session?: { id?: unknown } } } | string): void => {
    const sessionId = typeof payload === 'string'
      ? payload
      : String(payload?.agent?.session?.id ?? payload?.agent?.id ?? '')
    if (!sessionId) return
    this.cancel(sessionId)
    this.pausedBySession.delete(sessionId)
  }

  readonly onSessionDisposed = (payload: { id?: unknown; session?: { id?: unknown }; sessionId?: string } | string): void => {
    const sessionId = typeof payload === 'string'
      ? payload
      : String(payload?.sessionId ?? payload?.session?.id ?? payload?.id ?? '')
    if (!sessionId) return
    this.cancel(sessionId)
    this.pausedBySession.delete(sessionId)
  }

  /** Wait for an active in-flight recap of `sessionId` to settle (mainly for tests). */
  async flushInflight(sessionId: string): Promise<void> {
    const entry = this.inflight.get(sessionId)
    if (entry) await entry.done
  }

  dispose(): void {
    this.disposed = true
    for (const armed of this.timers.values()) clearTimeout(armed.handle)
    this.timers.clear()
    for (const entry of this.inflight.values()) entry.controller.abort()
    this.inflight.clear()
    this.pausedBySession.clear()
  }

  private hasPending(sessionId: string): boolean {
    if (this.hasPausedWait(sessionId)) return true
    return Boolean(this.deps.hasPendingInteractions?.(sessionId))
  }

  private arm(sessionId: string, seq: number, delayMs: number, turnEndedAt: number): void {
    this.cancel(sessionId)
    this.armTimerOnly(sessionId, seq, delayMs, turnEndedAt)
  }

  private armTimerOnly(sessionId: string, seq: number, delayMs: number, turnEndedAt: number): void {
    const prev = this.timers.get(sessionId)
    if (prev) {
      clearTimeout(prev.handle)
      this.timers.delete(sessionId)
    }
    const entry: ArmedTimer = {
      seq,
      turnEndedAt,
      handle: setTimeout(() => {
        if (this.timers.get(sessionId) !== entry) return
        this.timers.delete(sessionId)
        this.startRun(sessionId, seq, turnEndedAt)
      }, Math.max(0, delayMs)),
    }
    if (typeof (entry.handle as { unref?: () => void }).unref === 'function') {
      (entry.handle as { unref: () => void }).unref()
    }
    this.timers.set(sessionId, entry)
  }

  private startRun(sessionId: string, turnEndSeq: number, turnEndedAt: number): void {
    if (this.disposed) return
    const controller = new AbortController()
    const record: InflightRecap = {
      seq: turnEndSeq,
      controller,
      done: Promise.resolve(),
    }
    const work = this.executeIdleRecap(sessionId, turnEndSeq, turnEndedAt, controller.signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.inflight.get(sessionId) === record) this.inflight.delete(sessionId)
      })
    ;(record as { done: Promise<void> }).done = work
    this.inflight.set(sessionId, record)
  }

  /**
   * Re-verify the idle window and cache TTL right before running or invoking the LLM.
   * If `idleRecapMinutes` increased so the delay has not elapsed yet (and cache has
   * not expired), reschedules the remaining delay from `turnEndedAt` and returns false.
   */
  private evaluateTimingWindow(
    sessionId: string,
    turnEndSeq: number,
    turnEndedAt: number,
    signal: AbortSignal,
  ): boolean {
    if (this.disposed || signal.aborted) return false
    const settings = this.deps.readSettings()
    if (!shouldScheduleIdleRecap(settings)) return false
    const now = (this.deps.now ?? Date.now)()
    const elapsed = now - turnEndedAt
    const ttlMs = settings.cacheTtlMinutes > 0 ? settings.cacheTtlMinutes * 60_000 : undefined
    if (ttlMs !== undefined && elapsed >= ttlMs) {
      return false
    }
    const minDelayMs = settings.idleRecapMinutes * 60_000
    if (elapsed < minDelayMs) {
      const remainingMs = Math.max(0, minDelayMs - Math.max(0, elapsed))
      this.armTimerOnly(sessionId, turnEndSeq, remainingMs, turnEndedAt)
      return false
    }
    return true
  }

  private async executeIdleRecap(
    sessionId: string,
    turnEndSeq: number,
    turnEndedAt: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.evaluateTimingWindow(sessionId, turnEndSeq, turnEndedAt, signal)) return

    const prevTurnEnd = this.lastPreparedTurnEndSeq.get(sessionId)
    if (prevTurnEnd !== undefined && turnEndSeq <= prevTurnEnd) return

    const root = await this.deps.workRoot(sessionId)
    if (!root || this.disposed || signal.aborted) return

    const outcome = await this.coordinator.prepare({
      sessionId,
      root,
      signal,
      isDisposed: () => this.disposed,
      turnEndSeq,
      beforeSummarize: (session) => (
        isEligibleWritingSession(session)
        && this.evaluateTimingWindow(sessionId, turnEndSeq, turnEndedAt, signal)
      ),
      acquireSession: async () => {
        const live = this.deps.loadedSession(sessionId)
        if (!live || !isEligibleWritingSession(live)) return undefined
        return { session: live, release: () => undefined }
      },
      sessionRunning: (id) => this.deps.sessionRunning(id),
      hasPendingInteractions: (id) => this.hasPending(id),
      readEvents: (id) => this.deps.readEvents(id),
      summarize: (session, s, opts) => this.deps.summarize(session, s, opts),
      now: this.deps.now,
    })

    if (outcome.status === 'committed') {
      this.recordPrepared(sessionId, outcome.coversThroughSeq, turnEndSeq)
    } else if (outcome.status === 'already-covered' && !this.disposed && !signal.aborted) {
      this.recordPrepared(sessionId, outcome.coversThroughSeq, turnEndSeq)
    }
  }

  private async markInitializedOnSentinel(sessionId: string): Promise<void> {
    try {
      const root = await this.deps.workRoot(sessionId)
      if (!root || this.disposed) return
      const prior = await loadBotState(root)
      if (prior.initialized) return
      await updateBotState(root, (state) => {
        state.initialized = true
      })
    } catch {
      /* best effort: explicit bot.initialize({ confirm: true }) remains primary */
    }
  }
}

export function createIdleRecapRunner(
  ctx: Context,
  deps: {
    sessionRunning(sessionId: string): Promise<boolean> | boolean
    hasPendingInteractions?(sessionId: string): boolean
    workRoot(sessionId: string): Promise<string | undefined>
    readEvents(sessionId: string): Promise<SessionEventLike[]>
    loadedSession(sessionId: string): Session | undefined
    coordinator?: HandoffCoordinator
  },
): IdleRecapRunner {
  return new IdleRecapRunner({
    readSettings: () => readBotSettings(ctx),
    sessionRunning: (sessionId) => deps.sessionRunning(sessionId),
    hasPendingInteractions: (sessionId) => Boolean(deps.hasPendingInteractions?.(sessionId)),
    workRoot: (sessionId) => deps.workRoot(sessionId),
    readEvents: (sessionId) => deps.readEvents(sessionId),
    loadedSession: (sessionId) => deps.loadedSession(sessionId),
    summarize: (session, signal, options) => summarizeSession(ctx, session, signal, options),
    coordinator: deps.coordinator,
  })
}
