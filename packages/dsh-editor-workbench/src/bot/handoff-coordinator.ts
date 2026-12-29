import type { Session } from '@deepseek-ai/dsh-session'
import { loadBotState, updateBotState, type BotRecap } from './state.ts'
import { hasUnansweredToolCall, type BotSummaryResult } from './summary.ts'
import { transcriptRows, type SessionEventLike } from './transcript.ts'

export type HandoffPrepareResult =
  | { status: 'committed'; recap: BotRecap; coversThroughSeq: number; lastEventSeq: number; handoffSummary: string }
  | { status: 'already-covered'; coversThroughSeq: number; lastEventSeq: number }
  | { status: 'skipped'; reason: 'busy' | 'no-new-content' | 'stale-segment' | 'failed' | 'aborted' }

export interface HandoffPrepareRequest {
  readonly sessionId: string
  readonly root: string
  readonly signal?: AbortSignal
  readonly isDisposed?: () => boolean
  /** Optional `turn/end` seq (idle recap only); kept separate from `lastMessageSeq`. */
  readonly turnEndSeq?: number
  /** Optional pre-LLM validation gate (e.g. idle recap eligibility and TTL window). */
  readonly beforeSummarize?: (session: Session) => boolean
  readonly acquireSession: () => Promise<{ session: Session; release(): void } | undefined>
  readonly sessionRunning: (sessionId: string) => Promise<boolean> | boolean
  readonly hasPendingInteractions?: (sessionId: string) => boolean
  readonly readEvents: (sessionId: string) => Promise<SessionEventLike[]>
  readonly summarize: (session: Session, signal: AbortSignal) => Promise<BotSummaryResult | undefined>
  readonly now?: () => number
}

interface Waiter {
  readonly signal?: AbortSignal
  readonly isDisposed?: () => boolean
  readonly beforeSummarize?: (session: Session) => boolean
}

interface InflightJob {
  readonly sessionId: string
  readonly root: string
  readonly coversThroughSeq: number
  readonly controller: AbortController
  readonly waiters: Set<Waiter>
  promise: Promise<HandoffPrepareResult>
}

/**
 * Unified per-session / per-coverage-seq coordinator shared between
 * `IdleRecapRunner` and `bot.prepareHandoff` (and consulted by `bot.attach`).
 *
 * - Deduplicates overlapping handoff/recap LLM calls for the same session and
 *   coverage seq (`lastMessageSeq`), keeping `turnEnd.seq` distinct from
 *   `coversThroughSeq`.
 * - Enforces post-summary running/pending re-checks and in-lock current-segment
 *   + abort/dispose guards before mutating `.dsh-editor/bot.json`.
 */
export class HandoffCoordinator {
  private readonly inflight = new Map<string, InflightJob>()

  isInflight(sessionId: string): boolean {
    return this.inflight.has(sessionId)
  }

  getInflight(sessionId: string): { coversThroughSeq: number; promise: Promise<HandoffPrepareResult> } | undefined {
    const job = this.inflight.get(sessionId)
    if (!job || job.controller.signal.aborted) return undefined
    return { coversThroughSeq: job.coversThroughSeq, promise: job.promise }
  }

  /** Abort and detach any active in-flight summary for `sessionId`. */
  cancel(sessionId: string): void {
    const job = this.inflight.get(sessionId)
    if (!job) return
    this.inflight.delete(sessionId)
    job.controller.abort()
  }

  /** Abort all in-flight jobs (e.g. plugin dispose). */
  dispose(): void {
    for (const job of this.inflight.values()) {
      job.controller.abort()
    }
    this.inflight.clear()
  }

  async prepare(req: HandoffPrepareRequest): Promise<HandoffPrepareResult> {
    const callerAborted = () => Boolean(req.signal?.aborted || req.isDisposed?.())
    if (callerAborted()) return { status: 'skipped', reason: 'aborted' }

    if (await req.sessionRunning(req.sessionId) || req.hasPendingInteractions?.(req.sessionId)) {
      return { status: 'skipped', reason: 'busy' }
    }
    if (callerAborted()) return { status: 'skipped', reason: 'aborted' }

    const events = await req.readEvents(req.sessionId)
    if (callerAborted()) return { status: 'skipped', reason: 'aborted' }
    if (await req.sessionRunning(req.sessionId) || req.hasPendingInteractions?.(req.sessionId)) {
      return { status: 'skipped', reason: 'busy' }
    }
    if (req.turnEndSeq !== undefined && events.some((event) =>
      event.seq > req.turnEndSeq! && (event.type === 'turn/start' || event.type === 'user/message')
    )) {
      return { status: 'skipped', reason: 'busy' }
    }

    const rows = transcriptRows(events)
    const lastMessageSeq = rows.at(-1)?.seq
    if (lastMessageSeq === undefined) {
      return { status: 'skipped', reason: 'no-new-content' }
    }
    const lastEventSeq = events.at(-1)?.seq ?? lastMessageSeq

    const prior = await loadBotState(req.root)
    if (callerAborted()) return { status: 'skipped', reason: 'aborted' }
    if (prior.current && prior.current !== req.sessionId) {
      return { status: 'skipped', reason: 'stale-segment' }
    }
    if (prior.handoff && prior.handoff.sessionId === req.sessionId && prior.handoff.coversThroughSeq >= lastMessageSeq) {
      return { status: 'already-covered', coversThroughSeq: prior.handoff.coversThroughSeq, lastEventSeq }
    }

    if (await req.sessionRunning(req.sessionId) || req.hasPendingInteractions?.(req.sessionId)) {
      return { status: 'skipped', reason: 'busy' }
    }
    if (callerAborted()) return { status: 'skipped', reason: 'aborted' }

    const waiter: Waiter = {
      signal: req.signal,
      isDisposed: req.isDisposed,
      beforeSummarize: req.beforeSummarize,
    }

    const existing = this.inflight.get(req.sessionId)
    if (existing && existing.root === req.root && existing.coversThroughSeq >= lastMessageSeq && !existing.controller.signal.aborted) {
      return await this.attachWaiter(existing, waiter)
    }
    if (existing) {
      this.inflight.delete(req.sessionId)
      existing.controller.abort()
    }

    const controller = new AbortController()
    const job: InflightJob = {
      sessionId: req.sessionId,
      root: req.root,
      coversThroughSeq: lastMessageSeq,
      controller,
      waiters: new Set([waiter]),
      promise: Promise.resolve({ status: 'skipped', reason: 'aborted' }),
    }
    this.inflight.set(req.sessionId, job)
    job.promise = this.runJob(job, req, lastMessageSeq, lastEventSeq)
      .finally(() => {
        if (this.inflight.get(req.sessionId) === job) {
          this.inflight.delete(req.sessionId)
        }
      })

    return await this.attachWaiter(job, waiter, true)
  }

  private async attachWaiter(job: InflightJob, waiter: Waiter, alreadyAdded = false): Promise<HandoffPrepareResult> {
    if (!alreadyAdded) job.waiters.add(waiter)

    const isWaiterAborted = () => Boolean(waiter.signal?.aborted || waiter.isDisposed?.())
    const cleanupWaiter = () => {
      job.waiters.delete(waiter)
      let anyLive = false
      for (const remaining of job.waiters) {
        if (!remaining.signal?.aborted && !remaining.isDisposed?.()) {
          anyLive = true
          break
        }
      }
      if (!anyLive && !job.controller.signal.aborted) {
        job.controller.abort()
      }
    }

    if (isWaiterAborted()) {
      cleanupWaiter()
      return { status: 'skipped', reason: 'aborted' }
    }

    let onAbort: (() => void) | undefined
    try {
      if (waiter.signal) {
        const result = await new Promise<HandoffPrepareResult>((resolve) => {
          let settled = false
          const finish = (value: HandoffPrepareResult) => {
            if (settled) return
            settled = true
            resolve(value)
          }
          onAbort = () => {
            cleanupWaiter()
            finish({ status: 'skipped', reason: 'aborted' })
          }
          waiter.signal!.addEventListener('abort', onAbort, { once: true })
          void job.promise.then(finish)
        })
        if (isWaiterAborted()) return { status: 'skipped', reason: 'aborted' }
        return result
      }
      const result = await job.promise
      if (isWaiterAborted()) return { status: 'skipped', reason: 'aborted' }
      return result
    } finally {
      if (waiter.signal && onAbort) {
        waiter.signal.removeEventListener('abort', onAbort)
      }
      job.waiters.delete(waiter)
    }
  }

  private hasLiveWaiter(job: InflightJob): boolean {
    for (const waiter of job.waiters) {
      if (!waiter.signal?.aborted && !waiter.isDisposed?.()) return true
    }
    return false
  }

  private canInvokeSummarize(job: InflightJob, session: Session): boolean {
    for (const waiter of job.waiters) {
      if (waiter.signal?.aborted || waiter.isDisposed?.()) continue
      if (!waiter.beforeSummarize || waiter.beforeSummarize(session)) return true
    }
    return false
  }

  private async runJob(
    job: InflightJob,
    req: HandoffPrepareRequest,
    lastMessageSeq: number,
    lastEventSeq: number,
  ): Promise<HandoffPrepareResult> {
    const isAborted = () => job.controller.signal.aborted || !this.hasLiveWaiter(job)
    if (isAborted()) return { status: 'skipped', reason: 'aborted' }

    const held = await req.acquireSession()
    if (!held) return { status: 'skipped', reason: 'failed' }

    let summary: BotSummaryResult | undefined
    try {
      if (isAborted()) return { status: 'skipped', reason: 'aborted' }
      if (await req.sessionRunning(req.sessionId) || req.hasPendingInteractions?.(req.sessionId)) {
        return { status: 'skipped', reason: 'busy' }
      }
      let messages: ReturnType<Session['deriveMessages']>
      try {
        messages = held.session.deriveMessages()
      } catch {
        return { status: 'skipped', reason: 'failed' }
      }
      if (!Array.isArray(messages) || messages.length === 0) {
        return { status: 'skipped', reason: 'failed' }
      }
      if (hasUnansweredToolCall(messages)) {
        return { status: 'skipped', reason: 'busy' }
      }
      if (isAborted() || !this.canInvokeSummarize(job, held.session)) {
        return { status: 'skipped', reason: 'aborted' }
      }
      try {
        summary = await req.summarize(held.session, job.controller.signal)
      } catch {
        summary = undefined
      }
    } finally {
      held.release()
    }

    if (!summary) {
      return { status: 'skipped', reason: isAborted() ? 'aborted' : 'failed' }
    }
    if (isAborted()) {
      return { status: 'skipped', reason: 'aborted' }
    }
    if (await req.sessionRunning(req.sessionId) || req.hasPendingInteractions?.(req.sessionId)) {
      return { status: 'skipped', reason: 'busy' }
    }
    if (isAborted()) {
      return { status: 'skipped', reason: 'aborted' }
    }

    const committed = await updateBotState(req.root, async (state): Promise<HandoffPrepareResult> => {
      if (isAborted()) return { status: 'skipped', reason: 'aborted' }
      if (state.current && state.current !== req.sessionId) {
        return { status: 'skipped', reason: 'stale-segment' }
      }
      if (state.handoff && state.handoff.sessionId === req.sessionId && state.handoff.coversThroughSeq >= lastMessageSeq) {
        return { status: 'already-covered', coversThroughSeq: state.handoff.coversThroughSeq, lastEventSeq }
      }
      if (await req.sessionRunning(req.sessionId) || req.hasPendingInteractions?.(req.sessionId)) {
        return { status: 'skipped', reason: 'busy' }
      }
      if (isAborted()) return { status: 'skipped', reason: 'aborted' }

      const createdAt = (req.now ?? Date.now)()
      const recap: BotRecap = { sessionId: req.sessionId, afterSeq: lastMessageSeq, text: summary.recap, createdAt }
      state.handoff = {
        sessionId: req.sessionId,
        coversThroughSeq: lastMessageSeq,
        summary: summary.handoff,
        createdAt,
        provider: summary.provider,
        model: summary.model,
      }
      state.recaps = [...state.recaps, recap].slice(-50)
      return {
        status: 'committed',
        recap,
        coversThroughSeq: lastMessageSeq,
        lastEventSeq,
        handoffSummary: summary.handoff,
      }
    }) as HandoffPrepareResult

    return committed
  }
}
