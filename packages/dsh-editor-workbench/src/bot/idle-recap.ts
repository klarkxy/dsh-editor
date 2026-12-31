import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { isWritingAgentPreset } from '../host-guard.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import { updateBotState } from './state.ts'
import { summarizeSession, type BotSummaryResult, type SummarizeSessionOptions } from './summary.ts'
import type { SessionEventLike } from './transcript.ts'

const MAX_TRACKED_SESSIONS = 200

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

export interface IdleRecapRunnerDeps {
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

interface InflightRecap {
  readonly seq: number
  readonly controller: AbortController
  readonly done: Promise<void>
}

/** Post-turn side call on the warm writing session. The coordinator owns
 *  transcript coverage, shared model requests and atomic recap/handoff writes. */
export class IdleRecapRunner {
  private readonly deps: IdleRecapRunnerDeps
  private readonly coordinator: HandoffCoordinator
  private readonly inflight = new Map<string, InflightRecap>()
  private readonly latestEventSeq = new Map<string, number>()
  private readonly pausedBySession = new Map<string, Set<string>>()
  private disposed = false

  constructor(deps: IdleRecapRunnerDeps) {
    this.deps = deps
    this.coordinator = deps.coordinator ?? new HandoffCoordinator()
  }

  hasPausedWait(sessionId: string): boolean {
    return (this.pausedBySession.get(sessionId)?.size ?? 0) > 0
  }

  isInflight(sessionId: string): boolean {
    return this.inflight.has(sessionId)
  }

  /** Track log positions independently from the coordinator's message coverage. */
  private observe(sessionId: string, seq: number): boolean {
    if (seq <= (this.latestEventSeq.get(sessionId) ?? -1)) return false
    this.latestEventSeq.delete(sessionId)
    this.latestEventSeq.set(sessionId, seq)
    if (this.latestEventSeq.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.latestEventSeq.keys().next().value
      if (oldest !== undefined) this.latestEventSeq.delete(oldest)
    }
    return true
  }

  recordRpcPrepared(sessionId: string, _coversThroughSeq: number, lastEventSeq?: number): void {
    if (!this.disposed && lastEventSeq !== undefined) this.observe(sessionId, lastEventSeq)
  }

  cancel(sessionId: string): void {
    const running = this.inflight.get(sessionId)
    if (running) {
      this.inflight.delete(sessionId)
      running.controller.abort()
    }
    this.coordinator.cancel(sessionId)
  }

  readonly onSessionEvent = (session: { id: string; header?: unknown }, event: SessionEventLike): void => {
    if (this.disposed || !isEligibleWritingSession(session)) return
    if (event.type !== 'turn/start' && event.type !== 'user/message' && event.type !== 'turn/end') return
    const sessionId = String(session.id)
    if (!this.observe(sessionId, event.seq)) return
    const kind = (event.data as { reason?: { kind?: unknown } } | undefined)?.reason?.kind
    if (event.type !== 'turn/end' || (kind !== 'completed' && kind !== 'max-tokens')) {
      this.cancel(sessionId)
      if (isInitSentinelUserMessage(event)) void this.markInitializedOnSentinel(sessionId)
      return
    }

    const previous = this.inflight.get(sessionId)
    if (previous && previous.seq >= event.seq) return
    if (previous) this.cancel(sessionId)
    const controller = new AbortController()
    // Publish the joinable promise before the first lookup. DSH emits turn/end
    // inside its running loop and settles the idle phase after the listener returns.
    const done = Promise.resolve()
      .then(() => this.runPostTurn(sessionId, event.seq, controller.signal))
      .catch(() => undefined)
      .finally(() => {
        if (this.inflight.get(sessionId)?.controller === controller) this.inflight.delete(sessionId)
      })
    this.inflight.set(sessionId, { seq: event.seq, controller, done })
  }

  readonly onAgentPaused = (payload: { agent?: { id?: string; session?: { id?: unknown } }; id?: unknown }): void => {
    if (this.disposed) return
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

  flushInflight(sessionId: string): Promise<void> | undefined {
    return this.inflight.get(sessionId)?.done
  }

  dispose(): void {
    this.disposed = true
    for (const entry of this.inflight.values()) entry.controller.abort()
    this.inflight.clear()
    this.latestEventSeq.clear()
    this.pausedBySession.clear()
  }

  private hasPending(sessionId: string): boolean {
    return this.hasPausedWait(sessionId) || Boolean(this.deps.hasPendingInteractions?.(sessionId))
  }

  private async runPostTurn(sessionId: string, turnEndSeq: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    const root = await this.deps.workRoot(sessionId)
    if (!root || signal.aborted) return
    await this.coordinator.prepare({
      sessionId,
      root,
      signal,
      isDisposed: () => this.disposed,
      turnEndSeq,
      beforeSummarize: (session) => isEligibleWritingSession(session) && !this.hasPending(sessionId),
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
  }

  private async markInitializedOnSentinel(sessionId: string): Promise<void> {
    try {
      const root = await this.deps.workRoot(sessionId)
      if (!root || this.disposed) return
      await updateBotState(root, (state) => {
        if (!this.disposed) state.initialized = true
      })
    } catch {
      /* best effort: explicit bot.initialize({ confirm: true }) remains primary */
    }
  }
}

export function createIdleRecapRunner(ctx: Context, deps: Omit<IdleRecapRunnerDeps, 'summarize'>): IdleRecapRunner {
  return new IdleRecapRunner({
    ...deps,
    summarize: (session, signal, options) => summarizeSession(ctx, session, signal, options),
  })
}
