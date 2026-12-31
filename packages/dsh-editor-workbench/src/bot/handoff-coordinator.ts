import type { Session } from '@deepseek-ai/dsh-session'
import { loadBotState, updateBotState, type BotRecap } from './state.ts'
import { hasUnansweredToolCall, type BotSummaryResult, type SummarizeSessionOptions } from './summary.ts'
import { transcriptRows, type SessionEventLike } from './transcript.ts'

const MAX_COMMITTED_ENTRIES = 200

export type HandoffPrepareResult =
  | { status: 'committed'; recap: BotRecap; coversThroughSeq: number; lastEventSeq: number; handoffSummary: string }
  | { status: 'already-covered'; coversThroughSeq: number; lastEventSeq: number }
  | { status: 'skipped'; reason: 'busy' | 'no-new-content' | 'stale-segment' | 'failed' | 'aborted' }

export interface HandoffPrepareRequest {
  readonly sessionId: string
  readonly root: string
  readonly signal?: AbortSignal
  readonly isDisposed?: () => boolean
  /** Post-turn event sequence, distinct from the last visible message sequence. */
  readonly turnEndSeq?: number
  /** Recheck eligibility immediately before the side request. */
  readonly beforeSummarize?: (session: Session) => boolean
  readonly acquireSession: () => Promise<{ session: Session; release(): void } | undefined>
  readonly sessionRunning: (sessionId: string) => Promise<boolean> | boolean
  readonly hasPendingInteractions?: (sessionId: string) => boolean
  readonly readEvents: (sessionId: string) => Promise<SessionEventLike[]>
  readonly summarize: (
    session: Session,
    signal: AbortSignal,
    options?: SummarizeSessionOptions,
  ) => Promise<BotSummaryResult | undefined>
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
  readonly generation: number
  readonly coversThroughSeq: number
  readonly controller: AbortController
  readonly waiters: Set<Waiter>
  promise: Promise<HandoffPrepareResult>
}

interface CommittedRecord {
  readonly root: string
  readonly coversThroughSeq: number
  readonly lastEventSeq: number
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
  private readonly pending = new Map<string, { root: string; promise: Promise<HandoffPrepareResult> }>()
  private readonly sessionGeneration = new Map<string, number>()
  private readonly recentCommitted = new Map<string, CommittedRecord>()
  private readonly lifecycle = new AbortController()
  private disposed = false

  isInflight(sessionId: string): boolean {
    return this.inflight.has(sessionId)
  }

  getRecentCommitted(sessionId: string): CommittedRecord | undefined {
    return this.recentCommitted.get(sessionId)
  }

  /** Abort and detach any active in-flight summary for `sessionId` and invalidate pre-flight prepares. */
  cancel(sessionId: string): void {
    this.bumpGeneration(sessionId)
    this.pending.delete(sessionId)
    const job = this.inflight.get(sessionId)
    if (!job) return
    this.inflight.delete(sessionId)
    void job.promise.catch(() => {})
    job.controller.abort()
  }

  /** Irreversibly abort all in-flight jobs and reject pre-flight or future prepares. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycle.abort()
    for (const job of this.inflight.values()) {
      void job.promise.catch(() => {})
      job.controller.abort()
    }
    this.inflight.clear()
  }

  /** Include the preflight reads before a model job has registered its coverage. */
  pendingFor(sessionId: string, root: string, lastSeq: number): Promise<HandoffPrepareResult> | undefined {
    if (this.disposed) return undefined
    const job = this.inflight.get(sessionId)
    if (job && !job.controller.signal.aborted) {
      return job.root === root && job.coversThroughSeq === lastSeq ? job.promise : undefined
    }
    const pending = this.pending.get(sessionId)
    return pending?.root === root ? pending.promise : undefined
  }

  prepare(req: HandoffPrepareRequest): Promise<HandoffPrepareResult> {
    const promise = this.prepareOnce(req).finally(() => {
      if (this.pending.get(req.sessionId)?.promise === promise) this.pending.delete(req.sessionId)
    })
    this.pending.set(req.sessionId, { root: req.root, promise })
    return promise
  }

  private async prepareOnce(req: HandoffPrepareRequest): Promise<HandoffPrepareResult> {
    if (this.disposed || this.lifecycle.signal.aborted) return { status: 'skipped', reason: 'aborted' }
    const startGen = this.generationOf(req.sessionId)
    const callerAborted = () => (
      this.disposed
      || this.lifecycle.signal.aborted
      || this.generationOf(req.sessionId) !== startGen
      || Boolean(req.signal?.aborted || req.isDisposed?.())
    )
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

    const waiter: Waiter = {
      signal: req.signal,
      isDisposed: req.isDisposed,
      beforeSummarize: req.beforeSummarize,
    }

    /* Check in-flight jobs BEFORE the async disk read so a concurrent caller
       immediately attaches instead of reading stale pre-commit bot.json. */
    const earlyExisting = this.inflight.get(req.sessionId)
    if (
      earlyExisting
      && earlyExisting.root === req.root
      && earlyExisting.coversThroughSeq >= lastMessageSeq
      && !earlyExisting.controller.signal.aborted
    ) {
      return await this.attachWaiter(earlyExisting, waiter)
    }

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

    const existingAfterRead = this.inflight.get(req.sessionId)
    if (
      existingAfterRead
      && existingAfterRead.root === req.root
      && existingAfterRead.coversThroughSeq >= lastMessageSeq
      && !existingAfterRead.controller.signal.aborted
    ) {
      return await this.attachWaiter(existingAfterRead, waiter)
    }

    /* If another job committed while we were reading disk state and already removed
       itself from `inflight`, re-read fresh disk state before launching a new LLM call. */
    const committed = this.recentCommitted.get(req.sessionId)
    if (committed && committed.root === req.root && committed.coversThroughSeq >= lastMessageSeq) {
      const fresh = await loadBotState(req.root)
      if (callerAborted()) return { status: 'skipped', reason: 'aborted' }
      if (fresh.current && fresh.current !== req.sessionId) {
        return { status: 'skipped', reason: 'stale-segment' }
      }
      if (fresh.handoff && fresh.handoff.sessionId === req.sessionId && fresh.handoff.coversThroughSeq >= lastMessageSeq) {
        return { status: 'already-covered', coversThroughSeq: fresh.handoff.coversThroughSeq, lastEventSeq }
      }
      if (await req.sessionRunning(req.sessionId) || req.hasPendingInteractions?.(req.sessionId)) {
        return { status: 'skipped', reason: 'busy' }
      }
      if (callerAborted()) return { status: 'skipped', reason: 'aborted' }
    }

    const existing = this.inflight.get(req.sessionId)
    if (existing && existing.root === req.root && existing.coversThroughSeq >= lastMessageSeq && !existing.controller.signal.aborted) {
      return await this.attachWaiter(existing, waiter)
    }
    if (existing) {
      this.inflight.delete(req.sessionId)
      void existing.promise.catch(() => {})
      existing.controller.abort()
    }

    const controller = new AbortController()
    const job: InflightJob = {
      sessionId: req.sessionId,
      root: req.root,
      generation: startGen,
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

  private generationOf(sessionId: string): number {
    return this.sessionGeneration.get(sessionId) ?? 0
  }

  private bumpGeneration(sessionId: string): void {
    this.sessionGeneration.set(sessionId, this.generationOf(sessionId) + 1)
  }

  private recordCommitted(sessionId: string, root: string, coversThroughSeq: number, lastEventSeq: number): void {
    const prev = this.recentCommitted.get(sessionId)
    if (prev && prev.root === root && prev.coversThroughSeq > coversThroughSeq) return
    this.recentCommitted.delete(sessionId)
    this.recentCommitted.set(sessionId, { root, coversThroughSeq, lastEventSeq })
    while (this.recentCommitted.size > MAX_COMMITTED_ENTRIES) {
      const oldest = this.recentCommitted.keys().next().value
      if (oldest === undefined) break
      this.recentCommitted.delete(oldest)
    }
  }

  private async attachWaiter(job: InflightJob, waiter: Waiter, alreadyAdded = false): Promise<HandoffPrepareResult> {
    if (!alreadyAdded) job.waiters.add(waiter)

    const isWaiterAborted = () => (
      this.disposed
      || this.lifecycle.signal.aborted
      || this.generationOf(job.sessionId) !== job.generation
      || Boolean(waiter.signal?.aborted || waiter.isDisposed?.())
    )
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
      void job.promise.catch(() => {})
      return { status: 'skipped', reason: 'aborted' }
    }

    let onAbort: (() => void) | undefined
    try {
      if (waiter.signal) {
        const result = await new Promise<HandoffPrepareResult>((resolve, reject) => {
          let settled = false
          const removeAbort = () => {
            if (onAbort) {
              waiter.signal!.removeEventListener('abort', onAbort)
              onAbort = undefined
            }
          }
          const resolveOnce = (value: HandoffPrepareResult) => {
            if (settled) return
            settled = true
            removeAbort()
            resolve(value)
          }
          const rejectOnce = (error: unknown) => {
            if (settled) return
            settled = true
            removeAbort()
            reject(error)
          }
          onAbort = () => {
            cleanupWaiter()
            void job.promise.catch(() => {})
            resolveOnce({ status: 'skipped', reason: 'aborted' })
          }
          waiter.signal!.addEventListener('abort', onAbort, { once: true })
          job.promise.then(resolveOnce, rejectOnce)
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
        onAbort = undefined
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

  /**
   * Evaluate whether at least one live waiter permits invoking the LLM.
   * Explicit callers (without `beforeSummarize`) can share the job even if
   * the background caller no longer meets its eligibility criteria.
   */
  private canInvokeSummarize(job: InflightJob, session: Session): boolean {
    const guarded: Waiter[] = []
    for (const waiter of job.waiters) {
      if (waiter.signal?.aborted || waiter.isDisposed?.()) continue
      if (!waiter.beforeSummarize) return true
      guarded.push(waiter)
    }
    for (const waiter of guarded) {
      if (waiter.beforeSummarize!(session)) return true
    }
    return false
  }

  private async runJob(
    job: InflightJob,
    req: HandoffPrepareRequest,
    lastMessageSeq: number,
    lastEventSeq: number,
  ): Promise<HandoffPrepareResult> {
    const isAborted = () => (
      this.disposed
      || this.lifecycle.signal.aborted
      || this.generationOf(job.sessionId) !== job.generation
      || job.controller.signal.aborted
      || !this.hasLiveWaiter(job)
    )
    if (isAborted()) return { status: 'skipped', reason: 'aborted' }

    const held = await req.acquireSession()
    if (!held) return { status: 'skipped', reason: 'failed' }

    let summary: BotSummaryResult | undefined
    let streamBlocked = false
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
      const beforeStream = () => {
        if (isAborted() || !this.canInvokeSummarize(job, held.session)) {
          streamBlocked = true
          return false
        }
        return true
      }
      try {
        summary = await req.summarize(held.session, job.controller.signal, { beforeStream })
      } catch {
        summary = undefined
      }
    } finally {
      held.release()
    }

    if (!summary) {
      return { status: 'skipped', reason: (isAborted() || streamBlocked) ? 'aborted' : 'failed' }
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
        this.recordCommitted(req.sessionId, req.root, state.handoff.coversThroughSeq, lastEventSeq)
        return { status: 'already-covered', coversThroughSeq: state.handoff.coversThroughSeq, lastEventSeq }
      }
      if (await req.sessionRunning(req.sessionId) || req.hasPendingInteractions?.(req.sessionId)) {
        return { status: 'skipped', reason: 'busy' }
      }
      if (isAborted()) return { status: 'skipped', reason: 'aborted' }

      const fresh = await req.readEvents(req.sessionId).catch(() => undefined)
      if (isAborted()) return { status: 'skipped', reason: 'aborted' }
      if (!fresh) return { status: 'skipped', reason: 'failed' }
      if (transcriptRows(fresh).at(-1)?.seq !== lastMessageSeq || fresh.some((event) =>
        event.seq > lastEventSeq && (event.type === 'turn/start' || event.type === 'user/message')
      )) return { status: 'skipped', reason: 'busy' }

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
      state.recaps = [...state.recaps.filter((item) => item.sessionId !== req.sessionId), recap].slice(-50)
      this.recordCommitted(req.sessionId, req.root, lastMessageSeq, lastEventSeq)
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
