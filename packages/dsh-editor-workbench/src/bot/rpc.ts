import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { listDir, readTextFile, type WorkspaceFileContext } from 'dsh-manuscript/host-api'
import type { WorkbenchHandlers } from '../rpc/types.ts'
import { str } from '../rpc/types.ts'
import { BOT_INIT_SENTINEL } from '../contracts/channel.ts'
import { loadBotState, segmentOf, updateBotState, type BotRecap, type BotSegment, type BotState } from './state.ts'
import { transcriptDisplayRows, transcriptRows, transcriptMatchIndex, type SessionEventLike } from './transcript.ts'
import { buildHandoff } from './pipeline.ts'
import { buildInitDigest, buildInitPrompt } from './digest.ts'
import { summarizeSession } from './summary.ts'
import { discardFrozenPrompt } from './freeze.ts'
import { optionalService } from './prefs.ts'
import { usableWindow } from './deps.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'

const INIT_CLAIM_TTL_MS = 60_000

type InitClaim = {
  token: string
  sessionId: string
  expiresAt: number
}

export type ContextPressureSnapshot = {
  readonly pressureTokens?: number
  readonly projectedTokens?: number
  readonly contextWindow?: number
}

export type BotRpcDeps = {
  /** Cold-read all events of a session (all surfaces incl. shadowed). Never activates it. */
  readEvents(sessionId: string): Promise<SessionEventLike[]>
  /** Live Session for same-prefix requests and token metering; undefined when unavailable.
   *  Caller must release() when done so the retained reference is not leaked. */
  liveSession(sessionId: string): Promise<{ session: Session; release(): void } | undefined>
  /** Already-loaded live session without activating a cold one. */
  loadedSession?(sessionId: string): Session | undefined
  sessionRunning(sessionId: string): Promise<boolean> | boolean
  /** True when the session has pending approvals or unanswered user questions. */
  hasPendingInteractions?(sessionId: string): boolean
  /** Resolve the work root for a session; undefined when outside a work. */
  workRoot?(sessionId: string): Promise<string | undefined>
  /** Current fingerprint (preferences + limit-break) vs the frozen snapshot's. */
  promptFingerprint(sessionId: string): { current: string; stored?: string }
  /** Whether the session's active model supports `'in-history'` system prompt updates. */
  supportsInHistoryPromptUpdate?(session: Session): Promise<boolean> | boolean
  /** Whether the target session already produced turns. */
  hasTurns(sessionId: string): Promise<boolean> | boolean
  /** O(1) `contextPressure` projection snapshot when mounted and populated. */
  contextPressure?(session: Session): ContextPressureSnapshot | undefined
  /** Usable window (contextWindow - maxOutputTokens) for the session's model; undefined when unknown. */
  usableWindow?(session: Session): Promise<number | undefined>
  /** Usable window for an explicit `(provider, model)` route when known. */
  usableWindowForModel?(provider: string, model: string): Promise<number | undefined>
  /** Coordination hooks for the host-side debounced idle recap runner. */
  handoffCoordinator?: HandoffCoordinator
  onHandoffPrepared?(sessionId: string, coversThroughSeq: number, lastEventSeq?: number): void
  onSessionRolledOver?(fromSessionId: string): void
  now?: () => number
}

async function listVisiblePaths(files: WorkspaceFileContext): Promise<string[]> {
  const out: string[] = []
  const skip = new Set(['.dsh-editor', '.git', 'node_modules'])
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (out.length > 400) return
    let entries: Awaited<ReturnType<typeof listDir>>
    try {
      entries = await listDir(files, dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const name = entry.name
      if (skip.has(name) || name.startsWith('.')) continue
      const rel = prefix ? `${prefix}/${name}` : name
      if (entry.type === 'directory' || (entry as { isDirectory?: () => boolean }).isDirectory?.()) await walk(rel, rel)
      else out.push(rel)
    }
  }
  await walk('.', '')
  return out
}

function isMissingSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /not found|no such|missing|ENOENT/i.test(message)
}

function lastActivityOf(events: readonly SessionEventLike[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'user/message' || event.type === 'turn/end') {
      const time = (event as { time?: unknown }).time
      return typeof time === 'number' ? time : undefined
    }
  }
  return undefined
}

function hasInitSentinelEvent(events: readonly SessionEventLike[]): boolean {
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const content = (event.data as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter((block) => block && typeof block === 'object' && (block as { type?: string }).type === 'text')
      .map((block) => String((block as { text?: unknown }).text ?? ''))
      .join('')
    if (text.startsWith(BOT_INIT_SENTINEL)) return true
  }
  return false
}

function latestRecapFor(state: BotState, sessionId?: string): BotRecap | undefined {
  const target = sessionId || state.current
  for (let index = state.recaps.length - 1; index >= 0; index--) {
    const recap = state.recaps[index]!
    if (!target || recap.sessionId === target) return recap
  }
  return undefined
}

async function measureRatio(ctx: Context, deps: BotRpcDeps, session: Session): Promise<number | undefined> {
  try {
    const pressure = deps.contextPressure?.(session)
    if (typeof pressure?.projectedTokens === 'number' && Number.isFinite(pressure.projectedTokens)) {
      const window = typeof pressure.contextWindow === 'number' && Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0
        ? await usableWindow(ctx, session, pressure.contextWindow)
        : await deps.usableWindow?.(session)
      if (window && window > 0) return pressure.projectedTokens / window
    }
    const meter = optionalService<{ measure(session: Session): Promise<{ totalTokens: number }> | { totalTokens: number } }>(ctx, 'tokenMeter')
    if (!meter || !deps.usableWindow) return undefined
    const window = await deps.usableWindow(session)
    if (!window || window <= 0) return undefined
    return (await meter.measure(session)).totalTokens / window
  } catch {
    return undefined
  }
}

function publicState(state: BotState, sessionId?: string) {
  const latestRecap = latestRecapFor(state, sessionId)
  return {
    ...state,
    segments: state.segments.map(({ handoffText: _drop, ...rest }) => rest),
    ...(state.handoff ? { handoff: { ...state.handoff, summary: '' } } : {}),
    ...(latestRecap ? { latestRecap } : {}),
  }
}

function parseTargetModel(raw: unknown): { provider: string; model: string } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const provider = typeof record.provider === 'string' ? record.provider.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  return provider && model ? { provider, model } : undefined
}

class HandoffRebuildSignal extends Error {
  constructor() {
    super('rebuild handoff with fresh transcript')
  }
}

async function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise
  if (signal.aborted) {
    void promise.catch(() => {})
    throw new Error('bot.attach: aborted')
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      void promise.catch(() => {})
      reject(new Error('bot.attach: aborted'))
    }
    const resolveOnce = (value: T) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const rejectOnce = (error: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      reject(error)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolveOnce, rejectOnce)
  })
}

export function botHandlers(ctx: Context, deps: BotRpcDeps): WorkbenchHandlers {
  const visible = (files: WorkspaceFileContext) => listVisiblePaths(files)
  const coordinator = deps.handoffCoordinator ?? new HandoffCoordinator()
  const initClaims = new Map<string, InitClaim>()
  const now = () => deps.now?.() ?? Date.now()
  const activeClaim = (root: string): InitClaim | undefined => {
    const existing = initClaims.get(root)
    if (!existing) return undefined
    if (existing.expiresAt <= now()) {
      initClaims.delete(root)
      return undefined
    }
    return existing
  }
  return {
    'bot.state': {
      async run({ body, access, files }) {
        const sessionId = str(body, 'sessionId') || undefined
        const state = await loadBotState(access.workspace.path)
        const paths = await visible(files)
        const projectEmpty = !paths.some((path) => /\.(md|txt)$/i.test(path) && !/^(?:.+\/)?AGENTS\.md$/i.test(path))
        return { ...publicState(state, state.current || sessionId), projectEmpty }
      },
    },
    'bot.check': {
      async run({ body, access }) {
        const sessionId = str(body, 'sessionId')
        const state = await loadBotState(access.workspace.path)
        const events = await deps.readEvents(sessionId)
        const rows = transcriptRows(events)
        const fingerprint = deps.promptFingerprint(sessionId)
        const rawPromptChanged = fingerprint.stored !== undefined && fingerprint.stored !== fingerprint.current
        const held = await deps.liveSession(sessionId)
        let ratio: number | undefined
        let promptChanged = rawPromptChanged
        try {
          if (held) {
            ratio = await measureRatio(ctx, deps, held.session)
            if (rawPromptChanged && deps.supportsInHistoryPromptUpdate) {
              if (await deps.supportsInHistoryPromptUpdate(held.session)) {
                promptChanged = false
              }
            }
          }
        } finally {
          held?.release()
        }
        const latestRecap = latestRecapFor(state, sessionId)
        const handoffCoversThroughSeq = state.handoff?.sessionId === sessionId
          ? state.handoff.coversThroughSeq
          : undefined
        return {
          hasMessages: rows.length > 0,
          ...(rows.length ? { lastMessageSeq: rows.at(-1)!.seq } : {}),
          ...(lastActivityOf(events) !== undefined ? { lastActivityAt: lastActivityOf(events)! } : {}),
          ...(ratio !== undefined ? { ratio } : {}),
          promptChanged,
          wrapUpRequested: state.wrapUpRequested === sessionId,
          ...(latestRecap ? { latestRecap } : {}),
          ...(handoffCoversThroughSeq !== undefined ? { handoffCoversThroughSeq } : {}),
        }
      },
    },
    'bot.prepareHandoff': {
      /* Not a workspace mutation: the LLM summary must not hold the work write lock.
       * Shared with IdleRecapRunner through HandoffCoordinator so overlapping calls
       * deduplicate the LLM request and re-check segment/running state inside the mutex. */
      async run({ body, access, signal }) {
        const sessionId = str(body, 'sessionId')
        const root = access.workspace.path
        const outcome = await coordinator.prepare({
          sessionId,
          root,
          signal,
          acquireSession: () => deps.liveSession(sessionId),
          sessionRunning: (id) => deps.sessionRunning(id),
          hasPendingInteractions: deps.hasPendingInteractions,
          readEvents: (id) => deps.readEvents(id),
          summarize: (session, s, opts) => summarizeSession(ctx, session, s, opts),
          now: deps.now,
        })
        if (outcome.status === 'committed') {
          deps.onHandoffPrepared?.(sessionId, outcome.coversThroughSeq, outcome.lastEventSeq)
          return { recap: outcome.recap }
        }
        if (outcome.status === 'already-covered') {
          return { skipped: 'no-new-content' as const }
        }
        if (outcome.reason === 'busy') return { skipped: 'busy' as const }
        if (outcome.reason === 'no-new-content' || outcome.reason === 'stale-segment') {
          return { skipped: 'no-new-content' as const }
        }
        return { skipped: 'failed' as const }
      },
    },
    'bot.attach': {
      /* Not a workspace mutation: the handoff pipeline may call the model. */
      async run({ body, access, signal }) {
        const sessionId = str(body, 'sessionId')
        const fromSessionId = str(body, 'fromSessionId') || undefined
        const reasonRaw = str(body, 'reason')
        const targetModel = parseTargetModel(body.targetModel)
        const root = access.workspace.path
        const REASONS: ReadonlySet<string> = new Set(['idle-expired', 'model-switch', 'prompt-changed', 'context-full', 'wrap-up', 'tools-changed'])
        if (fromSessionId && !REASONS.has(reasonRaw)) throw new Error(`bot.attach: unknown rollover reason '${reasonRaw}'`)
        if (!fromSessionId) {
          return await updateBotState(root, async (state) => {
            if (state.current === sessionId && segmentOf(state, sessionId)) return { handoffMode: undefined }
            /* A dead or empty prior segment (e.g. a blank session that never
               persisted) must not linger as an unreadable stitched segment.
               Prune it only when its log is unreadable or has no rows — never
               drop a segment that carries transcript content. */
            const prior = state.current
            if (prior && prior !== sessionId && segmentOf(state, prior)) {
              let keep = false
              try {
                keep = transcriptRows(await deps.readEvents(prior)).length > 0
              } catch (error) {
                keep = !isMissingSessionError(error)
              }
              if (!keep) {
                state.segments = state.segments.filter((segment) => segment.sessionId !== prior)
                state.recaps = state.recaps.filter((recap) => recap.sessionId !== prior)
              }
            }
            if (!segmentOf(state, sessionId)) state.segments.push({ sessionId, startedAt: now(), reason: 'first' })
            state.current = sessionId
            return { handoffMode: undefined }
          })
        }
        const reason = reasonRaw as BotSegment['reason']
        let prior = await loadBotState(root)
        const isTargetRetry = prior.current === sessionId && Boolean(segmentOf(prior, sessionId))
        if (isTargetRetry) {
          if (await deps.hasTurns(sessionId)) {
            return { handoffMode: segmentOf(prior, sessionId)?.handoffMode }
          }
        } else {
          if (prior.current !== fromSessionId) {
            throw new Error(`bot.attach: source segment '${fromSessionId}' is no longer current`)
          }
          if (await deps.sessionRunning(fromSessionId) || deps.hasPendingInteractions?.(fromSessionId)) {
            throw new Error(`bot.attach: source segment '${fromSessionId}' is busy`)
          }
        }

        let targetUsableWindow: number | undefined
        if (targetModel && deps.usableWindowForModel) {
          targetUsableWindow = await deps.usableWindowForModel(targetModel.provider, targetModel.model)
        }
        if (targetUsableWindow === undefined && deps.usableWindow) {
          const targetHeld = await deps.liveSession(sessionId).catch(() => undefined)
          try {
            if (targetHeld) targetUsableWindow = await deps.usableWindow(targetHeld.session)
          } finally {
            targetHeld?.release()
          }
        }

        let rows = transcriptRows(await deps.readEvents(fromSessionId))
        let built: Awaited<ReturnType<typeof buildHandoff>> | undefined
        for (let attempt = 0; attempt < 2; attempt++) {
          const lastSeq = rows.at(-1)?.seq
          try {
            built = await buildHandoff({
              transcript: rows,
              storedHandoff: prior.handoff,
              sourceSessionId: fromSessionId,
              state: prior,
              targetUsableWindow,
              summarize: async () => {
                if (signal?.aborted) throw new Error('bot.attach: aborted')
                const inflight = coordinator.getInflight(fromSessionId)
                if (inflight && lastSeq !== undefined && inflight.coversThroughSeq >= lastSeq) {
                  const reused = await awaitWithSignal(inflight.promise, signal)
                  if (reused.status === 'committed') {
                    if (!isTargetRetry && (await deps.sessionRunning(fromSessionId) || deps.hasPendingInteractions?.(fromSessionId))) {
                      throw new Error(`bot.attach: source segment '${fromSessionId}' is busy`)
                    }
                    return reused.handoffSummary
                  }
                  if (reused.status === 'already-covered') {
                    const latest = await loadBotState(root)
                    if (latest.handoff?.sessionId === fromSessionId && latest.handoff.coversThroughSeq >= lastSeq) {
                      return latest.handoff.summary
                    }
                  }
                  /* Shared handoff returned skipped (busy / cancelled / stale / failed):
                     re-check segment ownership, running state, and latest events instead of
                     blindly summarizing a stale pre-wait transcript snapshot. */
                  const latest = await loadBotState(root)
                  if (!isTargetRetry && latest.current !== fromSessionId) {
                    throw new Error(`bot.attach: source segment '${fromSessionId}' is no longer current`)
                  }
                  if (!isTargetRetry && (await deps.sessionRunning(fromSessionId) || deps.hasPendingInteractions?.(fromSessionId))) {
                    throw new Error(`bot.attach: source segment '${fromSessionId}' is busy`)
                  }
                  const freshRows = transcriptRows(await deps.readEvents(fromSessionId))
                  const freshLastSeq = freshRows.at(-1)?.seq
                  if (freshLastSeq !== lastSeq || freshRows.length !== rows.length) {
                    rows = freshRows
                    prior = latest
                    if (attempt === 0) throw new HandoffRebuildSignal()
                    return undefined
                  }
                  if (latest.handoff?.sessionId === fromSessionId && latest.handoff.coversThroughSeq >= lastSeq) {
                    return latest.handoff.summary
                  }
                } else {
                  /* Re-check fresh disk state in case an idle recap committed right after
                     our initial loadBotState and already removed itself from `inflight`. */
                  const latest = await loadBotState(root)
                  if (!isTargetRetry && latest.current !== fromSessionId) {
                    throw new Error(`bot.attach: source segment '${fromSessionId}' is no longer current`)
                  }
                  if (!isTargetRetry && (await deps.sessionRunning(fromSessionId) || deps.hasPendingInteractions?.(fromSessionId))) {
                    throw new Error(`bot.attach: source segment '${fromSessionId}' is busy`)
                  }
                  if (
                    latest.handoff?.sessionId === fromSessionId
                    && lastSeq !== undefined
                    && latest.handoff.coversThroughSeq >= lastSeq
                    && latest.handoff.summary
                  ) {
                    return latest.handoff.summary
                  }
                }
                if (signal?.aborted) throw new Error('bot.attach: aborted')
                const held = await deps.liveSession(fromSessionId)
                if (!held) return undefined
                try {
                  return (await summarizeSession(ctx, held.session, signal))?.handoff
                } finally {
                  held.release()
                }
              },
            })
            break
          } catch (error) {
            if (error instanceof HandoffRebuildSignal) continue
            throw error
          }
        }
        const finalBuilt = built ?? { mode: 'verbatim' as const }
        const attached = await updateBotState(root, async (state) => {
          const existingSeg = segmentOf(state, sessionId)
          if (state.current === sessionId && existingSeg) {
            if (await deps.hasTurns(sessionId)) {
              return { handoffMode: existingSeg.handoffMode }
            }
            /* A frozen prompt snapshot taken before the retry must not shadow the recalculated handoff. */
            discardFrozenPrompt(sessionId)
            existingSeg.reason = reason
            existingSeg.handoffMode = finalBuilt.mode
            if (finalBuilt.text) existingSeg.handoffText = finalBuilt.text
            else delete existingSeg.handoffText
            delete state.wrapUpRequested
            if (state.handoff?.sessionId === fromSessionId) delete state.handoff
            return { handoffMode: finalBuilt.mode }
          }
          if (state.current !== fromSessionId) {
            throw new Error(`bot.attach: source segment '${fromSessionId}' is no longer current`)
          }
          if (await deps.sessionRunning(fromSessionId) || deps.hasPendingInteractions?.(fromSessionId)) {
            throw new Error(`bot.attach: source segment '${fromSessionId}' is busy`)
          }
          /* A frozen prompt snapshot taken before the attach must not shadow the handoff. */
          if (!(await deps.hasTurns(sessionId))) discardFrozenPrompt(sessionId)
          state.segments.push({
            sessionId,
            startedAt: now(),
            reason,
            handoffMode: finalBuilt.mode,
            ...(finalBuilt.text ? { handoffText: finalBuilt.text } : {}),
          })
          state.current = sessionId
          delete state.wrapUpRequested
          if (state.handoff?.sessionId === fromSessionId) delete state.handoff
          return { handoffMode: finalBuilt.mode }
        })
        /* Only cancel the source segment's idle recap after the new segment commit succeeds. */
        deps.onSessionRolledOver?.(fromSessionId)
        return attached
      },
    },
    'bot.history': {
      async run({ body, access }) {
        const segmentSessionId = str(body, 'segmentSessionId')
        const root = access.workspace.path
        const state = await loadBotState(root)
        if (!segmentOf(state, segmentSessionId)) throw new Error(`bot.history: ${segmentSessionId} is not a segment of this work`)
        try {
          const events = await deps.readEvents(segmentSessionId)
          const query = body.query
          if (typeof query !== 'string') return { rows: transcriptDisplayRows(events) }
          return { rows: transcriptRows(events).filter(row => transcriptMatchIndex(row.text, query) >= 0) }
        } catch (error) {
          if (isMissingSessionError(error)) return { rows: [], missing: true }
          throw error
        }
      },
    },
    'bot.initialize': {
      mutation: true,
      async run({ body, access, files }) {
        const root = access.workspace.path
        const sessionId = str(body, 'sessionId')
        const confirm = body.confirm === true
        const release = body.release === true
        const renew = body.renew === true
        const claimToken = typeof body.claimToken === 'string' && body.claimToken ? body.claimToken : undefined

        if (release) {
          const existing = activeClaim(root)
          if (existing && (claimToken !== undefined ? existing.token === claimToken : existing.sessionId === sessionId)) {
            initClaims.delete(root)
          }
          return { empty: false as const, released: true as const }
        }

        if (renew) {
          const existing = activeClaim(root)
          if (!existing || !claimToken || existing.token !== claimToken || (sessionId && existing.sessionId !== sessionId)) {
            return { empty: true as const }
          }
          const state = await loadBotState(root)
          if (state.initialized) {
            if (initClaims.get(root) === existing) initClaims.delete(root)
            return { empty: true as const }
          }
          if (sessionId) {
            try {
              const events = await deps.readEvents(sessionId)
              if (hasInitSentinelEvent(events)) {
                await updateBotState(root, (current) => {
                  current.initialized = true
                })
                if (initClaims.get(root) === existing) initClaims.delete(root)
                return { empty: true as const }
              }
            } catch {
              /* unreadable/new session: rely on active claim + bot.json */
            }
          }
          const current = activeClaim(root)
          if (!current || current !== existing || current.token !== claimToken) {
            return { empty: true as const }
          }
          current.expiresAt = now() + INIT_CLAIM_TTL_MS
          return { empty: false as const, renewed: true as const }
        }

        if (confirm) {
          const existing = activeClaim(root)
          const conflicting = claimToken !== undefined
            ? (!existing || existing.token !== claimToken || (Boolean(sessionId) && existing.sessionId !== sessionId))
            : (existing !== undefined && existing.sessionId !== sessionId)
          if (conflicting) {
            return { empty: true as const }
          }
          await updateBotState(root, (state) => {
            state.initialized = true
          })
          if (existing) initClaims.delete(root)
          return { empty: false as const, confirmed: true as const }
        }

        if (activeClaim(root)) {
          return { empty: true as const }
        }

        /* Reserve the per-work claim synchronously before any async I/O so two
           concurrent windows never receive duplicate initialization prompts. */
        const token = randomUUID()
        const claim: InitClaim = { token, sessionId, expiresAt: now() + INIT_CLAIM_TTL_MS }
        initClaims.set(root, claim)
        const releaseOwnClaim = () => {
          if (initClaims.get(root) === claim) initClaims.delete(root)
        }

        try {
          const state = await loadBotState(root)
          if (state.initialized) {
            releaseOwnClaim()
            return { empty: true as const }
          }

          /* Idempotency guard: if the init sentinel prompt already reached the session log
             (e.g. crash/disconnect after prompt admission before confirm), mark initialized. */
          if (sessionId) {
            try {
              const events = await deps.readEvents(sessionId)
              if (hasInitSentinelEvent(events)) {
                await updateBotState(root, (current) => {
                  current.initialized = true
                })
                releaseOwnClaim()
                return { empty: true as const }
              }
            } catch {
              /* unreadable/new session: proceed with directory inspection */
            }
          }

          const paths = await visible(files)
          const docs = paths.filter((path) => /\.(md|txt)$/i.test(path) && !/^(?:.+\/)?AGENTS\.md$/i.test(path))
          if (!docs.length) {
            await updateBotState(root, (current) => {
              current.initialized = true
            })
            releaseOwnClaim()
            return { empty: true as const }
          }
          /* Do NOT persist initialized = true yet: the caller must confirm via
             `bot.initialize({ sessionId, confirm: true, claimToken })` once
             `face.prompt(...)` succeeds (or release on failure so it can retry). */
          const digest = await buildInitDigest({ readText: async (path) => (await readTextFile(files, path)).text }, paths)
          claim.expiresAt = now() + INIT_CLAIM_TTL_MS
          return { empty: false as const, prompt: buildInitPrompt(digest), claimToken: token }
        } catch (error) {
          releaseOwnClaim()
          throw error
        }
      },
    },
  }
}
