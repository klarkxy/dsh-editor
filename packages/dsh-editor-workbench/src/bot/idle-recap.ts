import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { isWritingAgentPreset } from '../host-guard.ts'
import { readBotSettings, shouldScheduleIdleRecap, type BotSettings } from './prefs.ts'
import { loadBotState, updateBotState, type BotRecap } from './state.ts'
import { hasUnansweredToolCall, summarizeSession, type BotSummaryResult } from './summary.ts'
import { transcriptRows, type SessionEventLike } from './transcript.ts'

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

function isEligibleWritingSession(session: unknown): boolean {
  if (isSubagentSession(session)) return false
  const preset = (session as SubagentSessionLike | null | undefined)?.header?.agentPreset
  if (typeof preset === 'string' && !isWritingAgentPreset(preset)) return false
  return true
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
  summarize(session: Session, signal: AbortSignal): Promise<BotSummaryResult | undefined>
  now?: () => number
}

interface ArmedTimer {
  readonly seq: number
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
 * - Listens to `session/event` for top-level human writing sessions (`!isSubagentSession`).
 * - On `turn/end` (`completed` or `max-tokens`), arms ONE debounced timer for
 *   `ui-bot.idleRecapMinutes` (when valid within `cacheTtlMinutes`).
 * - On `turn/start`, `user/message`, `agent/disposed`, `session/disposed`, or
 *   plugin dispose, cancels the timer and aborts any in-flight recap immediately.
 * - On fire, re-checks idle state, pending interactions, unanswered tool calls,
 *   and monotonic `(sessionId, seq)` before making a single warm-prefix
 *   `summarizeSession` call and persisting atomically to `.dsh-editor/bot.json`.
 */
export class IdleRecapRunner {
  private readonly deps: IdleRecapRunnerDeps
  private readonly timers = new Map<string, ArmedTimer>()
  private readonly inflight = new Map<string, InflightRecap>()
  private readonly lastPreparedSeq = new Map<string, number>()
  private readonly pausedBySession = new Map<string, Set<string>>()
  private disposed = false

  constructor(deps: IdleRecapRunnerDeps) {
    this.deps = deps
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

  /** Record a seq already persisted (e.g. via `bot.prepareHandoff` RPC). */
  recordPrepared(sessionId: string, seq: number): void {
    const prev = this.lastPreparedSeq.get(sessionId)
    if (prev === undefined || seq > prev) {
      setBounded(this.lastPreparedSeq, sessionId, seq)
    }
    const armed = this.timers.get(sessionId)
    if (armed && armed.seq <= seq) {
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
    const prevPrepared = this.lastPreparedSeq.get(sessionId)
    if (prevPrepared !== undefined && event.seq <= prevPrepared) return

    this.arm(sessionId, event.seq, settings.idleRecapMinutes * 60_000)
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

  private arm(sessionId: string, seq: number, delayMs: number): void {
    this.cancel(sessionId)
    const entry: ArmedTimer = {
      seq,
      handle: setTimeout(() => {
        if (this.timers.get(sessionId) !== entry) return
        this.timers.delete(sessionId)
        this.startRun(sessionId, seq)
      }, delayMs),
    }
    if (typeof (entry.handle as { unref?: () => void }).unref === 'function') {
      (entry.handle as { unref: () => void }).unref()
    }
    this.timers.set(sessionId, entry)
  }

  private startRun(sessionId: string, turnEndSeq: number): void {
    if (this.disposed) return
    const controller = new AbortController()
    const record: InflightRecap = {
      seq: turnEndSeq,
      controller,
      done: Promise.resolve(),
    }
    const work = this.executeIdleRecap(sessionId, turnEndSeq, controller.signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.inflight.get(sessionId) === record) this.inflight.delete(sessionId)
      })
    ;(record as { done: Promise<void> }).done = work
    this.inflight.set(sessionId, record)
  }

  private async executeIdleRecap(sessionId: string, turnEndSeq: number, signal: AbortSignal): Promise<void> {
    if (this.disposed || signal.aborted) return
    const settings = this.deps.readSettings()
    if (!shouldScheduleIdleRecap(settings)) return

    const prevPrepared = this.lastPreparedSeq.get(sessionId)
    if (prevPrepared !== undefined && turnEndSeq <= prevPrepared) return
    if (await this.deps.sessionRunning(sessionId) || this.hasPending(sessionId)) return

    const root = await this.deps.workRoot(sessionId)
    if (!root || this.disposed || signal.aborted) return

    const events = await this.deps.readEvents(sessionId)
    if (this.disposed || signal.aborted) return
    if (events.some((event) => event.seq > turnEndSeq && (event.type === 'turn/start' || event.type === 'user/message'))) {
      return
    }
    const rows = transcriptRows(events)
    const lastMsgSeq = rows.at(-1)?.seq
    if (lastMsgSeq === undefined) return

    const prior = await loadBotState(root)
    if (this.disposed || signal.aborted) return
    if (prior.current && prior.current !== sessionId) return
    if (prior.handoff && prior.handoff.sessionId === sessionId && prior.handoff.coversThroughSeq >= lastMsgSeq) {
      this.recordPrepared(sessionId, Math.max(turnEndSeq, lastMsgSeq))
      return
    }

    if (await this.deps.sessionRunning(sessionId) || this.hasPending(sessionId)) return

    const live = this.deps.loadedSession(sessionId)
    if (!live || !isEligibleWritingSession(live)) return
    let messages: ReturnType<Session['deriveMessages']>
    try {
      messages = live.deriveMessages()
    } catch {
      return
    }
    if (!Array.isArray(messages) || messages.length === 0 || hasUnansweredToolCall(messages)) return

    const summary = await this.deps.summarize(live, signal)
    if (!summary || this.disposed || signal.aborted) return
    if (await this.deps.sessionRunning(sessionId) || this.hasPending(sessionId)) return

    const createdAt = (this.deps.now ?? Date.now)()
    const recap: BotRecap = { sessionId, afterSeq: lastMsgSeq, text: summary.recap, createdAt }
    const saved = await updateBotState(root, (state) => {
      if (state.current && state.current !== sessionId) return false
      if (state.handoff && state.handoff.sessionId === sessionId && state.handoff.coversThroughSeq >= lastMsgSeq) {
        return false
      }
      state.handoff = {
        sessionId,
        coversThroughSeq: lastMsgSeq,
        summary: summary.handoff,
        createdAt,
        provider: summary.provider,
        model: summary.model,
      }
      state.recaps = [...state.recaps, recap].slice(-50)
      return true
    })
    if (saved) {
      this.recordPrepared(sessionId, Math.max(turnEndSeq, lastMsgSeq))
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
  },
): IdleRecapRunner {
  return new IdleRecapRunner({
    readSettings: () => readBotSettings(ctx),
    sessionRunning: (sessionId) => deps.sessionRunning(sessionId),
    hasPendingInteractions: (sessionId) => Boolean(deps.hasPendingInteractions?.(sessionId)),
    workRoot: (sessionId) => deps.workRoot(sessionId),
    readEvents: (sessionId) => deps.readEvents(sessionId),
    loadedSession: (sessionId) => deps.loadedSession(sessionId),
    summarize: (session, signal) => summarizeSession(ctx, session, signal),
  })
}
